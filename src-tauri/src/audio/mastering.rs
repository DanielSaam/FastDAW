//! DSP der Mastering-Konsole, 1:1 aus src/audio/masteringdsp.ts übertragen (Referenz:
//! scripts/mastering-fixture.ts → tests/fixtures/mastering.json, bitgleich):
//!
//!   MasterEqDsp   INPUT (Trim, Phasendreher) + M/S-EQ (Hochpass, LOW, LO MID, HI MID, HIGH)
//!   StereoDsp     Breite (Mitte/Seite) + BASS MONO
//!   LoudnessDsp   Messung nach ITU-R BS.1770: K-bewertete Energie je 100 ms, True Peak, Korrelation
//!
//! In doppelter Genauigkeit rechnen, als f32 ablegen, Blöcke zu höchstens 128 Samples (QUANTUM).
//! process() allokiert nicht.

use serde::Deserialize;

use super::master::{tp_taps, LIMIT_TP_DELAY};
use super::strip::{biquad_coefs, FilterSetting, FilterType};

const SMOOTH_S: f64 = 0.015;
/// 20·log10(1/√2): Butterworth-Güte in dB (BiquadFilterNode-Hochpass)
pub const BUTTERWORTH_Q_DB: f64 = -3.010299956639812;
const WIDTH_TAU: f64 = 0.02;
/// Güte der Glocken (MASTER_EQ_Q in master.ts)
const MASTER_EQ_Q: f64 = 0.7;
/// Größter Block, den process() bekommt (Worklet-Quantum)
pub const QUANTUM: usize = 128;
/// Länge eines Messblocks (s)
pub const LOUD_BLOCK_S: f64 = 0.1;
pub const LOUD_FIELDS: usize = 6;

fn lin(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

fn near(v: f64, target: f64, eps: f64) -> f64 {
    if (v - target).abs() <= eps {
        target
    } else {
        v
    }
}

/// Direktform I über einen Block (biquad in masteringdsp.ts)
fn biquad(x: &mut [f32], n: usize, c: &[f64; 5], st: &mut [f64], o: usize) {
    let [b0, b1, b2, a1, a2] = *c;
    let (mut x1, mut x2, mut y1, mut y2) = (st[o], st[o + 1], st[o + 2], st[o + 3]);
    for v in x.iter_mut().take(n) {
        let xi = *v as f64;
        let mut y = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        if y < 1e-25 && y > -1e-25 {
            y = 0.0;
        }
        x2 = x1;
        x1 = xi;
        y2 = y1;
        y1 = y;
        *v = y as f32;
    }
    st[o] = x1;
    st[o + 1] = x2;
    st[o + 2] = y1;
    st[o + 3] = y2;
}

/// Ein Sample durch einen Biquad (biquad1 in masteringdsp.ts)
fn biquad1(v: f64, c: &[f64; 5], st: &mut [f64], o: usize) -> f64 {
    let mut y = c[0] * v + c[1] * st[o] + c[2] * st[o + 1] - c[3] * st[o + 2] - c[4] * st[o + 3];
    if y < 1e-25 && y > -1e-25 {
        y = 0.0;
    }
    st[o + 1] = st[o];
    st[o] = v;
    st[o + 3] = st[o + 2];
    st[o + 2] = y;
    y
}

// ---------- Einstellungen (wie master.ts) ----------

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct MasterInput {
    pub trim: f64,
    pub phase_l: bool,
    pub phase_r: bool,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Default)]
pub enum EqChannel {
    #[default]
    #[serde(rename = "ms")]
    Ms,
    #[serde(rename = "m")]
    M,
    #[serde(rename = "s")]
    S,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Default)]
pub struct MasterEqBand {
    pub gain: f64,
    pub freq: f64,
    pub ch: EqChannel,
}

pub const EQ_BANDS: usize = 4;
/// Filtertyp und Grundfrequenz der Bänder (MASTER_EQ_BANDS in master.ts)
const BAND_SPECS: [(FilterType, f64); EQ_BANDS] = [
    (FilterType::Lowshelf, 60.0),
    (FilterType::Peaking, 300.0),
    (FilterType::Peaking, 3000.0),
    (FilterType::Highshelf, 12000.0),
];

#[derive(Deserialize, Debug, Clone, Copy, PartialEq)]
pub struct MasterEq {
    pub on: bool,
    pub hpf: f64,
    pub bands: [MasterEqBand; EQ_BANDS],
}

impl Default for MasterEq {
    fn default() -> Self {
        Self {
            on: false,
            hpf: 0.0,
            bands: BAND_SPECS.map(|(_, f)| MasterEqBand {
                gain: 0.0,
                freq: f,
                ch: EqChannel::Ms,
            }),
        }
    }
}

// ---------- INPUT + M/S-EQ ----------

struct EqSlot {
    target: FilterSetting,
    cur: FilterSetting,
    live: bool,
    m: bool,
    s: bool,
    coefs: [f64; 5],
    state: [f64; 8],
}

impl EqSlot {
    fn new(kind: FilterType, freq: f64) -> Self {
        let q = if kind == FilterType::Highpass { BUTTERWORTH_Q_DB } else { MASTER_EQ_Q };
        let f = FilterSetting {
            kind,
            frequency: freq,
            q,
            gain: 0.0,
            active: true,
        };
        Self {
            target: f,
            cur: f,
            live: false,
            m: true,
            s: true,
            coefs: [0.0; 5],
            state: [0.0; 8],
        }
    }
}

pub struct MasterEqDsp {
    sr: f64,
    gl: f64,
    gr: f64,
    gl_t: f64,
    gr_t: f64,
    mix: f64,
    mix_t: f64,
    hpf: EqSlot,
    bands: [EqSlot; EQ_BANDS],
    wl: [f32; QUANTUM],
    wr: [f32; QUANTUM],
    first: bool,
}

impl MasterEqDsp {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            gl: 1.0,
            gr: 1.0,
            gl_t: 1.0,
            gr_t: 1.0,
            mix: 0.0,
            mix_t: 0.0,
            hpf: EqSlot::new(FilterType::Highpass, 20.0),
            bands: BAND_SPECS.map(|(k, f)| EqSlot::new(k, f)),
            wl: [0.0; QUANTUM],
            wr: [0.0; QUANTUM],
            first: true,
        }
    }

    pub fn set(&mut self, input: &MasterInput, eq: &MasterEq) {
        let t = lin(input.trim);
        self.gl_t = t * if input.phase_l { -1.0 } else { 1.0 };
        self.gr_t = t * if input.phase_r { -1.0 } else { 1.0 };
        self.mix_t = if eq.on { 1.0 } else { 0.0 };
        let h = &mut self.hpf;
        if eq.hpf > 0.0 {
            if !h.live {
                h.state = [0.0; 8];
            }
            h.live = true;
            h.target.frequency = eq.hpf;
            h.cur.frequency = eq.hpf;
            h.coefs = biquad_coefs(&h.cur, self.sr);
        } else {
            h.live = false;
        }
        for (s, b) in self.bands.iter_mut().zip(&eq.bands) {
            let m = b.ch != EqChannel::S;
            let sd = b.ch != EqChannel::M;
            if m && !s.m {
                s.state[..4].fill(0.0);
            }
            if sd && !s.s {
                s.state[4..].fill(0.0);
            }
            s.m = m;
            s.s = sd;
            s.target.frequency = b.freq;
            s.target.gain = b.gain;
            if !s.live && b.gain != 0.0 {
                s.state = [0.0; 8];
                s.cur.frequency = b.freq;
                s.cur.gain = b.gain;
                s.live = true;
                s.coefs = biquad_coefs(&s.cur, self.sr);
            }
        }
        if self.first {
            self.first = false;
            self.gl = self.gl_t;
            self.gr = self.gr_t;
            self.mix = self.mix_t;
        }
    }

    pub fn reset(&mut self) {
        self.gl = self.gl_t;
        self.gr = self.gr_t;
        self.mix = self.mix_t;
        self.hpf.state = [0.0; 8];
        for s in &mut self.bands {
            s.state = [0.0; 8];
            s.cur.frequency = s.target.frequency;
            s.cur.gain = s.target.gain;
            s.live = s.cur.gain != 0.0;
            if s.live {
                s.coefs = biquad_coefs(&s.cur, self.sr);
            }
        }
    }

    /// Ein Block (n ≤ QUANTUM) an Ort und Stelle
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], n: usize) {
        let (gl0, gr0) = (self.gl, self.gr);
        if gl0 != self.gl_t || gr0 != self.gr_t || gl0 != 1.0 || gr0 != 1.0 {
            let sl = (self.gl_t - gl0) / n as f64;
            let sr = (self.gr_t - gr0) / n as f64;
            let (mut a, mut b) = (gl0, gr0);
            for i in 0..n {
                a += sl;
                b += sr;
                l[i] = (l[i] as f64 * a) as f32;
                r[i] = (r[i] as f64 * b) as f32;
            }
            self.gl = self.gl_t;
            self.gr = self.gr_t;
        }
        let (m0, m1) = (self.mix, self.mix_t);
        if m0 == 0.0 && m1 == 0.0 {
            return;
        }
        let k = (-(n as f64) / (SMOOTH_S * self.sr)).exp();
        self.glide(k);
        let (wl, wr) = (&mut self.wl, &mut self.wr);
        wl[..n].copy_from_slice(&l[..n]);
        wr[..n].copy_from_slice(&r[..n]);
        let h = &mut self.hpf;
        if h.live {
            biquad(wl, n, &h.coefs, &mut h.state, 0);
            biquad(wr, n, &h.coefs, &mut h.state, 4);
        }
        if self.bands.iter().any(|s| s.live) {
            for i in 0..n {
                let (a, b) = (wl[i] as f64, wr[i] as f64);
                wl[i] = ((a + b) * 0.5) as f32;
                wr[i] = ((a - b) * 0.5) as f32;
            }
            for s in &mut self.bands {
                if !s.live {
                    continue;
                }
                if s.m {
                    biquad(wl, n, &s.coefs, &mut s.state, 0);
                }
                if s.s {
                    biquad(wr, n, &s.coefs, &mut s.state, 4);
                }
            }
            for i in 0..n {
                let (a, b) = (wl[i] as f64, wr[i] as f64);
                wl[i] = (a + b) as f32;
                wr[i] = (a - b) as f32;
            }
        }
        if m0 == 1.0 && m1 == 1.0 {
            l[..n].copy_from_slice(&wl[..n]);
            r[..n].copy_from_slice(&wr[..n]);
        } else {
            let step = (m1 - m0) / n as f64;
            let mut w = m0;
            for i in 0..n {
                w += step;
                let (x, y) = (l[i] as f64, r[i] as f64);
                l[i] = (x + (wl[i] as f64 - x) * w) as f32;
                r[i] = (y + (wr[i] as f64 - y) * w) as f32;
            }
        }
        self.mix = m1;
    }

    fn glide(&mut self, k: f64) {
        for s in &mut self.bands {
            if !s.live {
                continue;
            }
            let (c, t) = (&mut s.cur, &s.target);
            if c.frequency == t.frequency && c.gain == t.gain {
                if t.gain == 0.0 {
                    s.live = false;
                }
                continue;
            }
            c.frequency = near(t.frequency + (c.frequency - t.frequency) * k, t.frequency, t.frequency * 1e-4);
            c.gain = near(t.gain + (c.gain - t.gain) * k, t.gain, 1e-3);
            s.coefs = biquad_coefs(c, self.sr);
        }
    }
}

// ---------- STEREO: Breite + BASS MONO ----------

pub struct StereoDsp {
    sr: f64,
    w: f64,
    w_t: f64,
    k: f64,
    bass: f64,
    coefs: [f64; 5],
    state: [f64; 8],
    first: bool,
}

impl StereoDsp {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            w: 1.0,
            w_t: 1.0,
            k: (-1.0 / (WIDTH_TAU * sr)).exp(),
            bass: 0.0,
            coefs: [0.0; 5],
            state: [0.0; 8],
            first: true,
        }
    }

    pub fn set(&mut self, amount: f64, bass_mono: f64) {
        self.w_t = amount / 100.0;
        if bass_mono != self.bass {
            if self.bass == 0.0 {
                self.state = [0.0; 8];
            }
            self.bass = bass_mono;
            if self.bass > 0.0 {
                let f = FilterSetting {
                    kind: FilterType::Highpass,
                    frequency: self.bass,
                    q: BUTTERWORTH_Q_DB,
                    gain: 0.0,
                    active: true,
                };
                self.coefs = biquad_coefs(&f, self.sr);
            }
        }
        if self.first {
            self.first = false;
            self.w = self.w_t;
        }
    }

    pub fn reset(&mut self) {
        self.w = self.w_t;
        self.state = [0.0; 8];
    }

    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], n: usize) {
        let (k, w_t) = (self.k, self.w_t);
        let bass = self.bass > 0.0;
        let mut w = self.w;
        for i in 0..n {
            let (x, y) = (l[i] as f64, r[i] as f64);
            let m = (x + y) * 0.5;
            let mut s = (x - y) * 0.5;
            if bass {
                let a = biquad1(s, &self.coefs, &mut self.state, 0);
                s = biquad1(a, &self.coefs, &mut self.state, 4);
            }
            w = w_t + (w - w_t) * k;
            s *= w;
            l[i] = (m + s) as f32;
            r[i] = (m - s) as f32;
        }
        self.w = if (w - w_t).abs() < 1e-9 { w_t } else { w };
    }
}

// ---------- Lautheit ----------

/// K-Bewertung (kWeighting in masteringdsp.ts): Vorfilter, RLB-Hochpass
pub fn k_weighting(sr: f64) -> ([f64; 5], [f64; 5]) {
    use std::f64::consts::PI;
    let mut f0 = 1681.974450955533;
    let g = 3.999843853973347;
    let mut q = 0.7071752369554196;
    let mut k = (PI * f0 / sr).tan();
    let vh = 10f64.powf(g / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let mut a0 = 1.0 + k / q + k * k;
    let pre = [
        (vh + (vb * k) / q + k * k) / a0,
        (2.0 * (k * k - vh)) / a0,
        (vh - (vb * k) / q + k * k) / a0,
        (2.0 * (k * k - 1.0)) / a0,
        (1.0 - k / q + k * k) / a0,
    ];
    f0 = 38.13547087602444;
    q = 0.5003270373238773;
    k = (PI * f0 / sr).tan();
    a0 = 1.0 + k / q + k * k;
    let rlb = [1.0, -2.0, 1.0, (2.0 * (k * k - 1.0)) / a0, (1.0 - k / q + k * k) / a0];
    (pre, rlb)
}

/// Fertige Messblöcke, die noch nicht abgeholt sind (höchstens so viele je process())
const LOUD_PENDING: usize = 4;

pub struct LoudnessDsp {
    pre: [f64; 5],
    rlb: [f64; 5],
    st: [f64; 16],
    len: usize,
    count: usize,
    acc: [f64; LOUD_FIELDS],
    out: [[f64; LOUD_FIELDS]; LOUD_PENDING],
    out_n: usize,
    hl: [f64; 2 * LIMIT_TP_DELAY],
    hr: [f64; 2 * LIMIT_TP_DELAY],
    h_pos: usize,
    taps: [[f64; 2 * LIMIT_TP_DELAY]; 3],
}

impl LoudnessDsp {
    pub fn new(sr: f64) -> Self {
        let (pre, rlb) = k_weighting(sr);
        Self {
            pre,
            rlb,
            st: [0.0; 16],
            len: (sr * LOUD_BLOCK_S).round() as usize,
            count: 0,
            acc: [0.0; LOUD_FIELDS],
            out: [[0.0; LOUD_FIELDS]; LOUD_PENDING],
            out_n: 0,
            hl: [0.0; 2 * LIMIT_TP_DELAY],
            hr: [0.0; 2 * LIMIT_TP_DELAY],
            h_pos: 0,
            taps: tp_taps(),
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn reset(&mut self) {
        self.st = [0.0; 16];
        self.acc = [0.0; LOUD_FIELDS];
        self.count = 0;
        self.hl = [0.0; 2 * LIMIT_TP_DELAY];
        self.hr = [0.0; 2 * LIMIT_TP_DELAY];
        self.h_pos = 0;
    }

    /// Fertige Blöcke abholen
    pub fn take(&mut self, mut f: impl FnMut([f64; LOUD_FIELDS])) {
        for b in &self.out[..self.out_n] {
            f(*b);
        }
        self.out_n = 0;
    }

    pub fn process(&mut self, l: &[f32], r: &[f32], n: usize) {
        let hw = 2 * LIMIT_TP_DELAY;
        let [t1, t2, t3] = self.taps;
        let (pre, rlb) = (self.pre, self.rlb);
        let mut h_pos = self.h_pos;
        for i in 0..n {
            let (x, y) = (l[i] as f64, r[i] as f64);
            let a = biquad1(x, &pre, &mut self.st, 0);
            let kl = biquad1(a, &rlb, &mut self.st, 4);
            let b = biquad1(y, &pre, &mut self.st, 8);
            let kr = biquad1(b, &rlb, &mut self.st, 12);
            let acc = &mut self.acc;
            acc[0] += kl * kl;
            acc[1] += kr * kr;
            acc[3] += x * y;
            acc[4] += x * x;
            acc[5] += y * y;
            self.hl[h_pos] = x;
            self.hr[h_pos] = y;
            h_pos = (h_pos + 1) % hw;
            let mut peak = x.abs().max(y.abs());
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
            if peak > acc[2] {
                acc[2] = peak;
            }
            self.count += 1;
            if self.count == self.len {
                let len = self.len as f64;
                let blk = [acc[0] / len, acc[1] / len, acc[2], acc[3], acc[4], acc[5]];
                if self.out_n < LOUD_PENDING {
                    self.out[self.out_n] = blk;
                    self.out_n += 1;
                }
                self.acc = [0.0; LOUD_FIELDS];
                self.count = 0;
            }
        }
        self.h_pos = h_pos;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::master::{BusComp, BusCompDsp};
    use base64::Engine;

    #[derive(serde::Deserialize)]
    struct Change {
        block: usize,
        params: serde_json::Value,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        #[serde(rename = "type")]
        kind: String,
        settings: Vec<Change>,
        out_l: String,
        out_r: String,
        blocks: Vec<f64>,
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

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct EqParams {
        input: MasterInput,
        eq: MasterEq,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct StereoParams {
        amount: f64,
        bass_mono: f64,
    }

    enum Dsp {
        Eq(Box<MasterEqDsp>),
        Stereo(StereoDsp),
        Comp(BusCompDsp),
        Loud(Box<LoudnessDsp>),
    }

    impl Dsp {
        fn set(&mut self, p: &serde_json::Value) {
            match self {
                Dsp::Eq(d) => {
                    let p: EqParams = serde_json::from_value(p.clone()).unwrap();
                    d.set(&p.input, &p.eq);
                }
                Dsp::Stereo(d) => {
                    let p: StereoParams = serde_json::from_value(p.clone()).unwrap();
                    d.set(p.amount, p.bass_mono);
                }
                Dsp::Comp(d) => d.set(&serde_json::from_value::<BusComp>(p.clone()).unwrap()),
                Dsp::Loud(_) => {}
            }
        }
        fn reset(&mut self) {
            match self {
                Dsp::Eq(d) => d.reset(),
                Dsp::Stereo(d) => d.reset(),
                Dsp::Comp(d) => d.reset(),
                Dsp::Loud(d) => d.reset(),
            }
        }
        fn process(&mut self, l: &mut [f32], r: &mut [f32], n: usize) {
            match self {
                Dsp::Eq(d) => d.process(l, r, n),
                Dsp::Stereo(d) => d.process(l, r, n),
                Dsp::Comp(d) => {
                    d.process(l, r, n);
                }
                Dsp::Loud(d) => d.process(l, r, n),
            }
        }
    }

    /// Bitgleich mit masteringdsp.ts / masterdsp.ts (Referenz aus scripts/mastering-fixture.ts)
    #[test]
    fn matches_web_version() {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/mastering.json");
        let fx: Fixture = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let sr = fx.sample_rate;
        for c in &fx.cases {
            let mut d = match c.kind.as_str() {
                "eq" => Dsp::Eq(Box::new(MasterEqDsp::new(sr))),
                "stereo" => Dsp::Stereo(StereoDsp::new(sr)),
                "comp" => Dsp::Comp(BusCompDsp::new(sr)),
                _ => Dsp::Loud(Box::new(LoudnessDsp::new(sr))),
            };
            d.set(&c.settings[0].params);
            d.reset();
            let mut l = floats(&fx.in_l);
            let mut r = floats(&fx.in_r);
            let b = fx.block;
            let mut blocks = vec![];
            for k in 0..l.len() / b {
                if let Some(ch) = c.settings.iter().find(|s| s.block == k && k > 0) {
                    d.set(&ch.params);
                }
                d.process(&mut l[k * b..(k + 1) * b], &mut r[k * b..(k + 1) * b], b);
                if let Dsp::Loud(x) = &mut d {
                    x.take(|v| blocks.extend_from_slice(&v));
                }
            }
            let (wl, wr) = (floats(&c.out_l), floats(&c.out_r));
            let dev = l.iter().zip(&wl).chain(r.iter().zip(&wr)).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
            println!("{}: Abweichung {dev:e}", c.kind);
            assert_eq!(dev, 0.0, "{} nicht bitgleich", c.kind);
            assert_eq!(blocks.len(), c.blocks.len(), "{}: Anzahl Messblöcke", c.kind);
            // Messwerte (Summen über 4800 Samples) dürfen in der letzten Stelle abweichen
            for (i, (a, w)) in blocks.iter().zip(&c.blocks).enumerate() {
                assert!((a - w).abs() <= w.abs() * 1e-12, "{} Messwert {i}: {a} statt {w}", c.kind);
            }
        }
    }
}
