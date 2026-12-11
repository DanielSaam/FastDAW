pub mod engine;
pub mod fx;
pub mod params;
pub mod tables;

pub use engine::KolossEngine;
#[cfg(test)]
use engine::{render_koloss, KNote};
pub use params::KolossParams;

use serde::Deserialize;

/// KOLOSS einer Spur aus der Oberfläche (nur für das Live-Spiel; die Clips kommen vorab gerechnet)
#[derive(Deserialize, Debug, Clone)]
pub struct KolossSpec {
    pub params: KolossParams,
    pub bpm: f64,
}

/// Live gespielte Tasten, die auf den nächsten Block warten
const LIVE_MAX: usize = 128;

/// Live spielender KOLOSS einer Spur im Mixer: Tasten rein, Stereo raus (auf die Clips addiert)
pub struct KolossLive {
    pub eng: KolossEngine,
    live: Vec<(u8, u8)>,
    l: Vec<f32>,
    r: Vec<f32>,
}

impl KolossLive {
    /// Außerhalb des Audio-Threads bauen (legt Stimmen, Effekte und Puffer an)
    pub fn new(spec: &KolossSpec, sr: f64, max_block: usize) -> Self {
        let mut p = Box::new(spec.params.clone());
        p.sanitize();
        Self {
            eng: KolossEngine::new(p, sr, spec.bpm),
            live: Vec::with_capacity(LIVE_MAX),
            l: vec![0.0; max_block],
            r: vec![0.0; max_block],
        }
    }

    /// Taste gedrückt (vel > 0) oder losgelassen; wird im nächsten Block gespielt
    pub fn note(&mut self, pitch: u8, vel: u8) {
        if self.live.len() < LIVE_MAX && pitch < 128 {
            self.live.push((pitch, vel));
        }
    }

    /// Muss gerechnet werden (Tasten warten, Stimmen klingen, Effekte klingen nach)?
    pub fn sounding(&self) -> bool {
        !self.live.is_empty() || self.eng.sounding()
    }

    /// Neue Einstellungen; gibt die alten zum Entsorgen zurück
    pub fn set(&mut self, p: Box<KolossParams>, bpm: f64) -> Box<KolossParams> {
        self.eng.bpm = bpm;
        self.eng.set_params(p)
    }

    /// Laufende Engine (klingende Stimmen, Effekt-Ausklang) mit einer frisch gebauten tauschen,
    /// die Einstellungen der frischen behalten. Ohne Speicheranforderung (Audio-Thread).
    pub fn inherit(&mut self, old: &mut KolossLive) {
        if old.eng.sr != self.eng.sr || old.l.len() != self.l.len() {
            return;
        }
        std::mem::swap(&mut self.eng, &mut old.eng);
        self.eng.swap_params(&mut old.eng);
        std::mem::swap(&mut self.live, &mut old.live);
    }

    /// n Samples rechnen und auf l/r addieren (Mono-Spur: Mitte)
    pub fn add_to(&mut self, out_l: &mut [f32], out_r: &mut [f32], n: usize, stereo: bool) {
        let n = n.min(self.l.len());
        for (p, v) in self.live.drain(..) {
            if v > 0 {
                self.eng.note_on(p, v as f64 / 127.0);
            } else {
                self.eng.note_off(p);
            }
        }
        let (l, r) = (&mut self.l[..n], &mut self.r[..n]);
        self.eng.render(l, r, 0, n);
        if stereo {
            for i in 0..n {
                out_l[i] += l[i];
                out_r[i] += r[i];
            }
        } else {
            for i in 0..n {
                out_l[i] += 0.5 * (l[i] + r[i]);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Case {
        name: String,
        params: KolossParams,
        notes: Vec<KNote>,
        len: usize,
        rms: [f64; 2],
        stride: usize,
        l: Vec<f32>,
        r: Vec<f32>,
    }

    #[derive(Deserialize)]
    struct Fixture {
        sr: f64,
        bpm: f64,
        cases: Vec<Case>,
    }

    fn db(x: f64) -> f64 {
        20.0 * x.max(1e-12).log10()
    }

    /// Gleicher Klang wie im Browser (Fixture aus scripts/koloss-fixture.ts)
    #[test]
    fn matches_web_version() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/koloss.json");
        let f: Fixture = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let mut worst = (f64::NEG_INFINITY, String::new());
        for c in &f.cases {
            let mut p = c.params.clone();
            p.sanitize();
            let (l, r) = render_koloss(&c.notes, &p, f.bpm, f.sr);
            let peak = c.l.iter().chain(&c.r).fold(0f64, |m, v| m.max(v.abs() as f64)).max(1e-6);
            let mut err = 0f64;
            for (i, (&a, &b)) in c.l.iter().zip(&c.r).enumerate() {
                let j = i * c.stride;
                let x = l.get(j).copied().unwrap_or(0.0) as f64;
                let y = r.get(j).copied().unwrap_or(0.0) as f64;
                err = err.max((x - a as f64).abs()).max((y - b as f64).abs());
            }
            let rel = db(err / peak);
            let rms = (l.iter().map(|v| (*v as f64).powi(2)).sum::<f64>() / l.len().max(1) as f64).sqrt();
            println!(
                "{:<18} len {} / {}  err {:.1} dB  rms {:.2} / {:.2} dB",
                c.name,
                l.len(),
                c.len,
                rel,
                db(rms),
                db(c.rms[0])
            );
            if rel > worst.0 {
                worst = (rel, c.name.clone());
            }
            assert!(l.len() == c.len, "{}: Länge {} statt {}", c.name, l.len(), c.len);
            assert!(rel < -120.0, "{}: Abweichung {:.1} dB", c.name, rel);
        }
        println!("schlechtester Fall: {} {:.1} dB", worst.1, worst.0);
    }
}
