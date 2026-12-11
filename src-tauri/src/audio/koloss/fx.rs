//! Effektkette des KOLOSS (Spiegel von src/midi/koloss/fx.ts): Drive → Chorus → Phaser → Delay →
//! Hall. Puffer werden beim Bau angelegt (nicht im Audio-Thread), Rechnung wie im Browser.

use std::f64::consts::PI;

use super::params::{KFx, SYNC_BEATS};

pub fn sat(x: f64) -> f64 {
    if x > 3.0 {
        return 1.0;
    }
    if x < -3.0 {
        return -1.0;
    }
    let x2 = x * x;
    (x * (27.0 + x2)) / (27.0 + 9.0 * x2)
}

fn wet_dry(mix: f64) -> (f64, f64) {
    (1.0 - (mix - 0.5).max(0.0) * 2.0, (mix * 2.0).min(1.0))
}

fn clamp01(v: f64) -> f64 {
    v.clamp(0.0, 1.0)
}

const COMBS: [usize; 4] = [1116, 1188, 1277, 1356];
const APS: [usize; 2] = [556, 441];
const SPREAD: usize = 23;

struct Reverb {
    combs: Vec<Vec<f32>>,
    c_idx: Vec<usize>,
    c_lp: Vec<f64>,
    aps: Vec<Vec<f32>>,
    a_idx: Vec<usize>,
}

/// Math.round wie in JavaScript (halbe Werte nach oben)
fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

impl Reverb {
    fn new(sr: f64) -> Self {
        let k = sr / 44100.0;
        let mut r = Reverb {
            combs: vec![],
            c_idx: vec![],
            c_lp: vec![],
            aps: vec![],
            a_idx: vec![],
        };
        for ch in 0..2 {
            for c in COMBS {
                r.combs.push(vec![0.0; js_round((c + ch * SPREAD) as f64 * k * 1.25) as usize]);
                r.c_idx.push(0);
                r.c_lp.push(0.0);
            }
            for a in APS {
                r.aps.push(vec![0.0; js_round((a + ch * SPREAD) as f64 * k) as usize]);
                r.a_idx.push(0);
            }
        }
        r
    }

    #[allow(clippy::too_many_arguments)]
    fn process(&mut self, l: &mut [f32], r: &mut [f32], from: usize, to: usize, size: f64, damp: f64, mix: f64) {
        let fb = 0.7 + size * 0.27;
        let d = 0.05 + damp * 0.6;
        let (dry, wet) = wet_dry(mix);
        let (nc, na) = (COMBS.len(), APS.len());
        let len_k = 0.55 + size * 0.45;
        for i in from..to {
            let input = (l[i] as f64 + r[i] as f64) * 0.5 * 0.2;
            let mut out = [0.0f64; 2];
            for (ch, o) in out.iter_mut().enumerate() {
                let mut acc = 0.0;
                for c in 0..nc {
                    let j = ch * nc + c;
                    let buf = &mut self.combs[j];
                    let len = ((buf.len() as f64 * len_k).floor() as usize).max(8);
                    let mut idx = self.c_idx[j];
                    if idx >= len {
                        idx = 0;
                    }
                    let y = buf[idx] as f64;
                    self.c_lp[j] = y + (self.c_lp[j] - y) * d;
                    buf[idx] = (input + self.c_lp[j] * fb) as f32;
                    self.c_idx[j] = idx + 1;
                    acc += y;
                }
                for a in 0..na {
                    let j = ch * na + a;
                    let buf = &mut self.aps[j];
                    let idx = self.a_idx[j];
                    let b = buf[idx] as f64;
                    let y = b - acc;
                    buf[idx] = (acc + b * 0.5) as f32;
                    self.a_idx[j] = if idx + 1 >= buf.len() { 0 } else { idx + 1 };
                    acc = y;
                }
                *o = acc;
            }
            l[i] = (l[i] as f64 * dry + out[0] * wet) as f32;
            r[i] = (r[i] as f64 * dry + out[1] * wet) as f32;
        }
    }
}

struct Delay {
    l: Vec<f32>,
    r: Vec<f32>,
    w: i64,
    lp_l: f64,
    lp_r: f64,
    hp_l: f64,
    hp_r: f64,
    cur: f64,
    sr: f64,
}

impl Delay {
    fn new(sr: f64) -> Self {
        let n = 1usize << (sr * 2.6).log2().ceil() as u32;
        Delay {
            l: vec![0.0; n],
            r: vec![0.0; n],
            w: 0,
            lp_l: 0.0,
            lp_r: 0.0,
            hp_l: 0.0,
            hp_r: 0.0,
            cur: -1.0,
            sr,
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn process(&mut self, l: &mut [f32], r: &mut [f32], from: usize, to: usize, beats: f64, bpm: f64, fb: f64, tone: f64, ping: bool, mix: f64) {
        let target = ((beats * 60.0) / bpm).min(2.5) * self.sr;
        if self.cur < 0.0 {
            self.cur = target;
        }
        let mask = (self.l.len() - 1) as i64;
        let lp_c = ((-2.0 * PI * (800.0 * 20f64.powf(tone))) / self.sr).exp();
        let hp_c = ((-2.0 * PI * 90.0) / self.sr).exp();
        let (dry, wet) = wet_dry(mix);
        for i in from..to {
            self.cur += (target - self.cur) * 0.0005;
            let rp = self.w as f64 - self.cur;
            let ri = rp.floor() as i64;
            let fr = rp - ri as f64;
            let (a, b) = ((ri & mask) as usize, ((ri + 1) & mask) as usize);
            let mut dl = self.l[a] as f64 + (self.l[b] as f64 - self.l[a] as f64) * fr;
            let mut dr = self.r[a] as f64 + (self.r[b] as f64 - self.r[a] as f64) * fr;
            self.lp_l = dl + (self.lp_l - dl) * lp_c;
            self.lp_r = dr + (self.lp_r - dr) * lp_c;
            self.hp_l = self.lp_l + (self.hp_l - self.lp_l) * hp_c;
            self.hp_r = self.lp_r + (self.hp_r - self.lp_r) * hp_c;
            dl = self.lp_l - self.hp_l;
            dr = self.lp_r - self.hp_r;
            let wi = (self.w & mask) as usize;
            if ping {
                self.l[wi] = ((l[i] as f64 + r[i] as f64) * 0.5 + dr * fb) as f32;
                self.r[wi] = (dl * fb) as f32;
            } else {
                self.l[wi] = (l[i] as f64 + dl * fb) as f32;
                self.r[wi] = (r[i] as f64 + dr * fb) as f32;
            }
            self.w += 1;
            l[i] = (l[i] as f64 * dry + dl * wet) as f32;
            r[i] = (r[i] as f64 * dry + dr * wet) as f32;
        }
    }
}

struct Chorus {
    l: Vec<f32>,
    r: Vec<f32>,
    w: i64,
    ph: f64,
    sr: f64,
}

impl Chorus {
    fn new(sr: f64) -> Self {
        let n = 1usize << (sr * 0.05).log2().ceil() as u32;
        Chorus {
            l: vec![0.0; n],
            r: vec![0.0; n],
            w: 0,
            ph: 0.0,
            sr,
        }
    }

    fn rd(buf: &[f32], w: i64, mask: i64, d: f64) -> f64 {
        let rp = w as f64 - d;
        let ri = rp.floor() as i64;
        let fr = rp - ri as f64;
        let x = buf[(ri & mask) as usize] as f64;
        x + (buf[((ri + 1) & mask) as usize] as f64 - x) * fr
    }

    #[allow(clippy::too_many_arguments)]
    fn process(&mut self, l: &mut [f32], r: &mut [f32], from: usize, to: usize, rate: f64, depth: f64, mix: f64) {
        let mask = (self.l.len() - 1) as i64;
        let inc = (0.08 * 40f64.powf(rate)) / self.sr;
        let base = 0.011 * self.sr;
        let dep = (0.0005 + depth * 0.007) * self.sr;
        let (dry, wet) = wet_dry(mix);
        for i in from..to {
            let wi = (self.w & mask) as usize;
            self.l[wi] = l[i];
            self.r[wi] = r[i];
            self.ph += inc;
            if self.ph >= 1.0 {
                self.ph -= 1.0;
            }
            let s1 = (2.0 * PI * self.ph).sin();
            let s2 = (2.0 * PI * (self.ph + 0.25)).sin();
            let wl = Self::rd(&self.l, self.w, mask, base + dep * s1) * 0.7 + Self::rd(&self.r, self.w, mask, base * 1.3 + dep * s2) * 0.3;
            let wr = Self::rd(&self.r, self.w, mask, base - dep * s1) * 0.7 + Self::rd(&self.l, self.w, mask, base * 1.3 - dep * s2) * 0.3;
            self.w += 1;
            l[i] = (l[i] as f64 * dry + wl * wet) as f32;
            r[i] = (r[i] as f64 * dry + wr * wet) as f32;
        }
    }
}

struct Phaser {
    zl: [f64; 4],
    zr: [f64; 4],
    ph: f64,
    fbl: f64,
    fbr: f64,
    al: f64,
    ar: f64,
    sr: f64,
}

impl Phaser {
    fn new(sr: f64) -> Self {
        Phaser {
            zl: [0.0; 4],
            zr: [0.0; 4],
            ph: 0.0,
            fbl: 0.0,
            fbr: 0.0,
            al: 0.0,
            ar: 0.0,
            sr,
        }
    }

    fn coef(&self, s: f64, depth: f64) -> f64 {
        let f = 250.0 * 14f64.powf(depth * (0.5 + 0.5 * s));
        let t = ((PI * f.min(self.sr * 0.45)) / self.sr).tan();
        (t - 1.0) / (t + 1.0)
    }

    #[allow(clippy::too_many_arguments)]
    fn process(&mut self, l: &mut [f32], r: &mut [f32], from: usize, to: usize, rate: f64, depth: f64, fb: f64, mix: f64) {
        let inc = (0.05 * 60f64.powf(rate)) / self.sr;
        let (dry, wet) = wet_dry(mix);
        // Wie im Browser: Koeffizienten zu Beginn jedes Aufrufs und alle 16 Samples
        let (mut al, mut ar) = (0.0, 0.0);
        for i in from..to {
            if (i - from) % 16 == 0 {
                self.ph += inc * 16.0;
                if self.ph >= 1.0 {
                    self.ph -= 1.0;
                }
                al = self.coef((2.0 * PI * self.ph).sin(), depth);
                ar = self.coef((2.0 * PI * (self.ph + 0.25)).sin(), depth);
                self.al = al;
                self.ar = ar;
            }
            let mut xl = l[i] as f64 + self.fbl * fb;
            let mut xr = r[i] as f64 + self.fbr * fb;
            for s in 0..4 {
                let yl = al * xl + self.zl[s];
                self.zl[s] = xl - al * yl;
                xl = yl;
                let yr = ar * xr + self.zr[s];
                self.zr[s] = xr - ar * yr;
                xr = yr;
            }
            self.fbl = xl;
            self.fbr = xr;
            l[i] = (l[i] as f64 * dry + (l[i] as f64 + xl) * 0.5 * wet) as f32;
            r[i] = (r[i] as f64 * dry + (r[i] as f64 + xr) * 0.5 * wet) as f32;
        }
    }
}

#[derive(Default, Clone, Copy)]
pub struct FxMods {
    pub dist: f64,
    pub chorus: f64,
    pub delay: f64,
    pub reverb: f64,
}

/// Alle Effekte vorab angelegt: Ein- und Ausschalten im Audio-Thread ohne Speicheranforderung
pub struct FxChain {
    reverb: Box<Reverb>,
    delay: Box<Delay>,
    chorus: Box<Chorus>,
    phaser: Phaser,
    dlp_l: f64,
    dlp_r: f64,
    sr: f64,
}

impl FxChain {
    pub fn new(sr: f64) -> Self {
        FxChain {
            reverb: Box::new(Reverb::new(sr)),
            delay: Box::new(Delay::new(sr)),
            chorus: Box::new(Chorus::new(sr)),
            phaser: Phaser::new(sr),
            dlp_l: 0.0,
            dlp_r: 0.0,
            sr,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], from: usize, to: usize, fx: &KFx, bpm: f64, m: &FxMods) {
        let sr = self.sr;
        if fx.dist.on {
            let drive = clamp01(fx.dist.drive + m.dist);
            let pre = 1.0 + drive * drive * 30.0;
            let post = 1.0 / (1.0 + drive * 2.5);
            let c = ((-2.0 * PI * (700.0 * 26f64.powf(fx.dist.tone))) / sr).exp();
            let (dry, wet) = wet_dry(fx.dist.mix);
            for i in from..to {
                let yl = sat(l[i] as f64 * pre) * post;
                let yr = sat(r[i] as f64 * pre) * post;
                self.dlp_l = yl + (self.dlp_l - yl) * c;
                self.dlp_r = yr + (self.dlp_r - yr) * c;
                l[i] = (l[i] as f64 * dry + self.dlp_l * wet) as f32;
                r[i] = (r[i] as f64 * dry + self.dlp_r * wet) as f32;
            }
        }
        if fx.chorus.on {
            self.chorus
                .process(l, r, from, to, fx.chorus.rate, fx.chorus.depth, clamp01(fx.chorus.mix + m.chorus));
        }
        if fx.phaser.on {
            self.phaser
                .process(l, r, from, to, fx.phaser.rate, fx.phaser.depth, fx.phaser.fb, fx.phaser.mix);
        }
        if fx.delay.on {
            let beats = SYNC_BEATS[fx.delay.sync];
            let beats = if beats > 0.0 { beats } else { 0.75 };
            self.delay.process(
                l,
                r,
                from,
                to,
                beats,
                bpm,
                fx.delay.fb,
                fx.delay.tone,
                fx.delay.ping,
                clamp01(fx.delay.mix + m.delay),
            );
        }
        let rv_mix = clamp01(fx.reverb.mix + m.reverb);
        if fx.reverb.on && rv_mix > 0.0 {
            self.reverb.process(l, r, from, to, fx.reverb.size, fx.reverb.damp, rv_mix);
        }
    }
}

/// Wie lange die Effekte nachklingen (s), fxTail in fx.ts
pub fn fx_tail(fx: &KFx, bpm: f64) -> f64 {
    let mut t: f64 = 0.0;
    if fx.chorus.on || fx.phaser.on {
        t = 0.05;
    }
    if fx.delay.on {
        let beats = SYNC_BEATS[fx.delay.sync];
        let beats = if beats > 0.0 { beats } else { 0.75 };
        let d = ((beats * 60.0) / bpm).min(2.5);
        t = t.max((d * ((1e-3f64).ln() / fx.delay.fb.max(0.05).ln() + 1.0)).min(10.0));
    }
    if fx.reverb.on && fx.reverb.mix > 0.0 {
        t = t.max(0.4 + fx.reverb.size * 5.0);
    }
    t
}
