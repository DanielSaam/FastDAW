//! Master-Sektion (Mastering-Konsole) der nativen Engine wie im Browser (src/master.ts,
//! audio/masterchain.ts, audio/masterdsp.ts, audio/masteringdsp.ts):
//!
//!   Summe ─ INPUT+EQ ─ BUS COMP ─ FX-Rack ─ STEREO ─ Fader ─ LIMIT ─ Meter ─ MONO ─ Ausgang
//!       └──────────── VERGLEICH (Bypass mit Lautheitsausgleich) ────────┘
//!
//! Lautheit wird am Eingang und hinter dem Limiter gemessen (mastering.rs, LoudnessDsp).
//! Bus-Kompressor und Limiter sind 1:1 aus masterdsp.ts übertragen (f64 rechnen, f32 ablegen,
//! Blöcke zu 128 Samples wie der AudioWorklet). Jede Stufe sitzt wie im Browser in einem Insert:
//! IN blendet in 15 ms zwischen Effekt und Durchgang, 120 ms nach dem Ausschalten rechnet die Stufe
//! nicht mehr und vergisst ihren Zustand.
//!
//! Echtzeit: Speicher wird beim Anlegen reserviert, process() allokiert nicht.

use std::sync::atomic::{AtomicU32, Ordering};

use serde::Deserialize;

use super::mastering::{LoudnessDsp, MasterEq, MasterEqDsp, MasterInput, StereoDsp, LOUD_FIELDS};
use super::mix::MAX_BLOCK;
use super::rack::Rack;
use super::strip::{biquad_coefs, FilterSetting, FilterType};

/// Wie in master.ts
const BUS_KNEE_DB: f64 = 4.0;
const LIMIT_LOOKAHEAD: f64 = 0.0015;
pub(crate) const LIMIT_TP_DELAY: usize = 4;
/// Sidechain-Hochpass des Bus-Kompressors (BUS_SC_HPF in master.ts)
const BUS_SC_HPF: f64 = 90.0;
const LIMIT_RELEASE: f64 = 0.08;
const AUTO_FAST: f64 = 0.1;
const AUTO_SLOW: f64 = 1.2;
const AUTO_MEMORY: f64 = 0.5;
/// Render-Block des AudioWorklets
const QUANTUM: usize = 128;
/// Insert: Zeitkonstante der IN-Umschaltung, danach abstecken
const INSERT_TAU: f64 = 0.015;
const UNPLUG_S: f64 = 0.12;
const FADER_TAU: f64 = 0.01;

fn coef(seconds: f64, sr: f64) -> f64 {
    (-1.0 / (seconds * sr).max(1.0)).exp()
}

fn lin(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

/// Gesamte Laufzeit des Limiters in Samples (limiterLatency in master.ts)
pub fn limiter_latency(sr: f64) -> usize {
    ((LIMIT_LOOKAHEAD * sr).round() as usize).max(1) - 1 + LIMIT_TP_DELAY
}

/// busCurveDb in master.ts
fn bus_curve_db(threshold: f64, ratio: f64, in_db: f64) -> f64 {
    let knee = BUS_KNEE_DB;
    let over = in_db - threshold;
    let slope = 1.0 / ratio - 1.0;
    if over.abs() <= knee / 2.0 {
        return in_db + (slope * (over + knee / 2.0).powi(2)) / (2.0 * knee);
    }
    if over <= 0.0 {
        return in_db;
    }
    threshold + over / ratio
}

fn bus_reduction_db(threshold: f64, ratio: f64, in_db: f64) -> f64 {
    in_db - bus_curve_db(threshold, ratio, in_db)
}

// ---------- Einstellungen ----------

fn hundred() -> f64 {
    100.0
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BusComp {
    pub on: bool,
    pub threshold: f64,
    pub ratio: f64,
    /// ms
    pub attack: f64,
    /// s, 0 = AUTO
    pub release: f64,
    pub makeup: f64,
    /// Parallelkompression: Anteil komprimiert in %
    #[serde(default = "hundred")]
    pub mix: f64,
    /// Sidechain-Hochpass
    #[serde(default)]
    pub sc_hpf: bool,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Width {
    pub on: bool,
    pub amount: f64,
    /// BASS MONO in Hz, 0 = aus
    #[serde(default)]
    pub bass_mono: f64,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
pub struct Limiter {
    pub on: bool,
    pub gain: f64,
    pub ceiling: f64,
}

/// MasterBus aus master.ts ohne Rack, dazu MONO und VERGLEICH (Abhörschalter)
#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
pub struct MasterSettings {
    #[serde(default)]
    pub input: MasterInput,
    #[serde(default)]
    pub eq: MasterEq,
    pub comp: BusComp,
    pub width: Width,
    pub limiter: Limiter,
    #[serde(default)]
    pub mono: bool,
    /// VERGLEICH: Pegel (dB) des unbearbeiteten Signals, None = aus
    #[serde(default)]
    pub compare: Option<f64>,
}

impl Default for MasterSettings {
    /// createMaster() in master.ts
    fn default() -> Self {
        Self {
            input: MasterInput::default(),
            eq: MasterEq::default(),
            comp: BusComp {
                on: false,
                threshold: -10.0,
                ratio: 4.0,
                attack: 10.0,
                release: 0.0,
                makeup: 0.0,
                mix: 100.0,
                sc_hpf: false,
            },
            width: Width {
                on: false,
                amount: 100.0,
                bass_mono: 0.0,
            },
            limiter: Limiter {
                on: false,
                gain: 0.0,
                ceiling: -0.3,
            },
            mono: false,
            compare: None,
        }
    }
}

// ---------- Bus-Kompressor ----------

/// BusCompDsp in masterdsp.ts: stereo gekoppelt, Spitzenwert, weiches Knie, AUTO-Release
pub struct BusCompDsp {
    sr: f64,
    threshold: f64,
    ratio: f64,
    att: f64,
    rel: f64,
    auto: bool,
    rel_fast: f64,
    rel_slow: f64,
    mem_att: f64,
    makeup_target: f64,
    makeup: f64,
    env: f64,
    slow: f64,
    mix_target: f64,
    mix: f64,
    sc: bool,
    sc_coefs: [f64; 5],
    sc_state: [f64; 8],
}

impl BusCompDsp {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            threshold: -10.0,
            ratio: 4.0,
            att: 0.0,
            rel: 0.0,
            auto: true,
            rel_fast: coef(AUTO_FAST, sr),
            rel_slow: coef(AUTO_SLOW, sr),
            mem_att: coef(AUTO_MEMORY, sr),
            makeup_target: 1.0,
            makeup: 1.0,
            env: 0.0,
            slow: 0.0,
            mix_target: 1.0,
            mix: 1.0,
            sc: false,
            sc_coefs: biquad_coefs(
                &FilterSetting {
                    kind: FilterType::Highpass,
                    frequency: BUS_SC_HPF,
                    q: super::mastering::BUTTERWORTH_Q_DB,
                    gain: 0.0,
                    active: true,
                },
                sr,
            ),
            sc_state: [0.0; 8],
        }
    }

    pub fn set(&mut self, p: &BusComp) {
        self.threshold = p.threshold;
        self.ratio = p.ratio;
        self.att = coef(p.attack / 1000.0, self.sr);
        self.auto = p.release == 0.0;
        self.rel = if self.auto { self.rel_fast } else { coef(p.release, self.sr) };
        self.makeup_target = lin(p.makeup);
        self.mix_target = p.mix / 100.0;
        if p.sc_hpf && !self.sc {
            self.sc_state = [0.0; 8];
        }
        self.sc = p.sc_hpf;
    }

    pub fn reset(&mut self) {
        self.env = 0.0;
        self.slow = 0.0;
        self.makeup = self.makeup_target;
        self.mix = self.mix_target;
        self.sc_state = [0.0; 8];
    }

    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], n: usize) -> f64 {
        let (threshold, ratio, att, rel, auto, rel_slow, mem_att) = (self.threshold, self.ratio, self.att, self.rel, self.auto, self.rel_slow, self.mem_att);
        let mut env = self.env;
        let mut slow = self.slow;
        let mut mk = self.makeup;
        let mk_step = (self.makeup_target - mk) / n as f64;
        let mut mx = self.mix;
        let mx_step = (self.mix_target - mx) / n as f64;
        let parallel = mx != 1.0 || mx_step != 0.0;
        let (sc, c) = (self.sc, self.sc_coefs);
        let st = &mut self.sc_state;
        let mut max_gr = 0.0;
        for i in 0..n {
            let peak = if sc {
                let (xl, xr) = (l[i] as f64, r[i] as f64);
                let mut yl = c[0] * xl + c[1] * st[0] + c[2] * st[1] - c[3] * st[2] - c[4] * st[3];
                if yl < 1e-25 && yl > -1e-25 {
                    yl = 0.0;
                }
                st[1] = st[0];
                st[0] = xl;
                st[3] = st[2];
                st[2] = yl;
                let mut yr = c[0] * xr + c[1] * st[4] + c[2] * st[5] - c[3] * st[6] - c[4] * st[7];
                if yr < 1e-25 && yr > -1e-25 {
                    yr = 0.0;
                }
                st[5] = st[4];
                st[4] = xr;
                st[7] = st[6];
                st[6] = yr;
                yl.abs().max(yr.abs())
            } else {
                (l[i].abs() as f64).max(r[i].abs() as f64)
            };
            let in_db = if peak > 1e-6 { 20.0 * peak.log10() } else { -120.0 };
            let target = if in_db > threshold - BUS_KNEE_DB {
                bus_reduction_db(threshold, ratio, in_db)
            } else {
                0.0
            };
            env = if target > env {
                target + (env - target) * att
            } else {
                target + (env - target) * rel
            };
            let mut gr = env;
            if auto {
                slow = if env > slow {
                    env + (slow - env) * mem_att
                } else {
                    env + (slow - env) * rel_slow
                };
                if slow > gr {
                    gr = slow;
                }
            }
            if gr > max_gr {
                max_gr = gr;
            }
            mk += mk_step;
            let mut g = 10f64.powf(-gr / 20.0) * mk;
            if parallel {
                mx += mx_step;
                g = g * mx + (1.0 - mx);
            }
            l[i] = (l[i] as f64 * g) as f32;
            r[i] = (r[i] as f64 * g) as f32;
        }
        self.env = env;
        self.slow = slow;
        self.makeup = self.makeup_target;
        self.mix = self.mix_target;
        max_gr
    }
}

// ---------- Limiter ----------

/// TP_TAPS in masterdsp.ts: Zwischenwerte bei 1/4, 2/4, 3/4 (gefenstertes Sinc)
pub(crate) fn tp_taps() -> [[f64; 2 * LIMIT_TP_DELAY]; 3] {
    let w = 2 * LIMIT_TP_DELAY;
    [0.25, 0.5, 0.75].map(|f| {
        let mut row = [0.0; 2 * LIMIT_TP_DELAY];
        let mut sum = 0.0;
        for (j, v) in row.iter_mut().enumerate().take(w) {
            let u = j as f64 - (LIMIT_TP_DELAY as f64 - 1.0) - f;
            let sinc = if u == 0.0 {
                1.0
            } else {
                (std::f64::consts::PI * u).sin() / (std::f64::consts::PI * u)
            };
            let win = 0.5 + 0.5 * ((std::f64::consts::PI * u) / (LIMIT_TP_DELAY as f64 + 0.5)).cos();
            *v = sinc * win;
            sum += *v;
        }
        row.map(|v| v / sum)
    })
}

/// LimiterDsp in masterdsp.ts: Vorausschau, True-Peak, gleitendes Minimum + Mittelwert
pub struct LimiterDsp {
    len: usize,
    dl: Vec<f32>,
    dr: Vec<f32>,
    qv: Vec<f64>,
    qt: Vec<f64>,
    q_head: usize,
    q_size: usize,
    hb: Vec<f64>,
    sum: f64,
    g: f64,
    t: f64,
    rel: f64,
    gain_target: f64,
    gain: f64,
    ceil: f64,
    hl: [f64; 2 * LIMIT_TP_DELAY],
    hr: [f64; 2 * LIMIT_TP_DELAY],
    h_pos: usize,
    taps: [[f64; 2 * LIMIT_TP_DELAY]; 3],
}

impl LimiterDsp {
    pub fn new(sr: f64) -> Self {
        let len = ((LIMIT_LOOKAHEAD * sr).round() as usize).max(1);
        Self {
            len,
            dl: vec![0.0; len],
            dr: vec![0.0; len],
            qv: vec![0.0; len + 1],
            qt: vec![0.0; len + 1],
            q_head: 0,
            q_size: 0,
            hb: vec![1.0; len],
            sum: len as f64,
            g: 1.0,
            t: 0.0,
            rel: coef(LIMIT_RELEASE, sr),
            gain_target: 1.0,
            gain: 1.0,
            ceil: lin(-0.3),
            hl: [0.0; 2 * LIMIT_TP_DELAY],
            hr: [0.0; 2 * LIMIT_TP_DELAY],
            h_pos: 0,
            taps: tp_taps(),
        }
    }

    pub fn set(&mut self, p: &Limiter) {
        self.gain_target = lin(p.gain);
        self.ceil = lin(p.ceiling);
    }

    pub fn reset(&mut self) {
        self.dl.fill(0.0);
        self.dr.fill(0.0);
        self.hl = [0.0; 2 * LIMIT_TP_DELAY];
        self.hr = [0.0; 2 * LIMIT_TP_DELAY];
        self.h_pos = 0;
        self.hb.fill(1.0);
        self.sum = self.len as f64;
        self.q_size = 0;
        self.g = 1.0;
        self.gain = self.gain_target;
    }

    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], n: usize) -> f64 {
        let len = self.len;
        let cap = len + 1;
        let hw = 2 * LIMIT_TP_DELAY;
        let (rel, ceil) = (self.rel, self.ceil);
        let [t1, t2, t3] = self.taps;
        let (mut q_head, mut q_size, mut sum, mut g, mut t, mut h_pos) = (self.q_head, self.q_size, self.sum, self.g, self.t, self.h_pos);
        let mut gn = self.gain;
        let g_step = (self.gain_target - gn) / n as f64;
        let mut min_g = 1.0f64;
        for i in 0..n {
            gn += g_step;
            self.hl[h_pos] = l[i] as f64 * gn;
            self.hr[h_pos] = r[i] as f64 * gn;
            h_pos = (h_pos + 1) % hw;
            let xl = self.hl[(h_pos + LIMIT_TP_DELAY - 1) % hw];
            let xr = self.hr[(h_pos + LIMIT_TP_DELAY - 1) % hw];
            let mut peak = xl.abs().max(xr.abs());
            for h in [&self.hl, &self.hr] {
                let (mut a, mut b, mut c) = (0.0, 0.0, 0.0);
                for j in 0..hw {
                    let v = h[(h_pos + j) % hw];
                    a += v * t1[j];
                    b += v * t2[j];
                    c += v * t3[j];
                }
                peak = peak.max(a.abs()).max(b.abs()).max(c.abs());
            }
            let req = if peak > ceil { ceil / peak } else { 1.0 };
            while q_size > 0 && self.qv[(q_head + q_size - 1) % cap] >= req {
                q_size -= 1;
            }
            self.qv[(q_head + q_size) % cap] = req;
            self.qt[(q_head + q_size) % cap] = t;
            q_size += 1;
            while self.qt[q_head] <= t - len as f64 {
                q_head = (q_head + 1) % cap;
                q_size -= 1;
            }
            let h = self.qv[q_head];
            let k = (t as usize) % len;
            sum += h - self.hb[k];
            self.hb[k] = h;
            let s = sum / len as f64;
            g = if s < g { s } else { s + (g - s) * rel };
            if g < min_g {
                min_g = g;
            }
            self.dl[k] = xl as f32;
            self.dr[k] = xr as f32;
            let j = (t as usize + 1) % len;
            let yl = (self.dl[j] as f64 * g).clamp(-ceil, ceil);
            let yr = (self.dr[j] as f64 * g).clamp(-ceil, ceil);
            l[i] = yl as f32;
            r[i] = yr as f32;
            t += 1.0;
        }
        if t > (1u64 << 20) as f64 {
            let shifted = t % len as f64;
            sum = self.hb.iter().sum();
            let shift = self.t + n as f64 - shifted;
            for q in 0..q_size {
                self.qt[(q_head + q) % cap] -= shift;
            }
            t = shifted;
        }
        self.h_pos = h_pos;
        self.q_head = q_head;
        self.q_size = q_size;
        self.sum = sum;
        self.g = g;
        self.t = t;
        self.gain = self.gain_target;
        if min_g < 1.0 {
            -20.0 * min_g.log10()
        } else {
            0.0
        }
    }
}

// ---------- Insert ----------

/// Platz mit IN-Taste wie Insert in masterchain.ts
struct Insert {
    on: bool,
    /// Anteil des Effekts (dry = 1 - wet, beide gleiten gleich)
    wet: f64,
    /// Samples seit dem Ausschalten; danach rechnet die Stufe nicht mehr
    off_for: usize,
    active: bool,
}

impl Insert {
    fn new() -> Self {
        Self {
            on: false,
            wet: 0.0,
            off_for: 0,
            active: false,
        }
    }

    fn set(&mut self, on: bool) {
        if on && !self.on {
            self.off_for = 0;
        }
        self.on = on;
    }

    /// Muss die Stufe in diesem Block rechnen? reset: Zustand vergessen (frisch eingesteckt)
    fn begin(&mut self, n: usize, unplug: usize) -> (bool, bool) {
        if self.on {
            let fresh = !self.active;
            self.active = true;
            return (true, fresh);
        }
        if self.active {
            self.off_for += n;
            if self.off_for >= unplug {
                self.active = false;
                self.wet = 0.0;
            }
        }
        (self.active, false)
    }

    /// Sofort im Zielzustand (Export: kein Einblenden am Anfang)
    fn snap(&mut self) {
        self.wet = if self.on { 1.0 } else { 0.0 };
        self.active = self.on;
    }

    /// Mischt Effekt (y) und Durchgang (x) in y
    fn mix(&mut self, x: &[f32], y: &mut [f32], k: f64) {
        let target = if self.on { 1.0 } else { 0.0 };
        let mut w = self.wet;
        if w == target {
            if w == 0.0 {
                y.copy_from_slice(x);
            }
            return;
        }
        for (yi, xi) in y.iter_mut().zip(x) {
            w = target + (w - target) * k;
            *yi = (*yi as f64 * w + *xi as f64 * (1.0 - w)) as f32;
        }
        if (w - target).abs() < 1e-6 {
            w = target;
        }
        self.wet = w;
    }
}

// ---------- Master ----------

/// Pegelreduktion von Bus-Kompressor und Limiter für die Anzeige (dB, größter Wert seit dem Auslesen)
#[derive(Default)]
pub struct MasterGr {
    comp: AtomicU32,
    limit: AtomicU32,
}

impl MasterGr {
    pub fn take(&self) -> [f32; 2] {
        [self.comp.swap(0, Ordering::Relaxed), self.limit.swap(0, Ordering::Relaxed)].map(f32::from_bits)
    }

    fn report(a: &AtomicU32, gr: f64) {
        a.fetch_max((gr.max(0.0) as f32).to_bits(), Ordering::Relaxed);
    }
}

pub struct Master {
    sr: f64,
    settings: MasterSettings,
    eq: MasterEqDsp,
    comp: BusCompDsp,
    comp_in: Insert,
    pub rack: Box<Rack>,
    stereo: StereoDsp,
    width_in: Insert,
    fader: f64,
    limiter: LimiterDsp,
    limit_in: Insert,
    mono_in: Insert,
    /// VERGLEICH: Anteil des unbearbeiteten Signals (gleitet) und dessen Pegel
    cmp: f64,
    loud_in: LoudnessDsp,
    loud_out: LoudnessDsp,
    dry: Box<[[f32; MAX_BLOCK]; 2]>,
    /// Eingang der Master-Sektion (für VERGLEICH)
    raw: Box<[[f32; MAX_BLOCK]; 2]>,
}

impl Master {
    pub fn new(sr: f64, rack: Box<Rack>) -> Self {
        let s = MasterSettings::default();
        let mut m = Self {
            sr,
            settings: s,
            eq: MasterEqDsp::new(sr),
            comp: BusCompDsp::new(sr),
            comp_in: Insert::new(),
            rack,
            stereo: StereoDsp::new(sr),
            width_in: Insert::new(),
            fader: 1.0,
            limiter: LimiterDsp::new(sr),
            limit_in: Insert::new(),
            mono_in: Insert::new(),
            cmp: 0.0,
            loud_in: LoudnessDsp::new(sr),
            loud_out: LoudnessDsp::new(sr),
            dry: Box::new([[0.0; MAX_BLOCK]; 2]),
            raw: Box::new([[0.0; MAX_BLOCK]; 2]),
        };
        m.set(&s);
        m.eq.reset();
        m
    }

    pub fn set(&mut self, s: &MasterSettings) {
        self.settings = *s;
        self.eq.set(&s.input, &s.eq);
        self.comp.set(&s.comp);
        self.stereo.set(s.width.amount, s.width.bass_mono);
        self.limiter.set(&s.limiter);
        self.comp_in.set(s.comp.on);
        self.width_in.set(s.width.on);
        self.limit_in.set(s.limiter.on);
        self.mono_in.set(s.mono);
    }

    /// Einstellungen ohne Überblenden übernehmen (Offline-Rendern beginnt im Zielzustand)
    pub fn snap(&mut self) {
        for i in [&mut self.comp_in, &mut self.width_in, &mut self.limit_in, &mut self.mono_in] {
            i.snap();
        }
        self.cmp = if self.settings.compare.is_some() { 1.0 } else { 0.0 };
    }

    /// Fertige Lautheits-Messblöcke: which 0 = hinter dem Limiter, 1 = Eingang
    pub fn take_loudness(&mut self, mut f: impl FnMut(u8, [f64; LOUD_FIELDS])) {
        self.loud_out.take(|b| f(0, b));
        self.loud_in.take(|b| f(1, b));
    }

    /// Laufzeit der Master-Sektion (masterLatency in pdc.ts): Rack und Limiter, wenn er an ist
    pub fn latency(&self) -> usize {
        self.rack.latency + if self.settings.limiter.on { limiter_latency(self.sr) } else { 0 }
    }

    /// Summe → hinter dem Limiter, an Ort und Stelle (fader: Master-Fader linear). Danach messen
    /// die Meter, dann kommt monitor() (MONO).
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], fader: f32, gr: &MasterGr) {
        let n = l.len();
        let sr = self.sr;
        let k_ins = (-1.0 / (INSERT_TAU * sr)).exp();
        let unplug = (UNPLUG_S * sr) as usize;
        // Eingang messen und für VERGLEICH merken
        self.loud_in.process(l, r, n);
        let cmp_target = if self.settings.compare.is_some() { 1.0 } else { 0.0 };
        let comparing = self.cmp != 0.0 || cmp_target != 0.0;
        if comparing {
            self.raw[0][..n].copy_from_slice(l);
            self.raw[1][..n].copy_from_slice(r);
        }
        // INPUT + EQ (rechnet immer)
        let mut o = 0;
        while o < n {
            let m = (n - o).min(QUANTUM);
            self.eq.process(&mut l[o..o + m], &mut r[o..o + m], m);
            o += m;
        }
        // BUS COMP
        let (run, fresh) = self.comp_in.begin(n, unplug);
        if run {
            if fresh {
                self.comp.reset();
            }
            self.save_dry(l, r);
            let mut g = 0f64;
            let mut o = 0;
            while o < n {
                let m = (n - o).min(QUANTUM);
                g = g.max(self.comp.process(&mut l[o..o + m], &mut r[o..o + m], m));
                o += m;
            }
            MasterGr::report(&gr.comp, g);
            let [dl, dr] = &*self.dry;
            let w = self.comp_in.wet;
            self.comp_in.mix(&dl[..n], l, k_ins);
            self.comp_in.wet = w;
            self.comp_in.mix(&dr[..n], r, k_ins);
        }
        // FX-Rack
        if !self.rack.is_empty() {
            self.rack.process(l, r, true, n);
        } else {
            self.rack.settle();
        }
        // STEREO: Breite + BASS MONO
        let (run, fresh) = self.width_in.begin(n, unplug);
        if run {
            if fresh {
                self.stereo.reset();
            }
            self.save_dry(l, r);
            let mut o = 0;
            while o < n {
                let m = (n - o).min(QUANTUM);
                self.stereo.process(&mut l[o..o + m], &mut r[o..o + m], m);
                o += m;
            }
            let [dl, dr] = &*self.dry;
            let w = self.width_in.wet;
            self.width_in.mix(&dl[..n], l, k_ins);
            self.width_in.wet = w;
            self.width_in.mix(&dr[..n], r, k_ins);
        }
        // Fader
        let kf = (-1.0 / (FADER_TAU * sr)).exp();
        let target = fader as f64;
        if self.fader == target {
            if target != 1.0 {
                for i in 0..n {
                    l[i] = (l[i] as f64 * target) as f32;
                    r[i] = (r[i] as f64 * target) as f32;
                }
            }
        } else {
            let mut g = self.fader;
            for i in 0..n {
                g = target + (g - target) * kf;
                l[i] = (l[i] as f64 * g) as f32;
                r[i] = (r[i] as f64 * g) as f32;
            }
            self.fader = if (g - target).abs() < 1e-7 { target } else { g };
        }
        // LIMIT
        let (run, fresh) = self.limit_in.begin(n, unplug);
        if run {
            if fresh {
                self.limiter.reset();
            }
            self.save_dry(l, r);
            let mut g = 0f64;
            let mut o = 0;
            while o < n {
                let m = (n - o).min(QUANTUM);
                g = g.max(self.limiter.process(&mut l[o..o + m], &mut r[o..o + m], m));
                o += m;
            }
            MasterGr::report(&gr.limit, g);
            let [dl, dr] = &*self.dry;
            let w = self.limit_in.wet;
            self.limit_in.mix(&dl[..n], l, k_ins);
            self.limit_in.wet = w;
            self.limit_in.mix(&dr[..n], r, k_ins);
        }
        // VERGLEICH: zum unbearbeiteten Eingang überblenden (Pegel angepasst)
        if comparing {
            let g = lin(self.settings.compare.unwrap_or(0.0));
            let [rl, rr] = &*self.raw;
            let mut c = self.cmp;
            for i in 0..n {
                c = cmp_target + (c - cmp_target) * k_ins;
                l[i] = (l[i] as f64 * (1.0 - c) + rl[i] as f64 * g * c) as f32;
                r[i] = (r[i] as f64 * (1.0 - c) + rr[i] as f64 * g * c) as f32;
            }
            self.cmp = if (c - cmp_target).abs() < 1e-6 { cmp_target } else { c };
        }
        self.loud_out.process(l, r, n);
    }

    /// MONO-Abhörschalter (hinter den Metern, nicht im Export)
    pub fn monitor(&mut self, l: &mut [f32], r: &mut [f32]) {
        let n = l.len();
        let k_ins = (-1.0 / (INSERT_TAU * self.sr)).exp();
        let (run, _) = self.mono_in.begin(n, (UNPLUG_S * self.sr) as usize);
        if !run {
            return;
        }
        self.save_dry(l, r);
        for i in 0..n {
            let m = 0.5 * (l[i] + r[i]);
            l[i] = m;
            r[i] = m;
        }
        let [dl, dr] = &*self.dry;
        let w = self.mono_in.wet;
        self.mono_in.mix(&dl[..n], l, k_ins);
        self.mono_in.wet = w;
        self.mono_in.mix(&dr[..n], r, k_ins);
    }

    fn save_dry(&mut self, l: &[f32], r: &[f32]) {
        let n = l.len();
        self.dry[0][..n].copy_from_slice(l);
        self.dry[1][..n].copy_from_slice(r);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use std::collections::HashMap;

    #[derive(serde::Deserialize)]
    struct Change {
        block: usize,
        params: HashMap<String, f64>,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        #[serde(rename = "type")]
        kind: String,
        settings: Vec<Change>,
        out_l: String,
        out_r: String,
        gr: Vec<f64>,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        sample_rate: f64,
        block: usize,
        in_l: String,
        in_r: String,
        cases: Vec<Case>,
    }

    fn floats(b: &str) -> Vec<f32> {
        let bytes = base64::engine::general_purpose::STANDARD.decode(b).unwrap();
        bytes.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()
    }

    /// Bitgleich mit masterdsp.ts (Referenz aus scripts/master-fixture.ts)
    #[test]
    fn matches_web_version() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/master.json");
        let fx: Fixture = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        for c in &fx.cases {
            let comp = |p: &HashMap<String, f64>| BusComp {
                on: true,
                threshold: p["threshold"],
                ratio: p["ratio"],
                attack: p["attack"],
                release: p["release"],
                makeup: p["makeup"],
                mix: 100.0,
                sc_hpf: false,
            };
            let lim = |p: &HashMap<String, f64>| Limiter {
                on: true,
                gain: p["gain"],
                ceiling: p["ceiling"],
            };
            let mut bc = BusCompDsp::new(fx.sample_rate);
            let mut li = LimiterDsp::new(fx.sample_rate);
            let set = |bc: &mut BusCompDsp, li: &mut LimiterDsp, p: &HashMap<String, f64>| {
                if c.kind == "comp" {
                    bc.set(&comp(p));
                } else {
                    li.set(&lim(p));
                }
            };
            set(&mut bc, &mut li, &c.settings[0].params);
            bc.reset();
            li.reset();
            let mut l = floats(&fx.in_l);
            let mut r = floats(&fx.in_r);
            let b = fx.block;
            for (k, want_gr) in c.gr.iter().enumerate() {
                if let Some(ch) = c.settings.iter().find(|s| s.block == k && k > 0) {
                    set(&mut bc, &mut li, &ch.params);
                }
                let (bl, br) = (&mut l[k * b..(k + 1) * b], &mut r[k * b..(k + 1) * b]);
                let gr = if c.kind == "comp" { bc.process(bl, br, b) } else { li.process(bl, br, b) };
                assert!((gr - want_gr).abs() < 1e-9, "{} Block {k}: GR {gr} statt {want_gr}", c.kind);
            }
            let (wl, wr) = (floats(&c.out_l), floats(&c.out_r));
            let dev = l.iter().zip(&wl).chain(r.iter().zip(&wr)).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
            println!("{}: Abweichung {dev:e}", c.kind);
            assert_eq!(dev, 0.0, "{} nicht bitgleich", c.kind);
        }
    }

    fn rack() -> Box<Rack> {
        Box::new(Rack::new(&[], 48_000.0, &mut HashMap::new()))
    }

    /// WIDTH 0 = mono, MONO-Schalter, Limiter hält die Decke, Laufzeit nur mit Limiter
    #[test]
    fn chain_width_mono_limiter() {
        let sr = 48_000.0;
        let mut m = Master::new(sr, rack());
        let gr = MasterGr::default();
        let mut s = MasterSettings {
            width: Width {
                on: true,
                amount: 0.0,
                bass_mono: 0.0,
            },
            ..Default::default()
        };
        m.set(&s);
        assert_eq!(m.latency(), 0);
        for _ in 0..60 {
            let (mut l, mut r) = (vec![0.5f32; 256], vec![-0.1f32; 256]);
            m.process(&mut l, &mut r, 1.0, &gr);
        }
        let (mut l, mut r) = (vec![0.5f32; 256], vec![-0.1f32; 256]);
        m.process(&mut l, &mut r, 1.0, &gr);
        assert!((l[255] - 0.2).abs() < 1e-5 && (r[255] - 0.2).abs() < 1e-5, "{} {}", l[255], r[255]);
        // Limiter: Decke -1 dBFS, 6 dB hineinfahren
        s.width.on = false;
        s.limiter = Limiter {
            on: true,
            gain: 6.0,
            ceiling: -1.0,
        };
        m.set(&s);
        assert_eq!(m.latency(), limiter_latency(sr));
        let ceil = lin(-1.0) as f32;
        let mut peak = 0f32;
        for b in 0..100 {
            let mut l: Vec<f32> = (0..256).map(|i| (((b * 256 + i) as f32) * 0.03).sin() * 0.9).collect();
            let mut r = l.clone();
            m.process(&mut l, &mut r, 1.0, &gr);
            if b > 10 {
                peak = l.iter().fold(peak, |a, v| a.max(v.abs()));
            }
        }
        assert!(peak <= ceil + 1e-6 && peak > ceil - 0.05, "Spitze {peak}, Decke {ceil}");
        assert!(gr.take()[1] > 3.0);
        // MONO nur in monitor()
        s.mono = true;
        m.set(&s);
        for _ in 0..60 {
            let (mut l, mut r) = (vec![0.4f32; 256], vec![0.0f32; 256]);
            m.monitor(&mut l, &mut r);
        }
        let (mut l, mut r) = (vec![0.4f32; 256], vec![0.0f32; 256]);
        m.monitor(&mut l, &mut r);
        assert!((l[0] - 0.2).abs() < 1e-6 && (r[0] - 0.2).abs() < 1e-6);
    }

    /// VERGLEICH umgeht alles (hier: Limiter mit 6 dB Gain), Lautheit kommt je 100 ms
    #[test]
    fn compare_and_loudness() {
        let sr = 48_000.0;
        let mut m = Master::new(sr, rack());
        let gr = MasterGr::default();
        let mut s = MasterSettings {
            limiter: Limiter {
                on: true,
                gain: 6.0,
                ceiling: -0.3,
            },
            compare: Some(0.0),
            ..Default::default()
        };
        m.set(&s);
        let mut blocks = [0usize; 2];
        let mut last = (vec![], vec![]);
        for b in 0..100 {
            let mut l: Vec<f32> = (0..480).map(|i| (((b * 480 + i) as f32) * 0.05).sin() * 0.1).collect();
            let mut r = l.clone();
            let x = l.clone();
            m.process(&mut l, &mut r, 1.0, &gr);
            m.take_loudness(|w, _| blocks[w as usize] += 1);
            last = (x, l);
        }
        assert_eq!(blocks, [10, 10]);
        let dev = last.0.iter().zip(&last.1).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
        assert!(dev < 1e-6, "Vergleich nicht unbearbeitet: {dev}");
        s.compare = None;
        m.set(&s);
        for _ in 0..20 {
            let mut l = vec![0.1f32; 480];
            let mut r = l.clone();
            m.process(&mut l, &mut r, 1.0, &gr);
            last.1 = l;
        }
        assert!((last.1[400] - 0.2).abs() < 0.01, "{}", last.1[400]);
    }
}
