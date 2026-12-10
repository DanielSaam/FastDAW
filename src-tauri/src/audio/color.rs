//! Klangfärbende Rack-Module wie im Browser: TUBE DRIVE, TAPE 24 und PROGRAM EQ
//! (src/fx/tube.ts, tape.ts, progeq.ts). Dort sind es Web-Audio-Knoten (BiquadFilterNode,
//! WaveShaperNode mit 4x Oversampling, GainNode mit setTargetAtTime); hier dieselben Formeln:
//! Biquads nach der Web-Audio-Spezifikation, dieselben Kennlinien mit 4097 Stützstellen und
//! linearer Interpolation, Regler gleiten mit 20 ms Zeitkonstante. Das Oversampling ist ein eigenes
//! (Chrome hat ein anderes Filter), mit derselben Laufzeit von 192 Samples, damit der
//! Laufzeitausgleich gleich bleibt.
//!
//! Echtzeit: Speicher wird beim Anlegen reserviert, process() allokiert nicht.

use super::strip::{biquad_coefs, FilterSetting, FilterType};

/// Wie HEADROOM in src/fx/shaper.ts
pub(super) const HEADROOM: f64 = 16.0;
/// Wie CURVE_POINTS in src/fx/shaper.ts
pub(super) const CURVE_POINTS: usize = 4097;
/// Laufzeit des Oversampling-Shapers in Samples (wie Chrome, shaperLatencyFrames)
pub const SHAPER_LATENCY: usize = 192;
/// Zeitkonstante der Regler (setTargetAtTime(v, now, 0.02))
pub(super) const PARAM_TAU: f64 = 0.02;
/// Filterlänge des Oversamplings (bei 4-facher Rate), ungerade: Laufzeit 256 = 64 Samples je Filter.
/// Länge, Ecke und Fenster sind so gewählt, dass das Ergebnis Chrome am nächsten kommt (Test close_to_chrome)
const OS_TAPS: usize = 513;
const OS_DELAY: usize = (OS_TAPS - 1) / 2 / 4;

fn lin(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

// ---------- Bausteine ----------

/// Glättet einen Wert wie AudioParam.setTargetAtTime
#[derive(Clone, Copy)]
pub(super) struct Smooth {
    pub(super) cur: f64,
    pub(super) target: f64,
}

impl Smooth {
    pub(super) fn new(v: f64) -> Self {
        Self { cur: v, target: v }
    }

    #[inline]
    pub(super) fn next(&mut self, k: f64) -> f64 {
        self.cur = self.target + (self.cur - self.target) * k;
        self.cur
    }

    pub(super) fn snap(&mut self) {
        self.cur = self.target;
    }

    pub(super) fn moving(&self) -> bool {
        self.cur != self.target
    }

    /// Ganzen Block auf einmal gleiten (für Filterfrequenzen, die je Block neu berechnet werden)
    pub(super) fn block(&mut self, k_block: f64) -> f64 {
        self.cur = self.target + (self.cur - self.target) * k_block;
        if (self.cur - self.target).abs() <= 1e-9 * self.target.abs().max(1.0) {
            self.cur = self.target;
        }
        self.cur
    }
}

/// BiquadFilterNode: Koeffizienten nach Spezifikation, Direktform I in f64, zwei Kanäle
#[derive(Clone, Copy)]
pub(super) struct Biquad {
    set: FilterSetting,
    c: [f64; 5],
    st: [[f64; 4]; 2],
    freq: Smooth,
    gain: Smooth,
    q: Smooth,
    dirty: bool,
}

impl Biquad {
    pub(super) fn new(kind: FilterType, freq: f64, q: f64, gain: f64) -> Self {
        Self {
            set: FilterSetting {
                kind,
                frequency: freq,
                q,
                gain,
                active: true,
            },
            c: [1.0, 0.0, 0.0, 0.0, 0.0],
            st: [[0.0; 4]; 2],
            freq: Smooth::new(freq),
            gain: Smooth::new(gain),
            q: Smooth::new(q),
            dirty: true,
        }
    }

    pub(super) fn target(&mut self, freq: f64, q: f64, gain: f64) {
        self.freq.target = freq;
        self.q.target = q;
        self.gain.target = gain;
    }

    pub(super) fn snap(&mut self) {
        self.freq.snap();
        self.q.snap();
        self.gain.snap();
        self.dirty = true;
    }

    /// Koeffizienten für den nächsten Block (gleitende Regler)
    pub(super) fn update(&mut self, k_block: f64, sr: f64) {
        if self.freq.moving() || self.q.moving() || self.gain.moving() || self.dirty {
            self.set.frequency = self.freq.block(k_block);
            self.set.q = self.q.block(k_block);
            self.set.gain = self.gain.block(k_block);
            self.c = biquad_coefs(&self.set, sr);
            self.dirty = false;
        }
    }

    pub(super) fn reset(&mut self) {
        self.st = [[0.0; 4]; 2];
    }

    #[inline]
    pub(super) fn tick(&mut self, x: f64, ch: usize) -> f64 {
        let [b0, b1, b2, a1, a2] = self.c;
        let s = &mut self.st[ch];
        let mut y = b0 * x + b1 * s[0] + b2 * s[1] - a1 * s[2] - a2 * s[3];
        if y.abs() < 1e-25 {
            y = 0.0;
        }
        s[1] = s[0];
        s[0] = x;
        s[3] = s[2];
        s[2] = y;
        y
    }
}

/// Feste Verzögerung, zwei Kanäle
pub struct Delay {
    buf: Vec<[f64; 2]>,
    pos: usize,
}

impl Delay {
    pub fn new(len: usize) -> Self {
        Self {
            buf: vec![[0.0; 2]; len.max(1)],
            pos: 0,
        }
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn reset(&mut self) {
        self.buf.fill([0.0; 2]);
    }

    /// Ein Sample-Paar hinein, das um len Samples ältere heraus
    #[inline]
    pub fn tick(&mut self, x: [f64; 2]) -> [f64; 2] {
        let y = self.buf[self.pos];
        self.buf[self.pos] = x;
        self.pos += 1;
        if self.pos == self.buf.len() {
            self.pos = 0;
        }
        y
    }
}

/// Taps je Phase beim Hochtasten
const UP_TAPS: usize = OS_TAPS.div_ceil(4);

/// Kennlinie mit 4x Oversampling (WaveShaperNode, oversample = '4x'), Laufzeit SHAPER_LATENCY.
/// Verläufe liegen doppelt im Speicher (neuestes zuerst), damit jedes Filter ein zusammenhängendes
/// Skalarprodukt ist, das der Compiler vektorisieren kann.
struct Shaper {
    curve: Box<[f32]>,
    /// Filter je Phase fürs Hochtasten (mit 4 multipliziert: gleicht das Auffüllen mit Nullen aus)
    hp: Box<[[f64; UP_TAPS]; 4]>,
    /// Filter fürs Heruntertasten
    h: Box<[f64; OS_TAPS]>,
    /// Eingang (Grundrate) je Kanal, doppelt
    up: Box<[[f64; 2 * UP_TAPS]; 2]>,
    up_pos: usize,
    /// Ausgang der Kennlinie (4-fache Rate) je Kanal, doppelt
    down: Box<[[f64; 2 * OS_TAPS]; 2]>,
    down_pos: usize,
    /// Rest der Laufzeit, damit es genau SHAPER_LATENCY sind
    tail: Delay,
}

#[inline]
fn dot(a: &[f64], b: &[f64]) -> f64 {
    // Vier Teilsummen: lässt sich gut vektorisieren
    let mut acc = [0.0; 4];
    let (ca, cb) = (a.chunks_exact(4), b.chunks_exact(4));
    let (ra, rb) = (ca.remainder(), cb.remainder());
    for (x, y) in ca.zip(cb) {
        for k in 0..4 {
            acc[k] += x[k] * y[k];
        }
    }
    let mut s = acc[0] + acc[1] + acc[2] + acc[3];
    for (x, y) in ra.iter().zip(rb) {
        s += x * y;
    }
    s
}

impl Shaper {
    fn new(shape: fn(f64) -> f64) -> Self {
        let curve = (0..CURVE_POINTS)
            .map(|i| {
                let x = (i as f64 / (CURVE_POINTS - 1) as f64) * 2.0 - 1.0;
                shape(x * HEADROOM) as f32
            })
            .collect();
        let h = os_filter();
        let mut hp = Box::new([[0.0; UP_TAPS]; 4]);
        for (j, v) in h.iter().enumerate() {
            hp[j % 4][j / 4] = v * 4.0;
        }
        Self {
            curve,
            hp,
            h: Box::new(h),
            up: Box::new([[0.0; 2 * UP_TAPS]; 2]),
            up_pos: 0,
            down: Box::new([[0.0; 2 * OS_TAPS]; 2]),
            down_pos: 0,
            tail: Delay::new(SHAPER_LATENCY - 2 * OS_DELAY),
        }
    }

    fn reset(&mut self) {
        *self.up = [[0.0; 2 * UP_TAPS]; 2];
        *self.down = [[0.0; 2 * OS_TAPS]; 2];
        self.tail.reset();
    }

    /// Kennlinie wie in der Spezifikation: (Länge - 1) / 2 · (x + 1), linear zwischen den Stützstellen
    #[inline]
    fn curve(&self, x: f64) -> f64 {
        curve_at(&self.curve, x)
    }

    /// Ein Sample-Paar durch die Kennlinie (stereo: false rechnet nur links)
    #[inline]
    fn tick(&mut self, x: [f64; 2], stereo: bool) -> [f64; 2] {
        let chans = if stereo { 2 } else { 1 };
        // Neuestes zuerst: Position läuft rückwärts
        self.up_pos = if self.up_pos == 0 { UP_TAPS - 1 } else { self.up_pos - 1 };
        let up_pos = self.up_pos;
        let mut out = [0.0; 2];
        for (c, o) in out.iter_mut().enumerate().take(chans) {
            self.up[c][up_pos] = x[c];
            self.up[c][up_pos + UP_TAPS] = x[c];
            let mut pos = self.down_pos;
            let mut z = 0.0;
            for p in 0..4 {
                let u = dot(&self.hp[p], &self.up[c][up_pos..up_pos + UP_TAPS]);
                let y = self.curve(u);
                pos = if pos == 0 { OS_TAPS - 1 } else { pos - 1 };
                self.down[c][pos] = y;
                self.down[c][pos + OS_TAPS] = y;
                if p == 0 {
                    // Heruntertasten: nur das Sample der Grundrate ausrechnen
                    z = dot(&self.h[..], &self.down[c][pos..pos + OS_TAPS]);
                }
            }
            *o = z;
        }
        self.down_pos = (self.down_pos + OS_TAPS - 4) % OS_TAPS;
        if !stereo {
            out[1] = out[0];
        }
        self.tail.tick(out)
    }
}

/// WaveShaperNode ohne Oversampling: (Länge - 1) / 2 · (x + 1), linear zwischen den Stützstellen
#[inline]
pub(super) fn curve_at(curve: &[f32], x: f64) -> f64 {
    let n = curve.len();
    let v = (n - 1) as f64 * 0.5 * (x + 1.0);
    if v <= 0.0 {
        return curve[0] as f64;
    }
    if v >= (n - 1) as f64 {
        return curve[n - 1] as f64;
    }
    let k = v as usize;
    let f = v - k as f64;
    (1.0 - f) * curve[k] as f64 + f * curve[k + 1] as f64
}

/// Tiefpass für das Oversampling: gefensterter Sinc (Kaiser)
fn os_filter() -> [f64; OS_TAPS] {
    let fc = 0.125; // Halbband bei der 4-fachen Rate: Ecke = alte Nyquist-Frequenz (wie Chrome, am besten getroffen)
    let beta: f64 = 8.0;
    let m = (OS_TAPS - 1) as f64;
    let mut h = [0.0; OS_TAPS];
    let mut sum = 0.0;
    for (i, v) in h.iter_mut().enumerate() {
        let n = i as f64 - m / 2.0;
        let sinc = if n == 0.0 {
            2.0 * fc
        } else {
            (2.0 * std::f64::consts::PI * fc * n).sin() / (std::f64::consts::PI * n)
        };
        let r = 2.0 * i as f64 / m - 1.0;
        *v = sinc * bessel_i0(beta * (1.0 - r * r).max(0.0).sqrt()) / bessel_i0(beta);
        sum += *v;
    }
    for v in &mut h {
        *v /= sum;
    }
    h
}

fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0;
    let mut term = 1.0;
    let q = x * x / 4.0;
    for k in 1..50 {
        term *= q / (k * k) as f64;
        sum += term;
        if term < sum * 1e-16 {
            break;
        }
    }
    sum
}

/// tapeShape in shaper.ts
fn tape_shape(u: f64) -> f64 {
    tape_shape_bias(u, 0.15)
}

/// tapeShape(u, bias) in shaper.ts
pub(super) fn tape_shape_bias(u: f64, bias: f64) -> f64 {
    let t = bias.tanh();
    ((u + bias).tanh() - t) / (1.0 - t * t)
}

/// tubeShape in shaper.ts
fn tube_shape(u: f64) -> f64 {
    if u >= 0.0 {
        return u.tanh();
    }
    let k = 1.8;
    (u * k).tanh() / k
}

// ---------- TUBE ----------

/// TUBE DRIVE: in ─┬─ DRIVE ─ Röhre ─ TONE ─ DC ─ wet ─┬─ OUTPUT
///                 └─────── Laufzeitausgleich ─ dry ───┘
pub struct TubeDsp {
    sr: f64,
    drive: Smooth,
    wet: Smooth,
    dry: Smooth,
    out: Smooth,
    shaper: Shaper,
    tone: Biquad,
    dc: Biquad,
    align: Delay,
}

impl TubeDsp {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            drive: Smooth::new(1.0),
            wet: Smooth::new(1.0),
            dry: Smooth::new(0.0),
            out: Smooth::new(1.0),
            shaper: Shaper::new(tube_shape),
            tone: Biquad::new(FilterType::Lowpass, 20000.0, 0.5, 0.0),
            dc: Biquad::new(FilterType::Highpass, 15.0, 0.5, 0.0),
            align: Delay::new(SHAPER_LATENCY),
        }
    }

    /// p: drive, tone, mix, output (Reihenfolge wie FxKind::keys)
    pub fn set(&mut self, p: &[f64]) {
        let (drive, tone, mix, output) = (p[0], p[1], p[2] / 100.0, p[3]);
        self.drive.target = lin(drive) / HEADROOM;
        self.tone.target((tone).min(self.sr / 2.0 * 0.9), 0.5, 0.0);
        self.wet.target = mix * lin(-drive);
        self.dry.target = 1.0 - mix;
        self.out.target = lin(output);
    }

    pub fn reset(&mut self) {
        for s in [&mut self.drive, &mut self.wet, &mut self.dry, &mut self.out] {
            s.snap();
        }
        self.tone.snap();
        self.dc.snap();
        self.tone.reset();
        self.dc.reset();
        self.shaper.reset();
        self.align.reset();
    }

    pub fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) {
        let k = (-1.0 / (PARAM_TAU * self.sr)).exp();
        let kb = k.powi(n as i32);
        self.tone.update(kb, self.sr);
        self.dc.update(kb, self.sr);
        let stereo = r.is_some();
        for i in 0..n {
            let xl = l[i] as f64;
            let xr = r.as_ref().map_or(xl, |r| r[i] as f64);
            let d = self.drive.next(k);
            let s = self.shaper.tick([xl * d, xr * d], stereo);
            let mut y = [0.0; 2];
            for c in 0..if stereo { 2 } else { 1 } {
                y[c] = self.dc.tick(self.tone.tick(s[c], c), c);
            }
            let dry = self.align.tick([xl, xr]);
            let (w, dr, o) = (self.wet.next(k), self.dry.next(k), self.out.next(k));
            l[i] = ((y[0] * w + dry[0] * dr) * o) as f32;
            if let Some(r) = &mut r {
                r[i] = ((y[1] * w + dry[1] * dr) * o) as f32;
            }
        }
    }
}

// ---------- TAPE ----------

/// 7,5 / 15 / 30 ips: Kopfresonanz (Hz, dB) und Höhenverlust (Hz), wie TAPE_SPEEDS in tape.ts
const TAPE_SPEEDS: [(f64, f64, f64); 3] = [(40.0, 3.5, 9000.0), (60.0, 2.5, 15000.0), (100.0, 1.5, 20000.0)];

/// TAPE 24: INPUT ─ Head Bump ─ Sättigung ─ Höhenverlust ─ DC ─ OUTPUT
pub struct TapeDsp {
    sr: f64,
    input: Smooth,
    out: Smooth,
    bump: Biquad,
    shaper: Shaper,
    hf: Biquad,
    dc: Biquad,
}

impl TapeDsp {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            input: Smooth::new(1.0),
            out: Smooth::new(1.0),
            bump: Biquad::new(FilterType::Peaking, 60.0, 1.2, 0.0),
            shaper: Shaper::new(tape_shape),
            hf: Biquad::new(FilterType::Lowpass, 15000.0, 0.6, 0.0),
            dc: Biquad::new(FilterType::Highpass, 12.0, 0.5, 0.0),
        }
    }

    /// p: drive, output, speed
    pub fn set(&mut self, p: &[f64]) {
        let (bump_hz, bump_db, hf_hz) = TAPE_SPEEDS.get(p[2].round().max(0.0) as usize).copied().unwrap_or(TAPE_SPEEDS[1]);
        self.input.target = lin(p[0]) / HEADROOM;
        self.bump.target(bump_hz, 1.2, bump_db);
        self.hf.target(hf_hz.min(self.sr / 2.0 * 0.9), 0.6, 0.0);
        self.out.target = lin(p[1] - p[0]);
    }

    pub fn reset(&mut self) {
        self.input.snap();
        self.out.snap();
        for b in [&mut self.bump, &mut self.hf, &mut self.dc] {
            b.snap();
            b.reset();
        }
        self.shaper.reset();
    }

    pub fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) {
        let k = (-1.0 / (PARAM_TAU * self.sr)).exp();
        let kb = k.powi(n as i32);
        for b in [&mut self.bump, &mut self.hf, &mut self.dc] {
            b.update(kb, self.sr);
        }
        let stereo = r.is_some();
        let chans = if stereo { 2 } else { 1 };
        for i in 0..n {
            let g = self.input.next(k);
            let x = [l[i] as f64 * g, r.as_ref().map_or(0.0, |r| r[i] as f64) * g];
            let mut b = [0.0; 2];
            for c in 0..chans {
                b[c] = self.bump.tick(x[c], c);
            }
            let s = self.shaper.tick(b, stereo);
            let o = self.out.next(k);
            let mut y = [0.0; 2];
            for c in 0..chans {
                y[c] = self.dc.tick(self.hf.tick(s[c], c), c) * o;
            }
            l[i] = y[0] as f32;
            if let Some(r) = &mut r {
                r[i] = y[1] as f32;
            }
        }
    }
}

// ---------- PROGRAM EQ ----------

const LOW_FREQS: [f64; 4] = [20.0, 30.0, 60.0, 100.0];
const HIGH_FREQS: [f64; 4] = [3000.0, 5000.0, 10000.0, 16000.0];
const ATTEN_FREQS: [f64; 3] = [5000.0, 10000.0, 20000.0];

/// PROGRAM EQ: LOW BOOST ─ LOW ATTEN ─ HIGH BOOST ─ HIGH ATTEN (progEqFilters in progeq.ts)
pub struct ProgEqDsp {
    sr: f64,
    f: [Biquad; 4],
}

impl ProgEqDsp {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            f: [
                Biquad::new(FilterType::Lowshelf, 90.0, 1.0, 0.0),
                Biquad::new(FilterType::Lowshelf, 180.0, 1.0, 0.0),
                Biquad::new(FilterType::Peaking, 10000.0, 1.0, 0.0),
                Biquad::new(FilterType::Highshelf, 10000.0, 1.0, 0.0),
            ],
        }
    }

    /// p: lowBoost, highBoost, highAtten, lowAtten, bandwidth, lowFreq, highFreq, attenSel
    pub fn set(&mut self, p: &[f64]) {
        let ny = self.sr / 2.0 * 0.9;
        let pick = |a: &[f64], i: f64, def: f64| a.get(i.round().max(0.0) as usize).copied().unwrap_or(def);
        let lf = pick(&LOW_FREQS, p[5], 60.0);
        let hf = pick(&HIGH_FREQS, p[6], 10000.0);
        let af = pick(&ATTEN_FREQS, p[7], 10000.0);
        let q = 2.5 * (0.4f64 / 2.5).powf(p[4] / 10.0);
        // Q der Shelf-Filter ignoriert die Spezifikation; Wert wie der Knoten-Standard
        self.f[0].target(lf * 1.5, 1.0, p[0] * 1.35);
        self.f[1].target(lf * 3.0, 1.0, -p[3]);
        self.f[2].target(hf.min(ny), q, p[1] * 1.6);
        self.f[3].target(af.min(ny), 1.0, -p[2] * 1.6);
    }

    pub fn reset(&mut self) {
        for b in &mut self.f {
            b.snap();
            b.reset();
        }
    }

    pub fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) {
        let kb = (-(n as f64) / (PARAM_TAU * self.sr)).exp();
        for b in &mut self.f {
            b.update(kb, self.sr);
        }
        for i in 0..n {
            let mut x = l[i] as f64;
            for b in &mut self.f {
                x = b.tick(x, 0);
            }
            l[i] = x as f32;
            if let Some(r) = &mut r {
                let mut x = r[i] as f64;
                for b in &mut self.f {
                    x = b.tick(x, 1);
                }
                r[i] = x as f32;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shaper_latency_is_192_and_small_signals_pass() {
        let mut s = Shaper::new(|u| u);
        let mut out = vec![];
        for i in 0..400 {
            let x = if i == 10 { 0.5 / HEADROOM } else { 0.0 };
            // Kennlinie u → u heißt Ausgang = HEADROOM · Eingang
            out.push(s.tick([x, x], false)[0]);
        }
        let peak = (0..out.len()).max_by(|&a, &b| out[a].abs().total_cmp(&out[b].abs())).unwrap();
        assert_eq!(peak, 10 + SHAPER_LATENCY);
        // Impuls wird bandbegrenzt (Spitze kleiner), die Fläche bleibt
        let sum: f64 = out.iter().sum();
        assert!((sum - 0.5).abs() < 1e-3, "{sum}");
    }

    #[test]
    fn tube_mix_zero_is_delayed_dry() {
        let mut t = TubeDsp::new(48000.0);
        t.set(&[9.0, 20000.0, 0.0, 0.0]);
        t.reset();
        let mut x: Vec<f32> = (0..512).map(|i| (i as f32 * 0.1).sin()).collect();
        let src = x.clone();
        t.process(&mut x, None, 512);
        for i in SHAPER_LATENCY..512 {
            assert!((x[i] - src[i - SHAPER_LATENCY]).abs() < 1e-6);
        }
    }

    #[test]
    fn sine_through_tape_keeps_level_and_saturates_loud() {
        let sr = 48000.0;
        let rms = |drive: f64, amp: f32| {
            let mut t = TapeDsp::new(sr);
            t.set(&[drive, 0.0, 2.0]);
            t.reset();
            let mut x: Vec<f32> = (0..9600)
                .map(|i| (i as f32 * 2.0 * std::f32::consts::PI * 1000.0 / 48000.0).sin() * amp)
                .collect();
            for b in 0..75 {
                t.process(&mut x[b * 128..(b + 1) * 128], None, 128);
            }
            let tail = &x[4800..];
            ((tail.iter().map(|v| (v * v) as f64).sum::<f64>() / tail.len() as f64).sqrt() / (amp as f64 / 2f64.sqrt())) as f32
        };
        let quiet = rms(6.0, 0.01);
        assert!((quiet - 1.0).abs() < 0.05, "leise: {quiet}");
        let loud = rms(24.0, 0.9);
        assert!(loud < 0.5, "laut: {loud}");
    }

    /// Vergleich mit Chromium (Referenz aus scripts/color-fixture.ts): gleiche Kennlinien und
    /// Filter, nur das Oversampling-Filter ist ein anderes
    #[test]
    fn close_to_chrome() {
        use super::super::fxdsp::{FxDsp, FxKind, FxParams};
        use base64::Engine;
        use std::collections::HashMap;

        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Case {
            #[serde(rename = "type")]
            kind: String,
            params: HashMap<String, f64>,
            out_l: String,
            out_r: String,
        }
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Fixture {
            sample_rate: f64,
            in_l: String,
            in_r: String,
            cases: Vec<Case>,
        }
        let floats = |b: &str| -> Vec<f32> {
            let bytes = base64::engine::general_purpose::STANDARD.decode(b).unwrap();
            bytes.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()
        };
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/color.json");
        let fx: Fixture = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        for c in &fx.cases {
            let kind = FxKind::parse(&c.kind).unwrap();
            let mut dsp = FxDsp::new(kind, fx.sample_rate);
            dsp.set(&FxParams::from_map(kind, &c.params));
            dsp.reset();
            let mut l = floats(&fx.in_l);
            let mut r = floats(&fx.in_r);
            let mut o = 0;
            while o < l.len() {
                let n = (l.len() - o).min(128);
                dsp.process(&mut l[o..o + n], Some(&mut r[o..o + n]), n);
                o += n;
            }
            let (wl, wr) = (floats(&c.out_l), floats(&c.out_r));
            // Ohne Einschwingen (Filter, Laufzeit)
            let skip = 2048;
            let mut err = 0.0;
            let mut sig = 0.0;
            for (got, want) in [(&l, &wl), (&r, &wr)] {
                for i in skip..got.len() {
                    let d = (got[i] - want[i]) as f64;
                    err += d * d;
                    sig += (want[i] as f64).powi(2);
                }
            }
            let db = 10.0 * (err / sig).log10();
            println!("{} {:?}: Abweichung {db:.1} dB", c.kind, c.params);
            assert!(db < -60.0, "{} weicht zu stark ab: {db:.1} dB", c.kind);
        }
    }

    /// Rechenzeit: `cargo test --release --lib -- --ignored --nocapture tube_cost`
    #[test]
    #[ignore]
    fn tube_cost() {
        let mut t = TubeDsp::new(48000.0);
        t.set(&[9.0, 20000.0, 100.0, 0.0]);
        t.reset();
        let mut l = vec![0.1f32; 128];
        let mut r = vec![0.1f32; 128];
        let blocks = 48000 * 10 / 128;
        let t0 = std::time::Instant::now();
        for _ in 0..blocks {
            t.process(&mut l, Some(&mut r), 128);
        }
        let secs = t0.elapsed().as_secs_f64();
        println!("TUBE stereo: {:.2} % eines Kerns", secs / 10.0 * 100.0);
    }
}
