//! Faltung ohne Laufzeit für den Hall (wie ConvolverNode im Browser, normalize = true).
//!
//! Die Impulsantwort ist in drei Teile zerlegt:
//!   - die ersten HEAD Taps direkt (Skalarprodukt je Sample),
//!   - bis LATE in Blöcken zu HEAD Samples per FFT (gleichmäßig partitioniert, Overlap-Save),
//!   - der Rest in Blöcken zu BIG Samples per FFT. Diese Arbeit ist über den folgenden großen
//!     Block verteilt (je kleinem Block ein Stück), damit kein Audio-Block eine Rechenspitze hat;
//!     dafür beginnt dieser Teil erst bei 2 · BIG.
//!
//! Zwei Kanäle, kanalweise: links = Eingang links * Antwort links, rechts entsprechend (so rechnet
//! ConvolverNode bei Stereo-Eingang und Stereo-Antwort; eine Mono-Spur kommt doppelt herein).
//!
//! Echtzeit: Speicher und FFT-Pläne entstehen beim Anlegen (Steuer-Thread), tick() allokiert nicht.

use std::sync::Arc;

use realfft::num_complex::Complex;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};

/// Direkt gerechnete Taps = kleine Blockgröße
const HEAD: usize = 128;
/// Große Blockgröße
const BIG: usize = 2048;
/// Ab hier rechnet der große Teil
const LATE: usize = 2 * BIG;
/// Kleine Blöcke je großem Block
const STEPS: usize = BIG / HEAD;

/// Wie Reverb::CalculateNormalizationScale in Chromium: RMS-Leistung, -58 dB, bezogen auf 44,1 kHz
pub fn chrome_normalize(ir: &[Vec<f32>; 2], sr: f64) -> f32 {
    let len = ir[0].len().max(1);
    let mut power = 0.0f32;
    for ch in ir {
        // Chromium summiert je Kanal in float
        let p: f32 = ch.iter().map(|v| v * v).sum();
        power += p;
    }
    let mut power = (power / (2 * len) as f32).sqrt();
    if !power.is_finite() || power < 0.000125 {
        power = 0.000125;
    }
    let mut scale = 1.0 / power;
    scale *= 10f32.powf(-58.0 / 20.0);
    scale *= (44100.0 / sr) as f32;
    scale
}

/// Gleichmäßig partitionierte Faltung (Overlap-Save) für einen Abschnitt der Antwort
struct Stage {
    size: usize,
    /// Spektren der Teilstücke je Kanal
    h: [Vec<Vec<Complex<f32>>>; 2],
    /// Spektren der letzten Eingangsblöcke (Ring), je Kanal
    fdl: [Vec<Vec<Complex<f32>>>; 2],
    fdl_pos: usize,
    /// Eingangsfenster (vorheriger + aktueller Block), je Kanal
    win: [Vec<f32>; 2],
    /// Summe der Produkte, je Kanal
    acc: [Vec<Complex<f32>>; 2],
    fwd: Arc<dyn RealToComplex<f32>>,
    inv: Arc<dyn ComplexToReal<f32>>,
    tmp: Vec<f32>,
    scratch: Vec<Complex<f32>>,
}

impl Stage {
    /// Teilstücke der Antwort ab `from` bis `to` (ausschließlich) in Blöcken zu `size`
    fn new(ir: &[Vec<f32>; 2], from: usize, to: usize, size: usize, planner: &mut RealFftPlanner<f32>) -> Option<Self> {
        let to = to.min(ir[0].len());
        if to <= from {
            return None;
        }
        let parts = (to - from).div_ceil(size);
        let fwd = planner.plan_fft_forward(2 * size);
        let inv = planner.plan_fft_inverse(2 * size);
        let bins = size + 1;
        let mut tmp = vec![0.0; 2 * size];
        let scratch_len = fwd.get_scratch_len().max(inv.get_scratch_len());
        let mut scratch = vec![Complex::default(); scratch_len];
        let mut h: [Vec<Vec<Complex<f32>>>; 2] = [Vec::new(), Vec::new()];
        for (c, hc) in h.iter_mut().enumerate() {
            for k in 0..parts {
                tmp.fill(0.0);
                let a = from + k * size;
                let b = (a + size).min(to);
                tmp[..b - a].copy_from_slice(&ir[c][a..b]);
                let mut spec = vec![Complex::default(); bins];
                fwd.process_with_scratch(&mut tmp, &mut spec, &mut scratch).expect("FFT");
                // Rücktransformation ist nicht normiert: hier schon durch die Länge teilen
                let norm = 1.0 / (2 * size) as f32;
                for v in &mut spec {
                    *v *= norm;
                }
                hc.push(spec);
            }
        }
        Some(Self {
            size,
            h,
            fdl: std::array::from_fn(|_| vec![vec![Complex::default(); bins]; parts]),
            fdl_pos: 0,
            win: std::array::from_fn(|_| vec![0.0; 2 * size]),
            acc: std::array::from_fn(|_| vec![Complex::default(); bins]),
            fwd,
            inv,
            tmp,
            scratch,
        })
    }

    fn parts(&self) -> usize {
        self.h[0].len()
    }

    fn reset(&mut self) {
        for c in 0..2 {
            for s in &mut self.fdl[c] {
                s.fill(Complex::default());
            }
            self.win[c].fill(0.0);
            self.acc[c].fill(Complex::default());
        }
    }

    /// Eingangsblock ist voll (zweite Hälfte von win): Spektrum in den Ring, Summe leeren
    fn push_block(&mut self) {
        let parts = self.parts();
        self.fdl_pos = (self.fdl_pos + 1) % parts;
        for c in 0..2 {
            self.tmp.copy_from_slice(&self.win[c]);
            let slot = &mut self.fdl[c][self.fdl_pos];
            self.fwd.process_with_scratch(&mut self.tmp, slot, &mut self.scratch).expect("FFT");
            // Fenster weiterschieben: aktueller Block wird der vorherige
            self.win[c].copy_within(self.size.., 0);
            self.acc[c].fill(Complex::default());
        }
    }

    /// Produkte für die Teilstücke [a, b) aufsummieren
    fn mac(&mut self, a: usize, b: usize) {
        let parts = self.parts();
        for c in 0..2 {
            let acc = &mut self.acc[c];
            for k in a..b.min(parts) {
                let x = &self.fdl[c][(self.fdl_pos + parts - k) % parts];
                let h = &self.h[c][k];
                for ((o, x), h) in acc.iter_mut().zip(x).zip(h) {
                    *o += x * h;
                }
            }
        }
    }

    /// Rücktransformation: die zweite Hälfte ist das Ergebnis für den Block
    fn finish(&mut self, out: &mut [Vec<f32>; 2]) {
        for (acc, o) in self.acc.iter_mut().zip(out.iter_mut()) {
            acc[0].im = 0.0;
            let last = acc.len() - 1;
            acc[last].im = 0.0;
            // Fehler nur bei Imaginärteilen an den Rändern, die oben auf 0 gesetzt sind
            let _ = self.inv.process_with_scratch(acc, &mut self.tmp, &mut self.scratch);
            o.copy_from_slice(&self.tmp[self.size..]);
        }
    }
}

/// Schlüssel einer Impulsantwort (TYPE, DECAY), wie irKey in reverb.ts
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct IrKey {
    pub kind: i64,
    pub decay: f64,
}

pub struct Convolver {
    pub key: IrKey,
    /// Erste HEAD Taps je Kanal (Verlauf liegt neuestes zuerst, passt so direkt)
    head: [Vec<f32>; 2],
    /// Eingangsverlauf doppelt (neuestes zuerst), je Kanal
    hist: [Vec<f32>; 2],
    hist_pos: usize,
    early: Option<Stage>,
    late: Option<Stage>,
    /// Ausgang des mittleren Teils für den laufenden kleinen Block
    out_early: [Vec<f32>; 2],
    /// Ausgang des späten Teils für den laufenden großen Block und der in Arbeit
    out_late: [Vec<f32>; 2],
    late_next: [Vec<f32>; 2],
    /// Läuft gerade eine verteilte Rechnung des späten Teils?
    late_busy: bool,
    /// Position im kleinen Block, kleiner Block im großen
    fill: usize,
    sub: usize,
}

impl Convolver {
    /// ir: Antwort links/rechts (schon normiert)
    pub fn new(key: IrKey, ir: &[Vec<f32>; 2]) -> Self {
        let mut planner = RealFftPlanner::<f32>::new();
        let head = std::array::from_fn(|c| {
            let mut h = vec![0.0; HEAD];
            for (i, v) in ir[c].iter().take(HEAD).enumerate() {
                h[i] = *v;
            }
            h
        });
        Self {
            key,
            head,
            hist: std::array::from_fn(|_| vec![0.0; 2 * HEAD]),
            hist_pos: 0,
            early: Stage::new(ir, HEAD, LATE, HEAD, &mut planner),
            late: Stage::new(ir, LATE, usize::MAX, BIG, &mut planner),
            out_early: std::array::from_fn(|_| vec![0.0; HEAD]),
            out_late: std::array::from_fn(|_| vec![0.0; BIG]),
            late_next: std::array::from_fn(|_| vec![0.0; BIG]),
            late_busy: false,
            fill: 0,
            sub: 0,
        }
    }

    pub fn reset(&mut self) {
        for c in 0..2 {
            self.hist[c].fill(0.0);
            self.out_early[c].fill(0.0);
            self.out_late[c].fill(0.0);
            self.late_next[c].fill(0.0);
        }
        if let Some(s) = &mut self.early {
            s.reset();
        }
        if let Some(s) = &mut self.late {
            s.reset();
        }
        self.late_busy = false;
        self.fill = 0;
        self.sub = 0;
    }

    #[inline]
    pub fn tick(&mut self, x: [f32; 2]) -> [f32; 2] {
        self.hist_pos = if self.hist_pos == 0 { HEAD - 1 } else { self.hist_pos - 1 };
        let p = self.hist_pos;
        let at = self.sub * HEAD + self.fill;
        let mut y = [0.0; 2];
        for c in 0..2 {
            self.hist[c][p] = x[c];
            self.hist[c][p + HEAD] = x[c];
            let mut acc = [0.0f32; 8];
            for (hs, xs) in self.head[c].chunks_exact(8).zip(self.hist[c][p..p + HEAD].chunks_exact(8)) {
                for k in 0..8 {
                    acc[k] += hs[k] * xs[k];
                }
            }
            y[c] = acc.iter().sum::<f32>() + self.out_early[c][self.fill] + self.out_late[c][at];
            if let Some(s) = &mut self.early {
                s.win[c][HEAD + self.fill] = x[c];
            }
            if let Some(s) = &mut self.late {
                s.win[c][BIG + at] = x[c];
            }
        }
        self.fill += 1;
        if self.fill == HEAD {
            self.fill = 0;
            self.end_block();
        }
        y
    }

    /// Ein kleiner Block ist voll
    fn end_block(&mut self) {
        if let Some(s) = &mut self.early {
            s.push_block();
            let parts = s.parts();
            s.mac(0, parts);
            s.finish(&mut self.out_early);
        }
        let Some(s) = &mut self.late else { return };
        // Verteilte Rechnung des späten Teils: je kleinem Block ein Stück
        if self.late_busy {
            let per = s.parts().div_ceil(STEPS);
            s.mac(self.sub * per, (self.sub + 1) * per);
            if self.sub == STEPS - 1 {
                s.finish(&mut self.late_next);
                self.late_busy = false;
            }
        }
        self.sub += 1;
        if self.sub == STEPS {
            self.sub = 0;
            // Fertiges Ergebnis gilt für den nun beginnenden großen Block
            std::mem::swap(&mut self.out_late, &mut self.late_next);
            for c in &mut self.late_next {
                c.fill(0.0);
            }
            s.push_block();
            self.late_busy = true;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Gegen direkte Faltung: Impulsantwort länger als LATE, damit alle drei Teile rechnen
    #[test]
    fn matches_direct_convolution() {
        let len = LATE + 3 * BIG + 77;
        let mut seed = 12345u32;
        let mut noise = || {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed as f32 / u32::MAX as f32 - 0.5
        };
        let ir: [Vec<f32>; 2] = std::array::from_fn(|_| (0..len).map(|i| noise() * (-(i as f32) / 3000.0).exp()).collect());
        let n = len + 2 * BIG;
        let x: Vec<[f32; 2]> = (0..n).map(|i| if i < 3000 { [noise(), noise()] } else { [0.0; 2] }).collect();
        let mut cv = Convolver::new(IrKey { kind: 0, decay: 1.0 }, &ir);
        let got: Vec<[f32; 2]> = x.iter().map(|&s| cv.tick(s)).collect();
        let mut err = 0.0f64;
        let mut sig = 0.0f64;
        for (i, g) in got.iter().enumerate().step_by(7) {
            for c in 0..2 {
                let mut want = 0.0f64;
                for k in 0..=i.min(len - 1) {
                    want += ir[c][k] as f64 * x[i - k][c] as f64;
                }
                err += (g[c] as f64 - want).powi(2);
                sig += want * want;
            }
        }
        let db = 10.0 * (err / sig).log10();
        assert!(db < -100.0, "Abweichung {db:.1} dB");
    }
}
