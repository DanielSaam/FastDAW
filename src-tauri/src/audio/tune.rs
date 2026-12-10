//! PITCH TUNE (Tonhöhenkorrektur), 1:1 aus der Web-Version übertragen (src/audio/tunedsp.ts).
//! Wie dort: Analyse heruntergetastet mit YIN, Ziel aus Tonart und Skala mit Hysterese,
//! Verschiebung über eine Verzögerungsleitung mit Sprüngen um ganze Perioden. Rechnet in doppelter
//! Genauigkeit und legt Werte dort als f32 ab, wo die Web-Version Float32Arrays benutzt, damit das
//! Ergebnis bitgleich ist (Test in fxdsp.rs gegen scripts/fx-fixture.ts).
//!
//! Echtzeit: Puffer werden beim Anlegen reserviert.

/// Laufzeit in Samples (TUNE_LATENCY)
pub const TUNE_LATENCY: usize = 576;

const SCALE_STEPS: [&[i64]; 5] = [
    &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    &[0, 2, 4, 5, 7, 9, 11],
    &[0, 2, 3, 5, 7, 8, 10],
    &[0, 2, 3, 5, 7, 8, 11],
    &[0, 3, 5, 7, 10],
];

const ONSET_HOPS: i64 = 6;
const F_MIN: f64 = 65.0;
const F_MAX: f64 = 1100.0;
const YIN_THRESHOLD: f64 = 0.15;
const SILENCE: f64 = 0.003;
const TUNE_HYSTERESIS: f64 = 0.2;

/// Math.round aus JS (halbe Werte nach oben)
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

fn scale_mask(key: f64, scale: f64) -> [bool; 12] {
    let steps = SCALE_STEPS.get(js_round(scale).max(0.0) as usize).copied().unwrap_or(SCALE_STEPS[0]);
    let k = (js_round(key) as i64).rem_euclid(12);
    let mut mask = [false; 12];
    for s in steps {
        mask[((k + s) % 12) as usize] = true;
    }
    mask
}

fn ok(mask: &[bool; 12], note: i64) -> bool {
    mask[note.rem_euclid(12) as usize]
}

fn nearest_note(m: f64, mask: &[bool; 12]) -> i64 {
    let base = js_round(m) as i64;
    for d in 0..=6 {
        let a = base + d;
        let b = base - d;
        let (ok_a, ok_b) = (ok(mask, a), ok(mask, b));
        if ok_a && ok_b {
            return if (a as f64 - m).abs() <= (b as f64 - m).abs() { a } else { b };
        }
        if ok_a {
            return a;
        }
        if ok_b {
            return b;
        }
    }
    base
}

fn choose_target(m: f64, current: Option<i64>, mask: &[bool; 12]) -> i64 {
    let cand = nearest_note(m, mask);
    match current {
        Some(cur) if cand != cur && ok(mask, cur) => {
            if (m - cur as f64).abs() - (m - cand as f64).abs() > TUNE_HYSTERESIS {
                cand
            } else {
                cur
            }
        }
        _ => cand,
    }
}

fn encode_tune(note: i64, cents: f64) -> f64 {
    let c = js_round(cents).clamp(-99.0, 99.0);
    (note.max(1)) as f64 + (c + 100.0) / 1000.0
}

/// RBJ-Tiefpass für den Analyseweg
struct Lowpass {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    x1: f64,
    x2: f64,
    y1: f64,
    y2: f64,
}

impl Lowpass {
    fn new(sr: f64, freq: f64) -> Self {
        let w = (2.0 * std::f64::consts::PI * freq.min(sr * 0.45)) / sr;
        let alpha = w.sin() / (2.0 * std::f64::consts::FRAC_1_SQRT_2);
        let c = w.cos();
        let a0 = 1.0 + alpha;
        let b0 = (1.0 - c) / 2.0 / a0;
        Self {
            b0,
            b1: (1.0 - c) / a0,
            b2: b0,
            a1: (-2.0 * c) / a0,
            a2: (1.0 - alpha) / a0,
            x1: 0.0,
            x2: 0.0,
            y1: 0.0,
            y2: 0.0,
        }
    }

    fn reset(&mut self) {
        self.x1 = 0.0;
        self.x2 = 0.0;
        self.y1 = 0.0;
        self.y2 = 0.0;
    }

    fn tick(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.b1 * self.x1 + self.b2 * self.x2 - self.a1 * self.y1 - self.a2 * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        self.y1 = if y.abs() < 1e-20 { 0.0 } else { y };
        y
    }
}

/// yinPeriod in tunedsp.ts (diff ist dort ein Float32Array)
fn yin_period(x: &[f32], w: usize, min_lag: usize, max_lag: usize, diff: &mut [f32]) -> f64 {
    let mut energy = 0.0;
    for &v in &x[..w] {
        energy += v as f64 * v as f64;
    }
    if (energy / w as f64).sqrt() < SILENCE {
        return 0.0;
    }
    diff[0] = 1.0;
    let mut sum = 0.0;
    let mut found: Option<usize> = None;
    for tau in 1..=max_lag {
        let mut d = 0.0;
        for j in 0..w {
            let v = x[j] as f64 - x[j + tau] as f64;
            d += v * v;
        }
        sum += d;
        diff[tau] = if sum > 0.0 { ((d * tau as f64) / sum) as f32 } else { 1.0 };
        if tau > min_lag + 1 && (diff[tau - 1] as f64) < YIN_THRESHOLD && diff[tau - 1] <= diff[tau] {
            found = Some(tau - 1);
            break;
        }
    }
    let Some(found) = found else { return 0.0 };
    let a = diff[found - 1] as f64;
    let b = diff[found] as f64;
    let c = diff[found + 1] as f64;
    let den = a - 2.0 * b + c;
    let shift = if den > 0.0 { (0.5 * (a - c)) / den } else { 0.0 };
    found as f64 + shift.clamp(-0.5, 0.5)
}

/// readHermite: pos mit Bruchteil, Ringpuffer mit Zweierpotenz-Länge
#[inline]
fn read_hermite(buf: &[f32], mask: i64, pos: f64) -> f64 {
    let i = pos.floor();
    let f = pos - i;
    let i = i as i64;
    let at = |k: i64| buf[(k & mask) as usize] as f64;
    let (xm1, x0, x1, x2) = (at(i - 1), at(i), at(i + 1), at(i + 2));
    let c1 = 0.5 * (x1 - xm1);
    let c2 = xm1 - 2.5 * x0 + 2.0 * x1 - 0.5 * x2;
    let c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
    ((c3 * f + c2) * f + c1) * f + x0
}

pub struct TuneDsp {
    dec: usize,
    dsr: f64,
    lp1: Lowpass,
    lp2: Lowpass,
    win: usize,
    min_lag: usize,
    max_lag: usize,
    hop: usize,
    ana: Vec<f32>,
    frame: Vec<f32>,
    diff: Vec<f32>,
    ana_pos: i64,
    ana_fill: usize,
    dec_phase: usize,
    since_hop: usize,

    mask: [bool; 12],
    speed_ms: f64,
    target: Option<i64>,
    held: i64,
    corr: f64,
    unvoiced_hops: i64,
    period: f64,
    ratio_target: f64,
    ratio: f64,
    ratio_k: f64,

    buf_l: Vec<f32>,
    buf_r: Vec<f32>,
    bmask: i64,
    w: i64,
    d: f64,
    d2: f64,
    fade: f64,
    fade_len: f64,
    d_lo: f64,
    fallback_p: f64,
    fade_min: f64,
    fade_max: f64,

    /// Letzter Anzeigewert (encodeTune)
    pub readout: f64,
}

impl TuneDsp {
    pub fn new(sr: f64) -> Self {
        let dec = js_round(sr / 12000.0).max(1.0) as usize;
        let dsr = sr / dec as f64;
        let min_lag = ((dsr / F_MAX).floor() as usize).max(2);
        let max_lag = (dsr / F_MIN).ceil() as usize;
        let win = (dsr * 0.022).ceil() as usize;
        let hop = (js_round(dsr * 0.008) as usize).max(16);
        let mut size: usize = 1;
        while (size as f64) < (TUNE_LATENCY * 2) as f64 + sr / F_MIN + 0.01 * sr + 8.0 {
            size <<= 1;
        }
        Self {
            dec,
            dsr,
            lp1: Lowpass::new(sr, 1400.0),
            lp2: Lowpass::new(sr, 1400.0),
            win,
            min_lag,
            max_lag,
            hop,
            ana: vec![0.0; 2048],
            frame: vec![0.0; win + max_lag + 1],
            diff: vec![0.0; max_lag + 2],
            ana_pos: 0,
            ana_fill: 0,
            dec_phase: 0,
            since_hop: 0,
            mask: scale_mask(0.0, 0.0),
            speed_ms: 40.0,
            target: None,
            held: 0,
            corr: 0.0,
            unvoiced_hops: 0,
            period: 0.0,
            ratio_target: 1.0,
            ratio: 1.0,
            ratio_k: 1.0 - (-1.0 / (0.003 * sr)).exp(),
            buf_l: vec![0.0; size],
            buf_r: vec![0.0; size],
            bmask: size as i64 - 1,
            w: 0,
            d: TUNE_LATENCY as f64,
            d2: 0.0,
            fade: 0.0,
            fade_len: 0.0,
            d_lo: js_round(0.004 * sr).max(8.0),
            fallback_p: js_round(0.008 * sr),
            fade_min: js_round(0.003 * sr),
            fade_max: js_round(0.006 * sr),
            readout: 0.0,
        }
    }

    /// p: speed, key, scale
    pub fn set(&mut self, p: &[f64]) {
        self.mask = scale_mask(p[1], p[2]);
        self.speed_ms = p[0].max(0.0);
        if self.target.is_some_and(|t| !ok(&self.mask, t)) {
            self.target = None;
        }
    }

    pub fn reset(&mut self) {
        self.lp1.reset();
        self.lp2.reset();
        self.ana.fill(0.0);
        self.ana_pos = 0;
        self.ana_fill = 0;
        self.dec_phase = 0;
        self.since_hop = 0;
        self.target = None;
        self.held = 0;
        self.corr = 0.0;
        self.unvoiced_hops = 0;
        self.period = 0.0;
        self.ratio = 1.0;
        self.ratio_target = 1.0;
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.w = 0;
        self.d = TUNE_LATENCY as f64;
        self.fade = 0.0;
        self.readout = 0.0;
    }

    fn analyse(&mut self) {
        let n = self.win + self.max_lag;
        let len = self.ana.len() as i64;
        let first = self.ana_pos - n as i64;
        for (j, f) in self.frame[..n].iter_mut().enumerate() {
            *f = self.ana[(first + j as i64).rem_euclid(len) as usize];
        }
        let hop_s = self.hop as f64 / self.dsr;
        let per = if self.ana_fill >= n {
            yin_period(&self.frame, self.win, self.min_lag, self.max_lag, &mut self.diff)
        } else {
            0.0
        };
        if per > 0.0 {
            let f0 = self.dsr / per;
            let m = 69.0 + 12.0 * (f0 / 440.0).log2();
            let target = choose_target(m, if self.held < ONSET_HOPS { None } else { self.target }, &self.mask);
            self.target = Some(target);
            self.held += 1;
            let mut c = target as f64 - m;
            if c.abs() > 5.0 {
                c = 0.0;
            }
            let a = if self.speed_ms <= 1.0 {
                1.0
            } else {
                1.0 - (-(hop_s * 1000.0) / self.speed_ms).exp()
            };
            if self.unvoiced_hops > 6 {
                self.corr = if a >= 1.0 { c } else { self.corr * 0.5 };
            }
            self.corr += (c - self.corr) * a;
            self.unvoiced_hops = 0;
            self.period = per * self.dec as f64;
            self.readout = encode_tune(target, self.corr * 100.0);
        } else {
            self.unvoiced_hops += 1;
            if self.unvoiced_hops > 6 {
                self.held = 0;
                self.corr *= (-hop_s / 0.04).exp();
                self.readout = 0.0;
                if self.unvoiced_hops > 40 {
                    self.target = None;
                }
            }
        }
        self.ratio_target = 2f64.powf(self.corr.clamp(-6.0, 6.0) / 12.0);
    }

    /// Rechnet an Ort und Stelle (r = None: mono), Rückgabe = Anzeigewert
    pub fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) -> f64 {
        let stereo = r.is_some();
        let alen = self.ana.len() as i64;
        let bmask = self.bmask;
        for i in 0..n {
            let xl = l[i];
            let xr = r.as_ref().map_or(xl, |r| r[i]);
            let a = self.lp1.tick(if stereo { 0.5 * (xl as f64 + xr as f64) } else { xl as f64 });
            let a = self.lp2.tick(a);
            self.dec_phase += 1;
            if self.dec_phase >= self.dec {
                self.dec_phase = 0;
                self.ana[(self.ana_pos % alen) as usize] = a as f32;
                self.ana_pos = (self.ana_pos + 1) % (alen * 1024);
                if self.ana_fill < self.ana.len() {
                    self.ana_fill += 1;
                }
                self.since_hop += 1;
                if self.since_hop >= self.hop {
                    self.since_hop = 0;
                    self.analyse();
                }
            }

            let w = self.w;
            self.buf_l[(w & bmask) as usize] = xl;
            if stereo {
                self.buf_r[(w & bmask) as usize] = xr;
            }
            self.ratio += (self.ratio_target - self.ratio) * self.ratio_k;
            let ratio = self.ratio;

            let mut yl = read_hermite(&self.buf_l, bmask, w as f64 - self.d);
            let mut yr = if stereo { read_hermite(&self.buf_r, bmask, w as f64 - self.d) } else { yl };
            if self.fade > 0.0 {
                let t = self.fade / self.fade_len;
                let g = 0.5 - 0.5 * (std::f64::consts::PI * t).cos();
                let ol = read_hermite(&self.buf_l, bmask, w as f64 - self.d2);
                yl = yl * (1.0 - g) + ol * g;
                if stereo {
                    yr = yr * (1.0 - g) + read_hermite(&self.buf_r, bmask, w as f64 - self.d2) * g;
                }
                self.d2 += 1.0 - ratio;
                self.fade -= 1.0;
            }
            self.d += 1.0 - ratio;
            if self.fade == 0.0 {
                let p = if self.period > 0.0 { self.period } else { self.fallback_p };
                let lo = self.d_lo.max(TUNE_LATENCY as f64 - p / 2.0);
                let hi = lo + p;
                if self.d < lo || self.d > hi {
                    self.d2 = self.d;
                    self.d += if self.d < lo { p } else { -p };
                    while self.d < lo {
                        self.d += p;
                    }
                    while self.d > hi {
                        self.d -= p;
                    }
                    self.fade_len = js_round(self.fade_max.min(self.fade_min.max(p)));
                    self.fade = self.fade_len;
                }
            }
            l[i] = yl as f32;
            if let Some(r) = &mut r {
                r[i] = yr as f32;
            }
            self.w = (w + 1) & 0x3fff_ffff;
        }
        self.readout
    }
}
