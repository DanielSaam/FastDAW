//! DENOISER (Rauschentfernung), 1:1 aus der Web-Version übertragen (src/audio/denoisedsp.ts).
//! STFT mit 1024er-Fenster und 256er-Hop, beide Kanäle gemeinsam in einer komplexen FFT,
//! Verstärkung je Frequenz nach Ephraim/Malah ("decision directed") gegen ein gelerntes oder
//! automatisch geschätztes Rauschbild. Rechnet in doppelter Genauigkeit in derselben Reihenfolge
//! wie die Web-Version, damit das Ergebnis bitgleich ist (Test in fxdsp.rs gegen
//! scripts/fx-fixture.ts).
//!
//! Echtzeit: Puffer werden beim Anlegen reserviert. Das gelernte Rauschbild geht über
//! `take_learned` an das Rack (das es per Atomics an die Oberfläche meldet).

use std::collections::HashMap;
use std::f64::consts::PI;

pub const DN_N: usize = 1024;
pub const DN_HOP: usize = 256;
/// Laufzeit in Samples (DENOISE_LATENCY)
pub const DENOISE_LATENCY: usize = DN_N;
/// Bänder des gespeicherten Rauschbilds
pub const DN_BANDS: usize = 48;
const BINS: usize = DN_N / 2 + 1;
const LOG2N: usize = 10;

const THRESH_BIAS: f64 = 3.0;
const AUTO_BIAS: f64 = 2.0;
const AUTO_SMOOTH: f64 = 0.9;
const AUTO_SUB: usize = 28;
const AUTO_WINDOWS: usize = 8;

/// Math.round aus JS (halbe Werte nach oben)
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// Bandgrenzen in Bins (bandEdges in denoisedsp.ts)
pub fn band_edges() -> [usize; DN_BANDS + 1] {
    let mut e = [0usize; DN_BANDS + 1];
    for k in 1..DN_BANDS {
        let g = js_round((BINS as f64).powf(k as f64 / DN_BANDS as f64)) as usize;
        e[k] = (e[k - 1] + 1).max(g);
    }
    e[DN_BANDS] = BINS;
    e
}

/// Gelerntes Rauschbild aus FxUnit.params (profileOf in denoisedsp.ts)
pub fn profile_of(m: &HashMap<String, f64>) -> Option<[f64; DN_BANDS]> {
    if !(m.get("prof").copied().unwrap_or(0.0) >= 0.5) {
        return None;
    }
    let mut out = [0.0; DN_BANDS];
    for (k, v) in out.iter_mut().enumerate() {
        *v = m.get(&format!("n{k}")).copied().filter(|x| x.is_finite()).unwrap_or(-120.0);
    }
    Some(out)
}

pub struct DenoiseDsp {
    sr: f64,
    floor: f64,
    thr_f: f64,
    alpha_dd: f64,
    rel: f64,
    fsmooth: f64,
    use_profile: bool,
    listen: bool,
    learning: bool,
    has_profile: bool,
    prof_pow: Box<[f64; BINS]>,
    param_prof: Option<[f64; DN_BANDS]>,
    learned: Option<[f64; DN_BANDS]>,
    acc_sum: Box<[f64; BINS]>,
    acc_n: u32,
    bin_lo: Box<[usize; BINS]>,
    bin_frac: Box<[f64; BINS]>,
    edges: [usize; DN_BANDS + 1],
    smooth_p: Box<[f64; BINS]>,
    est: Box<[f64; BINS]>,
    sub_min: Box<[f64; BINS * AUTO_WINDOWS]>,
    cur_min: Box<[f64; BINS]>,
    sub_count: usize,
    fresh: bool,
    hop_e: f64,
    loud_run: usize,
    prev_s: Box<[f64; BINS]>,
    gain: Box<[f64; BINS]>,
    gsm: Box<[f64; BINS]>,
    pw: Box<[f64; BINS]>,
    win: Box<[f64; DN_N]>,
    in_l: Box<[f64; DN_N]>,
    in_r: Box<[f64; DN_N]>,
    out_l: Box<[f64; DN_N]>,
    out_r: Box<[f64; DN_N]>,
    re: Box<[f64; DN_N]>,
    im: Box<[f64; DN_N]>,
    cos: Box<[f64; DN_N / 2]>,
    sin: Box<[f64; DN_N / 2]>,
    rev: Box<[usize; DN_N]>,
    pos: usize,
    count: usize,
    gr: f64,
}

impl DenoiseDsp {
    pub fn new(sr: f64) -> Self {
        let mut win = Box::new([0.0; DN_N]);
        for (i, w) in win.iter_mut().enumerate() {
            *w = (0.5 - 0.5 * ((2.0 * PI * i as f64) / DN_N as f64).cos()).sqrt();
        }
        let mut cos = Box::new([0.0; DN_N / 2]);
        let mut sin = Box::new([0.0; DN_N / 2]);
        for i in 0..DN_N / 2 {
            cos[i] = ((2.0 * PI * i as f64) / DN_N as f64).cos();
            sin[i] = ((2.0 * PI * i as f64) / DN_N as f64).sin();
        }
        let mut rev = Box::new([0usize; DN_N]);
        for (i, r) in rev.iter_mut().enumerate() {
            let mut x = 0;
            for b in 0..LOG2N {
                x |= ((i >> b) & 1) << (LOG2N - 1 - b);
            }
            *r = x;
        }
        let edges = band_edges();
        let c = |k: usize| (edges[k] + edges[k + 1] - 1) as f64 / 2.0;
        let mut bin_lo = Box::new([0usize; BINS]);
        let mut bin_frac = Box::new([0.0; BINS]);
        for b in 0..BINS {
            let mut k = 0;
            while k < DN_BANDS - 1 && c(k + 1) <= b as f64 {
                k += 1;
            }
            if k >= DN_BANDS - 1 {
                bin_lo[b] = DN_BANDS - 2;
                bin_frac[b] = 1.0;
            } else {
                bin_lo[b] = k;
                bin_frac[b] = ((b as f64 - c(k)) / (c(k + 1) - c(k))).max(0.0).min(1.0);
            }
        }
        let mut d = Self {
            sr,
            floor: 0.18,
            thr_f: 1.0,
            alpha_dd: 0.95,
            rel: 0.5,
            fsmooth: 0.25,
            use_profile: false,
            listen: false,
            learning: false,
            has_profile: false,
            prof_pow: Box::new([0.0; BINS]),
            param_prof: None,
            learned: None,
            acc_sum: Box::new([0.0; BINS]),
            acc_n: 0,
            bin_lo,
            bin_frac,
            edges,
            smooth_p: Box::new([0.0; BINS]),
            est: Box::new([0.0; BINS]),
            sub_min: Box::new([0.0; BINS * AUTO_WINDOWS]),
            cur_min: Box::new([0.0; BINS]),
            sub_count: 0,
            fresh: true,
            hop_e: 0.0,
            loud_run: 0,
            prev_s: Box::new([0.0; BINS]),
            gain: Box::new([0.0; BINS]),
            gsm: Box::new([0.0; BINS]),
            pw: Box::new([0.0; BINS]),
            win,
            in_l: Box::new([0.0; DN_N]),
            in_r: Box::new([0.0; DN_N]),
            out_l: Box::new([0.0; DN_N]),
            out_r: Box::new([0.0; DN_N]),
            re: Box::new([0.0; DN_N]),
            im: Box::new([0.0; DN_N]),
            cos,
            sin,
            rev,
            pos: 0,
            count: 0,
            gr: 0.0,
        };
        d.reset();
        d
    }

    /// v: reduce, thresh, smooth, mode, listen, learn, prof (Reihenfolge wie FxKind::keys)
    pub fn set(&mut self, v: &[f64]) {
        let reduce = v[0];
        let smooth = (v[2] / 100.0).max(0.0).min(1.0);
        self.floor = 10f64.powf(-reduce / 20.0);
        self.thr_f = 10f64.powf((v[1] + THRESH_BIAS) / 10.0);
        self.alpha_dd = 0.9 + 0.08 * smooth;
        let tau = 0.01 * 15f64.powf(smooth);
        self.rel = (-(DN_HOP as f64) / (tau * self.sr)).exp();
        self.fsmooth = 0.5 * smooth;
        self.use_profile = v[3] >= 0.5;
        self.listen = v[4] >= 0.5;
        let learn = v[5] >= 0.5;
        if learn && !self.learning {
            self.acc_sum.fill(0.0);
            self.acc_n = 0;
        } else if !learn && self.learning {
            self.finish_learn();
        }
        self.learning = learn;
    }

    /// Rauschbild aus den Reglern; gilt nur, wenn es sich dort geändert hat (wie set in der Web-Version)
    pub fn set_profile(&mut self, prof: Option<&[f64; DN_BANDS]>) {
        let same = match (prof, &self.param_prof) {
            (None, None) => true,
            (Some(a), Some(b)) => a == b,
            _ => false,
        };
        if same {
            return;
        }
        self.param_prof = prof.copied();
        match prof {
            Some(p) => self.load_profile(p),
            None => self.has_profile = false,
        }
    }

    /// Rauschbild eines frisch gebauten Moduls übernehmen (Rack::inherit, neue Werte vom Steuer-Thread)
    pub fn adopt_profile(&mut self, fresh: &DenoiseDsp) {
        let p = fresh.param_prof;
        self.set_profile(p.as_ref());
    }

    fn load_profile(&mut self, db: &[f64; DN_BANDS]) {
        for b in 0..BINS {
            let k = self.bin_lo[b];
            let d = db[k] + (db[k + 1] - db[k]) * self.bin_frac[b];
            self.prof_pow[b] = 10f64.powf(d / 10.0);
        }
        self.has_profile = true;
    }

    fn finish_learn(&mut self) {
        if self.acc_n < 4 {
            return;
        }
        let e = self.edges;
        let mut db = [0.0; DN_BANDS];
        for k in 0..DN_BANDS {
            let mut s = 0.0;
            for b in e[k]..e[k + 1] {
                s += self.acc_sum[b];
            }
            let mean = s / ((e[k + 1] - e[k]) as f64 * self.acc_n as f64);
            db[k] = js_round((10.0 * mean.max(1e-15).log10()).max(-150.0) * 10.0) / 10.0;
        }
        self.load_profile(&db);
        self.learned = Some(db);
    }

    /// Frisch gelerntes Rauschbild (dB je Band), einmal abholbar
    pub fn take_learned(&mut self) -> Option<[f64; DN_BANDS]> {
        self.learned.take()
    }

    pub fn reset(&mut self) {
        self.in_l.fill(0.0);
        self.in_r.fill(0.0);
        self.out_l.fill(0.0);
        self.out_r.fill(0.0);
        self.prev_s.fill(0.0);
        self.gsm.fill(1.0);
        self.smooth_p.fill(0.0);
        self.est.fill(0.0);
        self.sub_min.fill(f64::INFINITY);
        self.cur_min.fill(f64::INFINITY);
        self.sub_count = 0;
        self.fresh = true;
        self.hop_e = 0.0;
        self.loud_run = 0;
        self.pos = 0;
        self.count = 0;
        self.gr = 0.0;
    }

    /// Rechnet an Ort und Stelle (r = None: Mono). Liefert die Rauschabsenkung des letzten Rahmens (dB).
    pub fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) -> f64 {
        for i in 0..n {
            let p = self.pos;
            let xl = l[i] as f64;
            let xr = match &r {
                Some(r) => r[i] as f64,
                None => xl,
            };
            self.in_l[p] = xl;
            self.in_r[p] = xr;
            self.hop_e += xl * xl + xr * xr;
            l[i] = self.out_l[p] as f32;
            if let Some(r) = &mut r {
                r[i] = self.out_r[p] as f32;
            }
            self.out_l[p] = 0.0;
            self.out_r[p] = 0.0;
            self.pos = if p + 1 == DN_N { 0 } else { p + 1 };
            self.count += 1;
            if self.count == DN_HOP {
                self.count = 0;
                self.loud_run = if self.hop_e > 1e-12 { self.loud_run + 1 } else { 0 };
                self.hop_e = 0.0;
                self.frame();
            }
        }
        self.gr
    }

    fn track(&mut self) {
        let fresh = self.fresh;
        self.fresh = false;
        for k in 0..BINS {
            let s = if fresh {
                self.pw[k]
            } else {
                AUTO_SMOOTH * self.smooth_p[k] + (1.0 - AUTO_SMOOTH) * self.pw[k]
            };
            self.smooth_p[k] = s;
            let c = if fresh || s < self.cur_min[k] { s } else { self.cur_min[k] };
            self.cur_min[k] = c;
            let mut m = c;
            let mut o = k;
            for _ in 0..AUTO_WINDOWS {
                if self.sub_min[o] < m {
                    m = self.sub_min[o];
                }
                o += BINS;
            }
            self.est[k] = m;
        }
        self.sub_count += 1;
        if self.sub_count == AUTO_SUB {
            self.sub_count = 0;
            self.sub_min.copy_within(0..BINS * (AUTO_WINDOWS - 1), BINS);
            self.sub_min[..BINS].copy_from_slice(&self.cur_min[..]);
            self.cur_min.fill(f64::INFINITY);
        }
    }

    fn fft(&mut self, inverse: bool) {
        let (re, im) = (&mut self.re, &mut self.im);
        for i in 0..DN_N {
            let j = self.rev[i];
            if j > i {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let sgn = if inverse { 1.0 } else { -1.0 };
        let mut size = 2;
        while size <= DN_N {
            let half = size >> 1;
            let step = DN_N / size;
            let mut s = 0;
            while s < DN_N {
                for j in 0..half {
                    let wr = self.cos[j * step];
                    let wi = sgn * self.sin[j * step];
                    let a = s + j;
                    let b = a + half;
                    let tr = re[b] * wr - im[b] * wi;
                    let ti = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - tr;
                    im[b] = im[a] - ti;
                    re[a] += tr;
                    im[a] += ti;
                }
                s += size;
            }
            size <<= 1;
        }
    }

    fn frame(&mut self) {
        let mut q = self.pos;
        for j in 0..DN_N {
            self.re[j] = self.in_l[q] * self.win[j];
            self.im[j] = self.in_r[q] * self.win[j];
            q = if q + 1 == DN_N { 0 } else { q + 1 };
        }
        self.fft(false);
        let norm = 1.0 / (DN_N as f64 / 2.0);
        let mut ein = 0.0;
        for k in 0..BINS {
            let m = if k == 0 { 0 } else { DN_N - k };
            let a = self.re[k] * self.re[k] + self.im[k] * self.im[k];
            let b = self.re[m] * self.re[m] + self.im[m] * self.im[m];
            let p = (a + b) * 0.25 * norm;
            self.pw[k] = p;
            ein += p;
        }
        if self.loud_run >= DN_N / DN_HOP {
            self.track();
        }
        let mut eout = 0.0;
        if self.learning {
            if self.loud_run >= DN_N / DN_HOP {
                for k in 0..BINS {
                    self.acc_sum[k] += self.pw[k];
                }
                self.acc_n += 1;
            }
            self.gsm.fill(1.0);
            eout = ein;
        } else {
            let prof = self.use_profile && self.has_profile;
            let ad = self.alpha_dd;
            for k in 0..BINS {
                let nz = ((if prof { self.prof_pow[k] } else { self.est[k] * AUTO_BIAS }) * self.thr_f).max(1e-20);
                let gamma = self.pw[k] / nz;
                let xi = (ad * self.prev_s[k]) / nz + (1.0 - ad) * (gamma - 1.0).max(0.0);
                let g = xi / (1.0 + xi);
                self.prev_s[k] = g * g * self.pw[k];
                self.gain[k] = g;
            }
            let w = self.fsmooth;
            let fl = self.floor;
            let rel = self.rel;
            let mut prev = self.gain[0];
            for k in 0..BINS {
                let g = self.gain[k];
                let next = if k + 1 < BINS { self.gain[k + 1] } else { g };
                let gs = (1.0 - w) * g + w * (0.25 * prev + 0.5 * g + 0.25 * next);
                prev = g;
                let gf = fl + (1.0 - fl) * gs;
                let s = if gf > self.gsm[k] { gf } else { gf + (self.gsm[k] - gf) * rel };
                self.gsm[k] = s;
                eout += s * s * self.pw[k];
            }
        }
        self.gr = if ein > 1e-12 && eout > 0.0 {
            (10.0 * (ein / eout).log10()).min(80.0)
        } else {
            0.0
        };
        let listen = self.listen && !self.learning;
        for k in 0..BINS {
            let g = if listen { 1.0 - self.gsm[k] } else { self.gsm[k] };
            self.re[k] *= g;
            self.im[k] *= g;
            if k > 0 && k < DN_N / 2 {
                self.re[DN_N - k] *= g;
                self.im[DN_N - k] *= g;
            }
        }
        self.fft(true);
        let sc = 0.5 / DN_N as f64;
        let mut q = self.pos;
        for j in 0..DN_N {
            let w = self.win[j] * sc;
            self.out_l[q] += self.re[j] * w;
            self.out_r[q] += self.im[j] * w;
            q = if q + 1 == DN_N { 0 } else { q + 1 };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn edges_match_web() {
        let e = band_edges();
        assert_eq!(e[0], 0);
        assert_eq!(e[DN_BANDS], BINS);
        for k in 0..DN_BANDS {
            assert!(e[k + 1] > e[k]);
        }
    }

    #[test]
    fn identity_without_reduction() {
        let mut d = DenoiseDsp::new(48000.0);
        d.set(&[0.0, 0.0, 50.0, 0.0, 0.0, 0.0, 0.0]);
        let n = 128 * 60;
        let x: Vec<f32> = (0..n).map(|i| ((i * 7919) % 1000) as f32 / 1000.0 - 0.5).collect();
        let mut l = x.clone();
        for o in (0..n).step_by(128) {
            d.process(&mut l[o..o + 128], None, 128);
        }
        for i in DENOISE_LATENCY..n {
            assert!((l[i] - x[i - DENOISE_LATENCY]).abs() < 1e-5);
        }
    }
}
