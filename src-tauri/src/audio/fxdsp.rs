//! Dynamik-Module des FX-Racks (OPTO, FET, DE-ESSER, GATE), 1:1 aus der Web-Version übertragen
//! (src/audio/fxdsp.ts). Rechnet wie dort in doppelter Genauigkeit und legt jedes Sample als f32 ab,
//! damit Desktop und Browser gleich klingen (Test gegen eine Referenz aus scripts/fx-fixture.ts).
//!
//! Mono-Spuren rechnen einkanalig (r = None). Im Browser bekommt der Worklet dort links und rechts
//! dasselbe Signal; alle Module hier sind gekoppelt und symmetrisch, das Ergebnis ist also gleich.
//!
//! Echtzeit: keine Allokation.

use std::collections::HashMap;

use super::color::{ProgEqDsp, TapeDsp, TubeDsp, SHAPER_LATENCY};
use super::conv::Convolver;
use super::denoise::{DenoiseDsp, DENOISE_LATENCY, DN_BANDS};
use super::space::{ChorusDsp, EchoDsp, ReverbDsp};
use super::strip::knee_reduction;
use super::tune::{TuneDsp, TUNE_LATENCY};

/// Höchstzahl der Regler eines Moduls
pub const MAX_PARAMS: usize = 8;

fn coef(seconds: f64, sr: f64) -> f64 {
    (-1.0 / (seconds * sr).max(1.0)).exp()
}

fn lin(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

fn to_db(x: f64) -> f64 {
    if x > 1e-6 {
        20.0 * x.log10()
    } else {
        -120.0
    }
}

/// Welche Module die native Engine rechnen kann
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FxKind {
    Opto,
    Fet,
    DeEsser,
    Gate,
    Denoise,
    Tube,
    Tape,
    ProgEq,
    Tune,
    Chorus,
    Echo,
    Reverb,
}

impl FxKind {
    pub fn parse(t: &str) -> Option<Self> {
        Some(match t {
            "opto" => Self::Opto,
            "fet" => Self::Fet,
            "deesser" => Self::DeEsser,
            "gate" => Self::Gate,
            "denoise" => Self::Denoise,
            "tube" => Self::Tube,
            "tape" => Self::Tape,
            "progeq" => Self::ProgEq,
            "tune" => Self::Tune,
            "chorus" => Self::Chorus,
            "echo" => Self::Echo,
            "reverb" => Self::Reverb,
            _ => return None,
        })
    }

    /// Regler in fester Reihenfolge (Schlüssel wie in src/fx/<name>.ts) mit Grundstellung
    fn keys(self) -> &'static [(&'static str, f64)] {
        match self {
            Self::Opto => &[("gain", 0.0), ("peak", 50.0), ("mode", 0.0)],
            Self::Fet => &[
                ("input", 0.0),
                ("output", 0.0),
                ("attack", 4.0),
                ("release", 4.0),
                ("mix", 100.0),
                ("ratio", 0.0),
            ],
            Self::DeEsser => &[("freq", 6000.0), ("thresh", -28.0), ("range", 8.0), ("mode", 0.0), ("listen", 0.0)],
            Self::Gate => &[
                ("thresh", -40.0),
                ("range", 40.0),
                ("key", 20.0),
                ("attack", 1.0),
                ("hold", 50.0),
                ("release", 150.0),
            ],
            Self::Denoise => &[
                ("reduce", 15.0),
                ("thresh", 0.0),
                ("smooth", 50.0),
                ("mode", 0.0),
                ("listen", 0.0),
                ("learn", 0.0),
                ("prof", 0.0),
            ],
            Self::Tube => &[("drive", 9.0), ("tone", 20000.0), ("mix", 100.0), ("output", 0.0)],
            Self::Tape => &[("drive", 6.0), ("output", 0.0), ("speed", 1.0)],
            Self::ProgEq => &[
                ("lowBoost", 0.0),
                ("highBoost", 0.0),
                ("highAtten", 0.0),
                ("lowAtten", 0.0),
                ("bandwidth", 5.0),
                ("lowFreq", 2.0),
                ("highFreq", 2.0),
                ("attenSel", 1.0),
            ],
            Self::Tune => &[("speed", 40.0), ("key", 0.0), ("scale", 0.0)],
            Self::Chorus => &[("rate", 0.6), ("depth", 55.0), ("age", 40.0), ("mix", 50.0), ("mode", 0.0)],
            // bpm: Tempo des Projekts für SYNC (setzt die Oberfläche dazu, wie setTempo im Browser)
            Self::Echo => &[
                ("time", 375.0),
                ("feedback", 35.0),
                ("tone", 3500.0),
                ("wow", 25.0),
                ("mix", 100.0),
                ("sync", 0.0),
                ("bpm", 120.0),
            ],
            Self::Reverb => &[
                ("decay", 2.2),
                ("predelay", 20.0),
                ("tone", 7000.0),
                ("lowcut", 150.0),
                ("mix", 100.0),
                ("type", 0.0),
            ],
        }
    }

    /// Laufzeit in Samples (FxDef.latency): der Laufzeitausgleich rechnet damit
    pub fn latency(self) -> usize {
        match self {
            Self::Tube | Self::Tape => SHAPER_LATENCY,
            Self::Tune => TUNE_LATENCY,
            Self::Denoise => DENOISE_LATENCY,
            _ => 0,
        }
    }

    /// Meter zeigt den letzten Wert statt des größten (Notenanzeige von PITCH TUNE)
    pub fn meter_last(self) -> bool {
        self == Self::Tune
    }

    /// Macht aus einem Mono-Signal ein Stereo-Signal (das Rack gibt dann zwei gleiche Kanäle hinein)
    pub fn widens(self) -> bool {
        matches!(self, Self::Chorus | Self::Reverb)
    }
}

/// Reglerwerte eines Moduls, fest groß (passt ohne Allokation in den Audio-Thread)
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct FxParams {
    pub kind: FxKind,
    pub v: [f64; MAX_PARAMS],
}

impl FxParams {
    /// Aus FxUnit.params; fehlende Regler bekommen die Grundstellung wie `p.x ?? def` in fxdsp.ts
    pub fn from_map(kind: FxKind, m: &HashMap<String, f64>) -> Self {
        let mut v = [0.0; MAX_PARAMS];
        for (i, (k, def)) in kind.keys().iter().enumerate() {
            v[i] = m.get(*k).copied().filter(|x| x.is_finite()).unwrap_or(*def);
        }
        Self { kind, v }
    }
}

/// RBJ-Hochpass 2. Ordnung, Direktform I (Highpass in fxdsp.ts)
#[derive(Clone, Copy)]
struct Highpass {
    sr: f64,
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    x1: [f64; 2],
    x2: [f64; 2],
    y1: [f64; 2],
    y2: [f64; 2],
}

impl Highpass {
    fn new(sr: f64) -> Self {
        Self {
            sr,
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            x1: [0.0; 2],
            x2: [0.0; 2],
            y1: [0.0; 2],
            y2: [0.0; 2],
        }
    }

    fn set(&mut self, freq: f64) {
        let q = std::f64::consts::FRAC_1_SQRT_2;
        let f = freq.min(self.sr * 0.45);
        let w = (2.0 * std::f64::consts::PI * f) / self.sr;
        let alpha = w.sin() / (2.0 * q);
        let c = w.cos();
        let a0 = 1.0 + alpha;
        self.b0 = (1.0 + c) / 2.0 / a0;
        self.b1 = -(1.0 + c) / a0;
        self.b2 = self.b0;
        self.a1 = (-2.0 * c) / a0;
        self.a2 = (1.0 - alpha) / a0;
    }

    fn reset(&mut self) {
        self.x1 = [0.0; 2];
        self.x2 = [0.0; 2];
        self.y1 = [0.0; 2];
        self.y2 = [0.0; 2];
    }

    #[inline]
    fn tick(&mut self, x: f64, ch: usize) -> f64 {
        let y = self.b0 * x + self.b1 * self.x1[ch] + self.b2 * self.x2[ch] - self.a1 * self.y1[ch] - self.a2 * self.y2[ch];
        self.x2[ch] = self.x1[ch];
        self.x1[ch] = x;
        self.y2[ch] = self.y1[ch];
        self.y1[ch] = if y.abs() < 1e-20 { 0.0 } else { y };
        y
    }
}

// ---------- OPTO ----------

const OPTO_ATTACK: f64 = 0.01;
const OPTO_RELEASE_FAST: f64 = 0.06;
const OPTO_MEMORY: f64 = 0.9;
const OPTO_RELEASE_SLOW: f64 = 2.5;

pub struct OptoDsp {
    thr: f64,
    ratio: f64,
    knee: f64,
    gain_target: f64,
    gain: f64,
    lvl: f64,
    fast: f64,
    slow: f64,
    lvl_coef: f64,
    att: f64,
    rel_fast: f64,
    mem_att: f64,
    rel_slow: f64,
}

impl OptoDsp {
    fn new(sr: f64) -> Self {
        Self {
            thr: -15.0,
            ratio: 3.0,
            knee: 12.0,
            gain_target: 1.0,
            gain: 1.0,
            lvl: 0.0,
            fast: 0.0,
            slow: 0.0,
            lvl_coef: coef(0.004, sr),
            att: coef(OPTO_ATTACK, sr),
            rel_fast: coef(OPTO_RELEASE_FAST, sr),
            mem_att: coef(OPTO_MEMORY, sr),
            rel_slow: coef(OPTO_RELEASE_SLOW, sr),
        }
    }

    fn set(&mut self, p: &[f64]) {
        self.thr = -p[1] * 0.5;
        let limit = p[2].round() == 1.0;
        self.ratio = if limit { 12.0 } else { 3.0 };
        self.knee = if limit { 6.0 } else { 12.0 };
        self.gain_target = lin(p[0]);
    }

    fn reset(&mut self) {
        self.lvl = 0.0;
        self.fast = 0.0;
        self.slow = 0.0;
        self.gain = self.gain_target;
    }

    fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) -> f64 {
        let (thr, ratio, knee) = (self.thr, self.ratio, self.knee);
        let (mut lvl, mut fast, mut slow, mut gain) = (self.lvl, self.fast, self.slow, self.gain);
        let g_step = (self.gain_target - gain) / n as f64;
        let mut max_gr = 0.0;
        for i in 0..n {
            let a = match &r {
                Some(r) => (l[i].abs() as f64).max(r[i].abs() as f64),
                None => l[i].abs() as f64,
            };
            lvl = a * a + (lvl - a * a) * self.lvl_coef;
            let target = knee_reduction(10.0 * (lvl + 1e-12).log10() - thr, ratio, knee);
            fast = if target > fast {
                target + (fast - target) * self.att
            } else {
                target + (fast - target) * self.rel_fast
            };
            let half = fast * 0.5;
            slow = if half > slow {
                half + (slow - half) * self.mem_att
            } else {
                half + (slow - half) * self.rel_slow
            };
            let gr = if fast > slow { fast } else { slow };
            if gr > max_gr {
                max_gr = gr;
            }
            gain += g_step;
            let g = 10f64.powf(-gr / 20.0) * gain;
            let yl = l[i] as f64 * g;
            l[i] = (yl / (1.0 + 0.06 * yl.abs())) as f32;
            if let Some(r) = &mut r {
                let yr = r[i] as f64 * g;
                r[i] = (yr / (1.0 + 0.06 * yr.abs())) as f32;
            }
        }
        self.lvl = if lvl < 1e-20 { 0.0 } else { lvl };
        self.fast = fast;
        self.slow = slow;
        self.gain = self.gain_target;
        max_gr
    }
}

// ---------- FET ----------

const FET_RATIOS: [f64; 4] = [4.0, 8.0, 12.0, 20.0];
const FET_ALL: usize = 4;
const FET_THRESH: [f64; 5] = [-16.0, -14.0, -12.0, -10.0, -15.0];

fn fet_attack(knob: f64) -> f64 {
    let n = (knob.clamp(1.0, 7.0) - 1.0) / 6.0;
    800e-6 * (20.0f64 / 800.0).powf(n)
}

fn fet_release(knob: f64) -> f64 {
    let n = (knob.clamp(1.0, 7.0) - 1.0) / 6.0;
    1.1 * (0.05f64 / 1.1).powf(n)
}

fn fet_reduction(ratio: usize, in_db: f64) -> f64 {
    let over = in_db - FET_THRESH[ratio];
    if ratio != FET_ALL {
        return knee_reduction(over, FET_RATIOS[ratio], 2.0);
    }
    if over <= -3.0 {
        0.0
    } else if over < 3.0 {
        0.1 * (over + 3.0) * (over + 3.0)
    } else {
        (over * 1.2).min(40.0)
    }
}

pub struct FetDsp {
    sr: f64,
    in_target: f64,
    in_gain: f64,
    out_target: f64,
    out_gain: f64,
    mix_target: f64,
    mix: f64,
    ratio: usize,
    att: f64,
    rel: f64,
    sat: f64,
    env: f64,
}

impl FetDsp {
    fn new(sr: f64) -> Self {
        Self {
            sr,
            in_target: 1.0,
            in_gain: 1.0,
            out_target: 1.0,
            out_gain: 1.0,
            mix_target: 1.0,
            mix: 1.0,
            ratio: 0,
            att: 0.0,
            rel: 0.0,
            sat: 0.1,
            env: 0.0,
        }
    }

    fn set(&mut self, p: &[f64]) {
        self.in_target = lin(p[0]);
        self.out_target = lin(p[1]);
        self.mix_target = (p[4] / 100.0).clamp(0.0, 1.0);
        self.ratio = p[5].round().clamp(0.0, FET_ALL as f64) as usize;
        let all = self.ratio == FET_ALL;
        self.att = coef(fet_attack(p[2]) * if all { 2.5 } else { 1.0 }, self.sr);
        self.rel = coef(fet_release(p[3]) * if all { 0.6 } else { 1.0 }, self.sr);
        self.sat = if all { 0.45 } else { 0.08 };
    }

    fn reset(&mut self) {
        self.env = 0.0;
        self.in_gain = self.in_target;
        self.out_gain = self.out_target;
        self.mix = self.mix_target;
    }

    fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) -> f64 {
        let (att, rel, sat, ratio) = (self.att, self.rel, self.sat, self.ratio);
        let (mut env, mut in_gain, mut out_gain, mut mix) = (self.env, self.in_gain, self.out_gain, self.mix);
        let in_step = (self.in_target - in_gain) / n as f64;
        let out_step = (self.out_target - out_gain) / n as f64;
        let mix_step = (self.mix_target - mix) / n as f64;
        let mut max_gr = 0.0;
        for i in 0..n {
            in_gain += in_step;
            out_gain += out_step;
            mix += mix_step;
            let dl = l[i] as f64;
            let dr = r.as_ref().map_or(dl, |r| r[i] as f64);
            let xl = dl * in_gain;
            let xr = dr * in_gain;
            let target = fet_reduction(ratio, to_db(xl.abs().max(xr.abs())));
            env = if target > env {
                target + (env - target) * att
            } else {
                target + (env - target) * rel
            };
            if env > max_gr {
                max_gr = env;
            }
            let g = 10f64.powf(-env / 20.0);
            let k = sat * (0.3 + (env / 12.0).min(1.0));
            let mut yl = xl * g;
            yl = (yl / (1.0 + k * yl.abs())) * out_gain;
            l[i] = (dl * (1.0 - mix) + yl * mix) as f32;
            if let Some(r) = &mut r {
                let mut yr = xr * g;
                yr = (yr / (1.0 + k * yr.abs())) * out_gain;
                r[i] = (dr * (1.0 - mix) + yr * mix) as f32;
            }
        }
        self.env = env;
        self.in_gain = self.in_target;
        self.out_gain = self.out_target;
        self.mix = self.mix_target;
        max_gr
    }
}

// ---------- DE-ESSER ----------

const DEESS_RATIO: f64 = 5.0;

pub struct DeEsserDsp {
    hp: Highpass,
    thr: f64,
    range: f64,
    split: bool,
    listen: bool,
    env: f64,
    att: f64,
    rel: f64,
}

impl DeEsserDsp {
    fn new(sr: f64) -> Self {
        let mut hp = Highpass::new(sr);
        hp.set(6000.0);
        Self {
            hp,
            thr: -28.0,
            range: 8.0,
            split: true,
            listen: false,
            env: 0.0,
            att: coef(0.0005, sr),
            rel: coef(0.06, sr),
        }
    }

    fn set(&mut self, p: &[f64]) {
        self.hp.set(p[0]);
        self.thr = p[1];
        self.range = p[2];
        self.split = p[3].round() == 0.0;
        self.listen = p[4].round() == 1.0;
    }

    fn reset(&mut self) {
        self.hp.reset();
        self.env = 0.0;
    }

    fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) -> f64 {
        let (thr, range, split, listen, att, rel) = (self.thr, self.range, self.split, self.listen, self.att, self.rel);
        let mut env = self.env;
        let mut max_gr = 0.0;
        for i in 0..n {
            let xl = l[i] as f64;
            let hl = self.hp.tick(xl, 0);
            let (xr, hr) = match &r {
                Some(r) => {
                    let x = r[i] as f64;
                    (x, self.hp.tick(x, 1))
                }
                None => (xl, hl),
            };
            let target = range.min(knee_reduction(to_db(hl.abs().max(hr.abs())) - thr, DEESS_RATIO, 3.0));
            env = if target > env {
                target + (env - target) * att
            } else {
                target + (env - target) * rel
            };
            if env > max_gr {
                max_gr = env;
            }
            if listen {
                l[i] = hl as f32;
                if let Some(r) = &mut r {
                    r[i] = hr as f32;
                }
                continue;
            }
            let g = 10f64.powf(-env / 20.0);
            if split {
                l[i] = (xl - hl + hl * g) as f32;
                if let Some(r) = &mut r {
                    r[i] = (xr - hr + hr * g) as f32;
                }
            } else {
                l[i] = (xl * g) as f32;
                if let Some(r) = &mut r {
                    r[i] = (xr * g) as f32;
                }
            }
        }
        self.env = env;
        max_gr
    }
}

// ---------- GATE ----------

const GATE_HYSTERESIS: f64 = 4.0;

pub struct GateDsp {
    sr: f64,
    hp: Highpass,
    thr: f64,
    floor: f64,
    att: f64,
    rel: f64,
    hold_len: i64,
    hold_left: i64,
    open: bool,
    env: f64,
    g: f64,
    env_rel: f64,
}

impl GateDsp {
    fn new(sr: f64) -> Self {
        let mut hp = Highpass::new(sr);
        hp.set(20.0);
        let floor = lin(-40.0);
        Self {
            sr,
            hp,
            thr: -40.0,
            floor,
            att: 0.0,
            rel: 0.0,
            hold_len: 0,
            hold_left: 0,
            open: false,
            env: 0.0,
            g: floor,
            env_rel: coef(0.01, sr),
        }
    }

    fn set(&mut self, p: &[f64]) {
        self.thr = p[0];
        let range = p[1];
        self.floor = if range >= 80.0 { 0.0 } else { lin(-range) };
        self.att = coef(p[3] / 1000.0 / 5.0, self.sr);
        self.rel = coef(p[5] / 1000.0 / 5.0, self.sr);
        // Math.round in JS rundet .5 nach oben
        self.hold_len = (p[4] / 1000.0 * self.sr + 0.5).floor() as i64;
        self.hp.set(p[2]);
    }

    fn reset(&mut self) {
        self.hp.reset();
        self.env = 0.0;
        self.open = false;
        self.hold_left = 0;
        self.g = self.floor;
    }

    #[cfg(test)]
    pub fn is_open(&self) -> bool {
        self.open
    }

    fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) -> f64 {
        let (att, rel, floor, env_rel, hold_len) = (self.att, self.rel, self.floor, self.env_rel, self.hold_len);
        let open_lvl = lin(self.thr);
        let close_lvl = lin(self.thr - GATE_HYSTERESIS);
        let (mut env, mut open, mut hold_left, mut g) = (self.env, self.open, self.hold_left, self.g);
        let mut min_g: f64 = 1.0;
        for i in 0..n {
            let x = match &r {
                Some(r) => (l[i] as f64 + r[i] as f64) * 0.5,
                None => l[i] as f64,
            };
            let k = self.hp.tick(x, 0);
            let a = k.abs();
            env = if a > env { a } else { a + (env - a) * env_rel };
            if env >= open_lvl {
                open = true;
                hold_left = hold_len;
            } else if open && env < close_lvl {
                if hold_left > 0 {
                    hold_left -= 1;
                } else {
                    open = false;
                }
            }
            let target = if open { 1.0 } else { floor };
            g = if target > g {
                target + (g - target) * att
            } else {
                target + (g - target) * rel
            };
            if g < min_g {
                min_g = g;
            }
            l[i] = (l[i] as f64 * g) as f32;
            if let Some(r) = &mut r {
                r[i] = (r[i] as f64 * g) as f32;
            }
        }
        self.env = if env < 1e-20 { 0.0 } else { env };
        self.open = open;
        self.hold_left = hold_left;
        self.g = g;
        (-to_db(min_g)).min(80.0)
    }
}

// ---------- gemeinsame Hülle ----------

/// Ein Modul im Rack (wie ein Worklet-Prozessor in dsp-worklet.ts)
pub enum FxDsp {
    Opto(OptoDsp),
    Fet(FetDsp),
    DeEsser(DeEsserDsp),
    Gate(GateDsp),
    Denoise(Box<DenoiseDsp>),
    Tube(TubeDsp),
    Tape(TapeDsp),
    ProgEq(ProgEqDsp),
    Tune(Box<TuneDsp>),
    Chorus(Box<ChorusDsp>),
    Echo(Box<EchoDsp>),
    Reverb(Box<ReverbDsp>),
}

impl FxDsp {
    pub fn new(kind: FxKind, sr: f64) -> Self {
        match kind {
            FxKind::Opto => Self::Opto(OptoDsp::new(sr)),
            FxKind::Fet => Self::Fet(FetDsp::new(sr)),
            FxKind::DeEsser => Self::DeEsser(DeEsserDsp::new(sr)),
            FxKind::Gate => Self::Gate(GateDsp::new(sr)),
            FxKind::Denoise => Self::Denoise(Box::new(DenoiseDsp::new(sr))),
            FxKind::Tube => Self::Tube(TubeDsp::new(sr)),
            FxKind::Tape => Self::Tape(TapeDsp::new(sr)),
            FxKind::ProgEq => Self::ProgEq(ProgEqDsp::new(sr)),
            FxKind::Tune => Self::Tune(Box::new(TuneDsp::new(sr))),
            FxKind::Chorus => Self::Chorus(Box::new(ChorusDsp::new(sr))),
            FxKind::Echo => Self::Echo(Box::new(EchoDsp::new(sr))),
            FxKind::Reverb => Self::Reverb(Box::new(ReverbDsp::new(sr))),
        }
    }

    pub fn kind(&self) -> FxKind {
        match self {
            Self::Opto(_) => FxKind::Opto,
            Self::Fet(_) => FxKind::Fet,
            Self::DeEsser(_) => FxKind::DeEsser,
            Self::Gate(_) => FxKind::Gate,
            Self::Denoise(_) => FxKind::Denoise,
            Self::Tube(_) => FxKind::Tube,
            Self::Tape(_) => FxKind::Tape,
            Self::ProgEq(_) => FxKind::ProgEq,
            Self::Tune(_) => FxKind::Tune,
            Self::Chorus(_) => FxKind::Chorus,
            Self::Echo(_) => FxKind::Echo,
            Self::Reverb(_) => FxKind::Reverb,
        }
    }

    /// Neue Reglerwerte (anderer Modultyp wird ignoriert)
    pub fn set(&mut self, p: &FxParams) {
        if p.kind != self.kind() {
            return;
        }
        let v = &p.v[..];
        match self {
            Self::Opto(d) => d.set(v),
            Self::Fet(d) => d.set(v),
            Self::DeEsser(d) => d.set(v),
            Self::Gate(d) => d.set(v),
            Self::Denoise(d) => d.set(v),
            Self::Tube(d) => d.set(v),
            Self::Tape(d) => d.set(v),
            Self::ProgEq(d) => d.set(v),
            Self::Tune(d) => d.set(v),
            Self::Chorus(d) => d.set(v),
            Self::Echo(d) => d.set(v),
            Self::Reverb(d) => d.set(v),
        }
    }

    pub fn reset(&mut self) {
        match self {
            Self::Opto(d) => d.reset(),
            Self::Fet(d) => d.reset(),
            Self::DeEsser(d) => d.reset(),
            Self::Gate(d) => d.reset(),
            Self::Denoise(d) => d.reset(),
            Self::Tube(d) => d.reset(),
            Self::Tape(d) => d.reset(),
            Self::ProgEq(d) => d.reset(),
            Self::Tune(d) => d.reset(),
            Self::Chorus(d) => d.reset(),
            Self::Echo(d) => d.reset(),
            Self::Reverb(d) => d.reset(),
        }
    }

    /// Im Steuer-Thread nach set(): Vorarbeit, die allokiert (Impulsantwort des Halls)
    pub fn prepare(&mut self) {
        if let Self::Reverb(d) = self {
            d.prepare();
        }
    }

    /// Zustand aus dem Modul des alten Racks ist übernommen (swap); Vorarbeit des frischen Moduls
    /// (jetzt in `fresh`) holen, falls sie zu anderen Reglern gehört
    pub fn adopt(&mut self, fresh: &mut FxDsp) {
        match (self, fresh) {
            (Self::Reverb(a), Self::Reverb(b)) => a.adopt_ir(b),
            (Self::Denoise(a), Self::Denoise(b)) => a.adopt_profile(b),
            _ => {}
        }
    }

    /// Werte, die nicht in FxParams passen (gelerntes Rauschbild des DENOISER), aus FxUnit.params
    pub fn set_extra(&mut self, m: &HashMap<String, f64>) {
        if let Self::Denoise(d) = self {
            d.set_profile(super::denoise::profile_of(m).as_ref());
        }
    }

    /// DENOISER: frisch gelerntes Rauschbild (dB je Band), einmal abholbar
    pub fn take_learned(&mut self) -> Option<[f64; DN_BANDS]> {
        match self {
            Self::Denoise(d) => d.take_learned(),
            _ => None,
        }
    }

    /// Neue Faltung für den Hall; gibt zurück, was freizugeben ist
    pub fn load_ir(&mut self, conv: Box<Convolver>) -> Option<Box<Convolver>> {
        match self {
            Self::Reverb(d) => d.load(conv),
            _ => Some(conv),
        }
    }

    /// Ausgeblendete Faltung zum Freigeben
    pub fn take_spent(&mut self) -> Option<Box<Convolver>> {
        match self {
            Self::Reverb(d) => d.take_spent(),
            _ => None,
        }
    }

    /// Rechnet an Ort und Stelle, liefert die größte Pegelreduktion des Blocks (dB)
    pub fn process(&mut self, l: &mut [f32], r: Option<&mut [f32]>, n: usize) -> f64 {
        match self {
            Self::Opto(d) => d.process(l, r, n),
            Self::Fet(d) => d.process(l, r, n),
            Self::DeEsser(d) => d.process(l, r, n),
            Self::Gate(d) => d.process(l, r, n),
            Self::Denoise(d) => d.process(l, r, n),
            Self::Tube(d) => {
                d.process(l, r, n);
                0.0
            }
            Self::Tape(d) => {
                d.process(l, r, n);
                0.0
            }
            Self::ProgEq(d) => {
                d.process(l, r, n);
                0.0
            }
            Self::Tune(d) => d.process(l, r, n),
            Self::Chorus(d) => {
                d.process(l, r, n);
                0.0
            }
            Self::Echo(d) => {
                d.process(l, r, n);
                0.0
            }
            Self::Reverb(d) => {
                d.process(l, r, n);
                0.0
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Change {
        block: usize,
        params: HashMap<String, f64>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Run {
        settings: Vec<Change>,
        out_l: String,
        out_r: Option<String>,
        gr: Vec<f64>,
    }

    #[derive(Deserialize)]
    struct Case {
        #[serde(rename = "type")]
        kind: String,
        stereo: Run,
        mono: Run,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        sample_rate: f64,
        block: usize,
        in_l: String,
        in_r: String,
        cases: Vec<Case>,
    }

    fn floats(b64: &str) -> Vec<f32> {
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64).unwrap();
        bytes.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()
    }

    fn check(kind: FxKind, run: &Run, fx: &Fixture, stereo: bool) -> (f32, f64) {
        let mut l = floats(&fx.in_l);
        let mut r = floats(&fx.in_r);
        let mut dsp = FxDsp::new(kind, fx.sample_rate);
        let blocks = l.len() / fx.block;
        let mut dev_gr: f64 = 0.0;
        for b in 0..blocks {
            if let Some(c) = run.settings.iter().find(|c| c.block == b) {
                dsp.set(&FxParams::from_map(kind, &c.params));
                dsp.set_extra(&c.params);
                if b == 0 {
                    dsp.reset();
                }
            }
            let o = b * fx.block;
            let lb = &mut l[o..o + fx.block];
            let gr = if stereo {
                dsp.process(lb, Some(&mut r[o..o + fx.block]), fx.block)
            } else {
                dsp.process(lb, None, fx.block)
            };
            dev_gr = dev_gr.max((gr - run.gr[b]).abs());
        }
        let want_l = floats(&run.out_l);
        let mut dev = l.iter().zip(&want_l).fold(0f32, |a, (x, y)| a.max((x - y).abs()));
        if let Some(want_r) = &run.out_r {
            let want_r = floats(want_r);
            dev = r.iter().zip(&want_r).fold(dev, |a, (x, y)| a.max((x - y).abs()));
        }
        (dev, dev_gr)
    }

    /// Vergleicht mit der Web-Version (Referenz aus scripts/fx-fixture.ts)
    #[test]
    fn matches_web_version() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/fx.json");
        let fx: Fixture = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(fx.cases.len(), 6);
        for c in &fx.cases {
            let kind = FxKind::parse(&c.kind).unwrap();
            for (run, stereo) in [(&c.stereo, true), (&c.mono, false)] {
                let (dev, dev_gr) = check(kind, run, &fx, stereo);
                println!("{} {}: Abweichung {dev:e}, GR {dev_gr:e} dB", c.kind, if stereo { "stereo" } else { "mono" });
                assert!(dev < 1e-6, "{} weicht ab: {dev}", c.kind);
                assert!(dev_gr < 1e-6, "{} GR weicht ab: {dev_gr}", c.kind);
            }
        }
    }
}
