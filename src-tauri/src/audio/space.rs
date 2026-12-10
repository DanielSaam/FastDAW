//! Raum-Module wie im Browser: CHORUS ENSEMBLE, TAPE ECHO und PLATE · SPRING
//! (src/fx/chorus.ts, echo.ts, reverb.ts, reverbir.ts). Dort sind es Web-Audio-Knoten; hier
//! dieselben Bausteine: DelayNode (Verzögerung mit linearer Interpolation, Zeit sample-genau
//! moduliert), OscillatorNode (Sinus, Phase 0 beim Start), BiquadFilterNode, WaveShaperNode ohne
//! Oversampling, ConvolverNode (conv.rs) und Regler, die wie setTargetAtTime gleiten.
//!
//! CHORUS und Hall machen aus einer Mono-Spur eine Stereo-Spur (FxKind::widens): Das Rack gibt
//! ihnen dann zwei gleiche Kanäle.
//!
//! Die Impulsantwort des Halls entsteht im Steuer-Thread (generate_ir, wie reverbir.ts) und kommt
//! fertig zerlegt herüber; beim Wechsel blendet das Modul 40 ms über (wie reverb.ts).
//!
//! Echtzeit: Speicher wird beim Anlegen reserviert, process() allokiert nicht.

use std::f64::consts::PI;

use super::color::{curve_at, tape_shape_bias, Biquad, Delay, Smooth, CURVE_POINTS, HEADROOM};
use super::conv::{chrome_normalize, Convolver, IrKey};
use super::strip::FilterType;

/// Verzögerungsleitung wie DelayNode: Zeit je Sample, lineare Interpolation
struct ModDelay {
    buf: [Vec<f64>; 2],
    w: usize,
}

impl ModDelay {
    fn new(max_s: f64, sr: f64) -> Self {
        let len = (max_s * sr).ceil() as usize + 4;
        Self {
            buf: [vec![0.0; len], vec![0.0; len]],
            w: 0,
        }
    }

    fn reset(&mut self) {
        for b in &mut self.buf {
            b.fill(0.0);
        }
    }

    #[inline]
    fn write(&mut self, c: usize, x: f64) {
        self.buf[c][self.w] = x;
    }

    /// Wert vor `d` Samples (0 = zuletzt geschrieben)
    #[inline]
    fn read(&self, c: usize, d: f64) -> f64 {
        let b = &self.buf[c];
        let len = b.len();
        let d = d.clamp(0.0, (len - 2) as f64);
        let pos = self.w as f64 + len as f64 - d;
        let i = pos.floor();
        let f = pos - i;
        let i1 = i as usize % len;
        let i2 = (i1 + 1) % len;
        (1.0 - f) * b[i1] + f * b[i2]
    }

    #[inline]
    fn advance(&mut self) {
        self.w += 1;
        if self.w == self.buf[0].len() {
            self.w = 0;
        }
    }
}

/// OscillatorNode (Sinus): Phase in Umdrehungen, beginnt bei 0
#[derive(Clone, Copy, Default)]
struct Lfo {
    phase: f64,
}

impl Lfo {
    /// Wert mit Phasenversatz (Umdrehungen), dann weiter um hz
    #[inline]
    fn tick(&mut self, hz: f64, offset: f64, sr: f64) -> f64 {
        let v = (2.0 * PI * (self.phase + offset)).sin();
        self.phase += hz / sr;
        self.phase -= self.phase.floor();
        v
    }
}

fn equal_power(mix: f64) -> (f64, f64) {
    let m = mix / 100.0;
    ((m * PI / 2.0).sin(), (m * PI / 2.0).cos())
}

// ---------- CHORUS ENSEMBLE ----------

const CHORUS_TAU: f64 = 0.03;
const BASE_DELAY: f64 = 0.0075;
const MAX_DEPTH: f64 = 0.0045;

/// chorusVoices in chorus.ts: (Tempo-Faktor, Phase in Grad)
fn chorus_voices(mode: i64) -> &'static [(f64, f64)] {
    match mode {
        0 => &[(1.0, 0.0)],
        1 => &[(1.0, 0.0), (1.37, 90.0)],
        _ => &[(1.0, 0.0), (1.0, 120.0), (1.0, 240.0)],
    }
}

/// chorusAgeHz in chorus.ts
fn chorus_age_hz(age: f64) -> f64 {
    14000.0 * (3800.0f64 / 14000.0).powf((age / 100.0).clamp(0.0, 1.0))
}

/// CHORUS ENSEMBLE: Mono-Summe in bis zu 3 Stimmen × 2 Seiten, Tiefpass + Sättigung, MIX
pub struct ChorusDsp {
    sr: f64,
    mode: i64,
    /// Je Leitung (Stimme = i / 2, Seite = i % 2): Schwingung, Phasenversatz, Tempo-Faktor, angesteckt?
    lfo: [Lfo; 6],
    offset: [f64; 6],
    rate: [f64; 6],
    on: [bool; 6],
    freq: [Smooth; 6],
    depth: [Smooth; 6],
    base: Smooth,
    shimmer_lfo: Lfo,
    shimmer: Smooth,
    voice_gain: f64,
    lp: Biquad,
    curve: Box<[f32]>,
    wet: Smooth,
    dry: Smooth,
    delay: ModDelay,
}

impl ChorusDsp {
    pub fn new(sr: f64) -> Self {
        let curve = (0..1025)
            .map(|i| {
                let x = (i as f64 / 1024.0) * 2.0 - 1.0;
                ((0.8 * x).tanh() / 0.8) as f32
            })
            .collect();
        Self {
            sr,
            mode: -1,
            lfo: [Lfo::default(); 6],
            offset: [0.0; 6],
            rate: [1.0; 6],
            on: [false; 6],
            freq: [Smooth::new(0.6); 6],
            depth: [Smooth::new(0.0); 6],
            base: Smooth::new(BASE_DELAY),
            shimmer_lfo: Lfo::default(),
            shimmer: Smooth::new(0.0),
            voice_gain: 1.0,
            lp: Biquad::new(FilterType::Lowpass, 8000.0, 0.6, 0.0),
            curve,
            wet: Smooth::new(0.0),
            dry: Smooth::new(1.0),
            delay: ModDelay::new(0.05, sr),
        }
    }

    fn set_mode(&mut self, mode: i64) {
        if mode == self.mode {
            return;
        }
        self.mode = mode;
        let voices = chorus_voices(mode);
        for i in 0..6 {
            let v = voices.get(i >> 1);
            if let Some(&(rate, phase)) = v {
                self.rate[i] = rate;
                self.offset[i] = (phase + (i & 1) as f64 * 180.0) / 360.0;
            }
            self.on[i] = v.is_some();
        }
        self.voice_gain = 1.0 / (voices.len() as f64).sqrt();
    }

    /// p: rate, depth, age, mix, mode
    pub fn set(&mut self, p: &[f64]) {
        let (rate, depth, age, mix) = (p[0], p[1], p[2], p[3]);
        let mode = p[4].round() as i64;
        self.set_mode(mode);
        let d = depth / 100.0 * MAX_DEPTH;
        for i in 0..6 {
            self.freq[i].target = rate * self.rate[i];
            self.depth[i].target = if self.on[i] { d } else { 0.0 };
        }
        self.base.target = BASE_DELAY + if mode == 2 { 0.0025 } else { 0.0 };
        self.shimmer.target = if mode == 2 { 0.00018 * (0.4 + depth / 100.0) } else { 0.0 };
        self.lp.target(chorus_age_hz(age).min(self.sr * 0.45), 0.6, 0.0);
        let (w, dr) = equal_power(mix);
        self.wet.target = w;
        self.dry.target = dr;
    }

    pub fn reset(&mut self) {
        for s in self.freq.iter_mut().chain(&mut self.depth) {
            s.snap();
        }
        for s in [&mut self.base, &mut self.shimmer, &mut self.wet, &mut self.dry] {
            s.snap();
        }
        self.lp.snap();
        self.lp.reset();
        self.delay.reset();
    }

    pub fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) {
        let sr = self.sr;
        let k = (-1.0 / (CHORUS_TAU * sr)).exp();
        self.lp.update(k.powi(n as i32), sr);
        for i in 0..n {
            let xl = l[i] as f64;
            let xr = r.as_ref().map_or(xl, |r| r[i] as f64);
            // Wie bei den Bodengeräten: ein Eingang (mono summiert)
            self.delay.write(0, if r.is_some() { 0.5 * (xl + xr) } else { xl });
            let base = self.base.next(k);
            let sh = self.shimmer.next(k) * self.shimmer_lfo.tick(6.1, 0.0, sr);
            let mut side = [0.0; 2];
            for j in 0..6 {
                let f = self.freq[j].next(k);
                let d = self.depth[j].next(k);
                let m = self.lfo[j].tick(f, self.offset[j], sr);
                if self.on[j] {
                    let t = (base + d * m + sh).clamp(0.0, 0.05);
                    side[j & 1] += self.delay.read(0, t * sr);
                }
            }
            self.delay.advance();
            let (w, dr) = (self.wet.next(k), self.dry.next(k));
            let mut y = [0.0; 2];
            for c in 0..2 {
                let v = self.lp.tick(side[c] * self.voice_gain, c);
                y[c] = curve_at(&self.curve, v) * w;
            }
            match &mut r {
                Some(r) => {
                    l[i] = (xl * dr + y[0]) as f32;
                    r[i] = (xr * dr + y[1]) as f32;
                }
                // Ohne rechten Kanal (sollte das Rack verhindern): Mitte
                None => l[i] = (xl * dr + 0.5 * (y[0] + y[1])) as f32,
            }
        }
    }
}

// ---------- TAPE ECHO ----------

const ECHO_TAU: f64 = 0.02;
const ECHO_TIME_TAU: f64 = 0.08;
const ECHO_MAX_DELAY: f64 = 2.0;
const WOW_DEPTH: f64 = 0.0022;
const FLUTTER_DEPTH: f64 = 0.00035;
/// SYNC: Notenwerte in Schlägen (0 = FREI), wie ECHO_SYNC in echo.ts
const ECHO_SYNC: [f64; 5] = [0.0, 1.0, 0.75, 0.5, 0.25];

/// echoTime in echo.ts (s)
fn echo_time(time_ms: f64, sync: f64, bpm: f64) -> f64 {
    let beats = ECHO_SYNC.get(sync.round().max(0.0) as usize).copied().unwrap_or(0.0);
    let t = if beats > 0.0 && bpm > 0.0 { 60.0 / bpm * beats } else { time_ms / 1000.0 };
    t.clamp(0.01, ECHO_MAX_DELAY - 0.01)
}

/// TAPE ECHO: (+) ─ Delay ─ HP ─ TONE ─ Band-Sättigung ─┬─ wet, zurück über FEEDBACK
pub struct EchoDsp {
    sr: f64,
    time: Smooth,
    fb: Smooth,
    wow: Smooth,
    flutter: Smooth,
    wow_lfo: Lfo,
    flutter_lfo: Lfo,
    hp: Biquad,
    lp: Biquad,
    curve: Box<[f32]>,
    wet: Smooth,
    dry: Smooth,
    delay: ModDelay,
    /// Zusätzliche Laufzeit der Rückkopplung wie in Chrome
    loop_delay: Delay,
}

impl EchoDsp {
    pub fn new(sr: f64) -> Self {
        let curve = (0..CURVE_POINTS)
            .map(|i| {
                let x = (i as f64 / (CURVE_POINTS - 1) as f64) * 2.0 - 1.0;
                tape_shape_bias(x * HEADROOM, 0.1) as f32
            })
            .collect();
        Self {
            sr,
            time: Smooth::new(0.375),
            fb: Smooth::new(0.0),
            wow: Smooth::new(0.0),
            flutter: Smooth::new(0.0),
            wow_lfo: Lfo::default(),
            flutter_lfo: Lfo::default(),
            hp: Biquad::new(FilterType::Highpass, 140.0, 0.5, 0.0),
            lp: Biquad::new(FilterType::Lowpass, 3500.0, 0.5, 0.0),
            curve,
            wet: Smooth::new(1.0),
            dry: Smooth::new(0.0),
            delay: ModDelay::new(ECHO_MAX_DELAY, sr),
            loop_delay: Delay::new(128),
        }
    }

    /// p: time, feedback, tone, wow, mix, sync, bpm
    pub fn set(&mut self, p: &[f64]) {
        self.time.target = echo_time(p[0], p[5], p[6]);
        self.fb.target = p[1] / 100.0;
        self.lp.target(p[2].min(self.sr * 0.45), 0.5, 0.0);
        let w = p[3] / 100.0;
        self.wow.target = w * WOW_DEPTH;
        self.flutter.target = w * FLUTTER_DEPTH;
        let (wet, dry) = equal_power(p[4]);
        self.wet.target = wet;
        self.dry.target = dry;
    }

    pub fn reset(&mut self) {
        for s in [&mut self.time, &mut self.fb, &mut self.wow, &mut self.flutter, &mut self.wet, &mut self.dry] {
            s.snap();
        }
        for b in [&mut self.hp, &mut self.lp] {
            b.snap();
            b.reset();
        }
        self.delay.reset();
        self.loop_delay.reset();
    }

    pub fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) {
        let sr = self.sr;
        let k = (-1.0 / (ECHO_TAU * sr)).exp();
        let kt = (-1.0 / (ECHO_TIME_TAU * sr)).exp();
        let kb = k.powi(n as i32);
        self.hp.update(kb, sr);
        self.lp.update(kb, sr);
        let chans = if r.is_some() { 2 } else { 1 };
        for i in 0..n {
            let t = self.time.next(kt) + self.wow.next(k) * self.wow_lfo.tick(0.55, 0.0, sr) + self.flutter.next(k) * self.flutter_lfo.tick(6.3, 0.0, sr);
            let d = t.clamp(0.0, ECHO_MAX_DELAY) * sr;
            let (fb, w, dr) = (self.fb.next(k), self.wet.next(k), self.dry.next(k));
            let mut x = [0.0; 2];
            let mut y = [0.0; 2];
            for c in 0..chans {
                x[c] = if c == 0 { l[i] as f64 } else { r.as_ref().map_or(0.0, |r| r[i] as f64) };
                // Bandweg: Kopf lesen, dumpfer, gesättigt (Pegel in die Kennlinie und zurück)
                let tap = self.delay.read(c, d);
                let f = self.lp.tick(self.hp.tick(tap, c), c);
                y[c] = curve_at(&self.curve, f * (2.0 / HEADROOM)) * 0.5;
            }
            // Chrome rechnet eine Rückkopplungsschleife mit DelayNode blockweise: Was zurückläuft,
            // kommt einen Render-Block (128 Samples) später an (gemessen, Test close_to_chrome)
            let back = self.loop_delay.tick(y);
            for c in 0..chans {
                self.delay.write(c, x[c] + fb * back[c]);
                let out = (x[c] * dr + y[c] * w) as f32;
                if c == 0 {
                    l[i] = out;
                } else if let Some(r) = &mut r {
                    r[i] = out;
                }
            }
            self.delay.advance();
        }
    }
}

// ---------- PLATE · SPRING ----------

const REVERB_TAU: f64 = 0.02;
const REVERB_XFADE: f64 = 0.04;
const MAX_IR_SECONDS: f64 = 8.0;

/// irLength in reverbir.ts
pub fn ir_length(decay: f64, sr: f64) -> usize {
    let s = (decay * 1.1 + 0.05).clamp(0.2, MAX_IR_SECONDS);
    (s * sr).ceil() as usize
}

/// rng in reverbir.ts (xorshift32, -1 … 1)
struct Rng(u32);

impl Rng {
    fn new(seed: f64) -> Self {
        let s = (seed as i64).rem_euclid(1 << 32) as u32;
        Self(if s == 0 { 1 } else { s })
    }

    #[inline]
    fn next(&mut self) -> f64 {
        let mut s = self.0;
        s ^= s << 13;
        s ^= s >> 17;
        s ^= s << 5;
        self.0 = s;
        (s as f64 / 4294967296.0) * 2.0 - 1.0
    }
}

fn decay_env(t: f64, decay: f64) -> f64 {
    10f64.powf(-3.0 * t / decay)
}

fn one_pole(hz: f64, sr: f64) -> f64 {
    1.0 - (-2.0 * PI * hz.min(sr * 0.45) / sr).exp()
}

/// generateIr in reverbir.ts: Stereo-Impulsantwort (unnormiert), type 0 PLATE, 1 SPRING, 2 ROOM
pub fn generate_ir(kind: f64, decay: f64, sr: f64) -> [Vec<f32>; 2] {
    let len = ir_length(decay, sr);
    let t_idx = kind.round();
    std::array::from_fn(|ch| {
        let mut data = vec![0.0f32; len];
        let mut noise = Rng::new(2654435761.0 + ch as f64 * 7919.0 + t_idx * 104729.0);
        let mut lp = 0.0;
        let mut hp = 0.0;
        match t_idx as i64 {
            1 => {
                // SPRING: zwei Federn unterschiedlicher Länge, wiederkehrende Drips
                let period = if ch == 1 { 0.041 } else { 0.033 };
                let lp_c = one_pole(4200.0, sr);
                let hp_c = one_pole(180.0, sr);
                for (i, d) in data.iter_mut().enumerate() {
                    let t = i as f64 / sr;
                    let mut x = noise.next() * 0.35;
                    let tp = t % period;
                    let n = (t / period).floor();
                    if tp < 0.018 {
                        let phase = 2.0 * PI * (260.0 * tp + (3200.0 * 0.006 * (1.0 - (-tp / 0.006).exp())));
                        x += phase.sin() * (-tp / 0.008).exp() * if n == 0.0 { 0.4 } else { 1.0 };
                    }
                    lp += lp_c * (x - lp);
                    hp += hp_c * (lp - hp);
                    *d = ((lp - hp) * decay_env(t, decay)) as f32;
                }
            }
            2 => {
                // ROOM: diffuse Fahne ab ~12 ms, dazu frühe Reflexionen
                let onset = 0.012;
                for (i, d) in data.iter_mut().enumerate() {
                    let t = i as f64 / sr;
                    let cutoff = 600.0 + 7000.0 * (-t / (decay * 0.3)).exp();
                    lp += one_pole(cutoff, sr) * (noise.next() - lp);
                    let swell = if t < onset { 0.0 } else { ((t - onset) / 0.025).min(1.0) };
                    *d = (lp * decay_env(t, decay) * swell * 0.8) as f32;
                }
                let taps = [0.0043, 0.0071, 0.0089, 0.0117, 0.0151, 0.0193, 0.0236, 0.0291, 0.0347, 0.0419];
                let mut r = Rng::new(4242.0 + ch as f64);
                for (k, t0) in taps.iter().enumerate() {
                    let t = t0 * if ch == 1 { 1.07 } else { 1.0 } + r.next() * 0.0006;
                    let i = (t * sr + 0.5).floor() as usize;
                    if i < len {
                        let s = if r.next() > 0.0 { 1.0 } else { -1.0 };
                        data[i] = (data[i] as f64 + s * 0.9 * 0.82f64.powi(k as i32) * decay_env(t, decay)) as f32;
                    }
                }
            }
            _ => {
                // PLATE: sofort dicht, helle glatte Fahne
                for (i, d) in data.iter_mut().enumerate() {
                    let t = i as f64 / sr;
                    let cutoff = 1200.0 + 14000.0 * (-t / (decay * 0.35)).exp();
                    lp += one_pole(cutoff, sr) * (noise.next() - lp);
                    let attack = (t / 0.002).min(1.0);
                    *d = (lp * decay_env(t, decay) * attack) as f32;
                }
            }
        }
        data
    })
}

/// Fertig zerlegte, normierte Faltung für TYPE und DECAY (im Steuer-Thread rechnen)
pub fn build_convolver(kind: f64, decay: f64, sr: f64) -> Box<Convolver> {
    let mut ir = generate_ir(kind, decay, sr);
    let scale = chrome_normalize(&ir, sr);
    for ch in &mut ir {
        for v in ch.iter_mut() {
            *v *= scale;
        }
    }
    Box::new(Convolver::new(ir_key(kind, decay), &ir))
}

pub fn ir_key(kind: f64, decay: f64) -> IrKey {
    IrKey {
        kind: kind.round() as i64,
        decay,
    }
}

/// PLATE · SPRING: PRE-DELAY ─ Faltung ─ LOW CUT ─ HIGH CUT ─ wet, dazu dry
pub struct ReverbDsp {
    sr: f64,
    pre: Smooth,
    pre_delay: ModDelay,
    low: Biquad,
    high: Biquad,
    wet: Smooth,
    dry: Smooth,
    /// Gewünschte Impulsantwort (aus den Reglern)
    want: IrKey,
    conv: Option<Box<Convolver>>,
    /// Alte Faltung während der Überblendung, Anteil der neuen (0 … 1)
    old: Option<Box<Convolver>>,
    fade: f64,
    /// Ausgeblendete Faltung, wartet auf den Steuer-Thread zum Freigeben
    spent: Option<Box<Convolver>>,
}

impl ReverbDsp {
    pub fn new(sr: f64) -> Self {
        Self {
            sr,
            pre: Smooth::new(0.02),
            pre_delay: ModDelay::new(0.3, sr),
            low: Biquad::new(FilterType::Highpass, 150.0, 0.6, 0.0),
            high: Biquad::new(FilterType::Lowpass, 7000.0, 0.6, 0.0),
            wet: Smooth::new(1.0),
            dry: Smooth::new(0.0),
            want: ir_key(0.0, 2.2),
            conv: None,
            old: None,
            fade: 1.0,
            spent: None,
        }
    }

    /// p: decay, predelay, tone, lowcut, mix, type
    pub fn set(&mut self, p: &[f64]) {
        let ny = self.sr / 2.0;
        self.pre.target = p[1] / 1000.0;
        self.low.target(p[3].min(ny * 0.9), 0.6, 0.0);
        self.high.target(p[2].min(ny * 0.9), 0.6, 0.0);
        let (w, d) = equal_power(p[4]);
        self.wet.target = w;
        self.dry.target = d;
        self.want = ir_key(p[5], p[0]);
    }

    /// Im Steuer-Thread: Impulsantwort zu den Reglern rechnen, falls sie fehlt oder veraltet ist
    pub fn prepare(&mut self) {
        if self.conv.as_ref().is_some_and(|c| c.key == self.want) {
            return;
        }
        self.conv = Some(build_convolver(self.want.kind as f64, self.want.decay, self.sr));
        self.old = None;
        self.fade = 1.0;
    }

    /// Neue Faltung übernehmen und überblenden. Gibt zurück, was freizugeben ist.
    pub fn load(&mut self, mut conv: Box<Convolver>) -> Option<Box<Convolver>> {
        if self.conv.as_ref().is_some_and(|c| c.key == conv.key) {
            return Some(conv);
        }
        conv.reset();
        let Some(cur) = self.conv.take() else {
            self.conv = Some(conv);
            self.fade = 1.0;
            return None;
        };
        self.conv = Some(conv);
        self.fade = 0.0;
        // Läuft noch eine Überblendung, fliegt die älteste raus
        self.old.replace(cur)
    }

    /// Zustand (laufende Fahne) aus dem Modul des alten Racks übernehmen; die Faltung des neuen
    /// Moduls nur, wenn sie zu anderen Reglern gehört (other wird danach freigegeben)
    pub fn adopt_ir(&mut self, other: &mut ReverbDsp) {
        let Some(fresh) = other.conv.take() else { return };
        if self.conv.as_ref().is_some_and(|c| c.key == fresh.key) {
            other.conv = Some(fresh);
            return;
        }
        other.old = self.old.take();
        other.spent = self.spent.take();
        self.old = self.conv.take();
        self.conv = Some(fresh);
        self.fade = if self.old.is_some() { 0.0 } else { 1.0 };
    }

    /// Ausgeblendete Faltung für den Steuer-Thread
    pub fn take_spent(&mut self) -> Option<Box<Convolver>> {
        self.spent.take()
    }

    pub fn reset(&mut self) {
        for s in [&mut self.pre, &mut self.wet, &mut self.dry] {
            s.snap();
        }
        for b in [&mut self.low, &mut self.high] {
            b.snap();
            b.reset();
        }
        self.pre_delay.reset();
        if let Some(c) = &mut self.conv {
            c.reset();
        }
        // Überblendung sofort fertig
        if self.spent.is_none() {
            self.spent = self.old.take();
        }
        self.fade = 1.0;
    }

    pub fn process(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) {
        let sr = self.sr;
        let k = (-1.0 / (REVERB_TAU * sr)).exp();
        let kb = k.powi(n as i32);
        self.low.update(kb, sr);
        self.high.update(kb, sr);
        let step = 1.0 / (REVERB_XFADE * sr);
        for i in 0..n {
            let xl = l[i] as f64;
            let xr = r.as_ref().map_or(xl, |r| r[i] as f64);
            let d = self.pre.next(k).clamp(0.0, 0.3) * sr;
            self.pre_delay.write(0, xl);
            self.pre_delay.write(1, xr);
            let p = [self.pre_delay.read(0, d) as f32, self.pre_delay.read(1, d) as f32];
            self.pre_delay.advance();
            let mut y = match &mut self.conv {
                Some(c) => c.tick(p).map(|v| v as f64),
                None => [0.0; 2],
            };
            if let Some(o) = &mut self.old {
                // Linear über 40 ms: neue rein, alte raus (wie linearRampToValueAtTime)
                self.fade = (self.fade + step).min(1.0);
                let yo = o.tick(p);
                for c in 0..2 {
                    y[c] = y[c] * self.fade + yo[c] as f64 * (1.0 - self.fade);
                }
            }
            let (w, dr) = (self.wet.next(k), self.dry.next(k));
            for (c, v) in y.iter_mut().enumerate() {
                *v = self.high.tick(self.low.tick(*v, c), c) * w;
            }
            match &mut r {
                Some(r) => {
                    l[i] = (xl * dr + y[0]) as f32;
                    r[i] = (xr * dr + y[1]) as f32;
                }
                None => l[i] = (xl * dr + 0.5 * (y[0] + y[1])) as f32,
            }
        }
        if self.fade >= 1.0 && self.old.is_some() && self.spent.is_none() {
            self.spent = self.old.take();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::fxdsp::{FxDsp, FxKind, FxParams};
    use super::*;
    use base64::Engine;
    use std::collections::HashMap;

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        #[serde(rename = "type")]
        kind: String,
        params: HashMap<String, f64>,
        mono: bool,
        out_l: String,
        out_r: String,
    }

    #[derive(serde::Deserialize)]
    struct Ir {
        #[serde(rename = "type")]
        kind: f64,
        decay: f64,
        l: String,
        r: String,
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        sample_rate: f64,
        in_l: String,
        in_r: String,
        cases: Vec<Case>,
        irs: Vec<Ir>,
    }

    fn floats(b: &str) -> Vec<f32> {
        let bytes = base64::engine::general_purpose::STANDARD.decode(b).unwrap();
        bytes.chunks_exact(4).map(|c| f32::from_le_bytes(c.try_into().unwrap())).collect()
    }

    fn fixture() -> Fixture {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/space.json");
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    /// Impulsantworten wie reverbir.ts (Referenz aus scripts/space-fixture.ts)
    #[test]
    fn impulse_responses_match_web() {
        let fx = fixture();
        for ir in &fx.irs {
            let got = generate_ir(ir.kind, ir.decay, fx.sample_rate);
            for (g, w) in got.iter().zip([floats(&ir.l), floats(&ir.r)]) {
                assert_eq!(g.len(), w.len());
                let dev = g.iter().zip(&w).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
                println!("IR Typ {}: Abweichung {dev:e}", ir.kind);
                assert!(dev < 1e-6, "IR Typ {} weicht ab: {dev:e}", ir.kind);
            }
        }
    }

    /// Neue Impulsantwort: 40 ms überblenden, danach liegt die alte zum Freigeben bereit
    #[test]
    fn reverb_swaps_ir_with_crossfade() {
        let sr = 48_000.0;
        let mut v = ReverbDsp::new(sr);
        v.set(&[0.5, 0.0, 7000.0, 150.0, 100.0, 0.0]);
        v.prepare();
        v.reset();
        let mut l = vec![0.1f32; 128];
        v.process(&mut l, None, 128);
        v.set(&[0.8, 0.0, 7000.0, 150.0, 100.0, 1.0]);
        // Gleiche Antwort nochmal: wird gleich zurückgegeben
        let same = build_convolver(0.0, 0.5, sr);
        assert!(v.load(same).is_some());
        assert!(v.load(build_convolver(1.0, 0.8, sr)).is_none());
        assert!(v.old.is_some());
        for _ in 0..16 {
            v.process(&mut l, None, 128);
        }
        assert!(v.old.is_none());
        assert!(v.take_spent().is_some_and(|c| c.key == ir_key(0.0, 0.5)));
        assert_eq!(v.conv.as_ref().unwrap().key, ir_key(1.0, 0.8));
    }

    /// Rechenzeit: `cargo test --release --lib -- --ignored --nocapture reverb_cost`
    #[test]
    #[ignore]
    fn reverb_cost() {
        let sr = 48_000.0;
        for decay in [2.2, 8.0] {
            let mut v = ReverbDsp::new(sr);
            v.set(&[decay, 20.0, 7000.0, 150.0, 100.0, 0.0]);
            let t0 = std::time::Instant::now();
            v.prepare();
            let build = t0.elapsed();
            v.reset();
            let mut l = vec![0.1f32; 128];
            let mut r = vec![0.1f32; 128];
            let blocks = (10.0 * sr / 128.0) as usize;
            let t = std::time::Instant::now();
            let mut worst = std::time::Duration::ZERO;
            for _ in 0..blocks {
                let b = std::time::Instant::now();
                v.process(&mut l, Some(&mut r), 128);
                worst = worst.max(b.elapsed());
            }
            let pct = t.elapsed().as_secs_f64() / 10.0 * 100.0;
            println!("Hall {decay} s: {pct:.2} % eines Kerns, längster Block {worst:?} (Budget 2,67 ms), Aufbau {build:?}");
        }
    }

    /// Vergleich mit Chromium: gleiche Knoten, LFOs ab Phase 0
    #[test]
    fn close_to_chrome() {
        let fx = fixture();
        for c in &fx.cases {
            let kind = FxKind::parse(&c.kind).unwrap();
            let mut dsp = FxDsp::new(kind, fx.sample_rate);
            dsp.set(&FxParams::from_map(kind, &c.params));
            dsp.prepare();
            dsp.reset();
            let mut l = floats(&fx.in_l);
            // Mono-Eingang: das Rack gibt beiden Seiten dasselbe
            let mut r = if c.mono { l.clone() } else { floats(&fx.in_r) };
            let mut o = 0;
            while o < l.len() {
                let n = (l.len() - o).min(128);
                dsp.process(&mut l[o..o + n], Some(&mut r[o..o + n]), n);
                o += n;
            }
            let (wl, wr) = (floats(&c.out_l), floats(&c.out_r));
            let mut err = 0.0;
            let mut sig = 0.0;
            for (got, want) in [(&l, &wl), (&r, &wr)] {
                for i in 0..got.len() {
                    let d = (got[i] - want[i]) as f64;
                    err += d * d;
                    sig += (want[i] as f64).powi(2);
                }
            }
            let db = 10.0 * (err / sig).log10();
            println!("{}{} {:?}: Abweichung {db:.1} dB", c.kind, if c.mono { " mono" } else { "" }, c.params);
            assert!(db < -65.0, "{} weicht zu stark ab: {db:.1} dB", c.kind);
        }
    }
}
