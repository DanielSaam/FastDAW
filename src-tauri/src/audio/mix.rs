//! Echtzeit-Mischer: läuft im Audio-Callback. Hier wird nichts angelegt, freigegeben oder
//! gesperrt; alles, was wächst oder wegfällt, baut der Steuer-Thread vorher bzw. räumt es danach ab.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

/// Größter Block, den der Mischer am Stück rechnet (größere Puffer werden zerlegt)
pub const MAX_BLOCK: usize = 2048;

/// f32 als Atomic (Bitmuster in einem AtomicU32)
#[derive(Default)]
pub struct AtomicF32(AtomicU32);

impl AtomicF32 {
    pub fn new(v: f32) -> Self {
        Self(AtomicU32::new(v.to_bits()))
    }
    pub fn load(&self) -> f32 {
        f32::from_bits(self.0.load(Ordering::Relaxed))
    }
    pub fn store(&self, v: f32) {
        self.0.store(v.to_bits(), Ordering::Relaxed)
    }
}

/// Pegelanzeige eines Kanals: Spitze und Quadratsumme seit dem letzten Auslesen.
/// Schreibt nur der Audio-Thread, liest und leert nur der Steuer-Thread.
#[derive(Default)]
pub struct MeterSide {
    peak: AtomicU32,
    sum: AtomicF32,
    count: AtomicU32,
}

impl MeterSide {
    pub fn add(&self, samples: &[f32]) {
        let mut peak = 0f32;
        let mut sum = 0f32;
        for &s in samples {
            let a = s.abs();
            if a > peak {
                peak = a;
            }
            sum += s * s;
        }
        // Nichtnegative f32 lassen sich als Bitmuster vergleichen
        self.peak.fetch_max(peak.to_bits(), Ordering::Relaxed);
        self.sum.store(self.sum.load() + sum);
        self.count.fetch_add(samples.len() as u32, Ordering::Relaxed);
    }

    /// (Spitze, RMS) seit dem letzten Aufruf; danach beginnt die Messung neu
    pub fn take(&self) -> (f32, f32) {
        let peak = f32::from_bits(self.peak.swap(0, Ordering::Relaxed));
        let n = self.count.swap(0, Ordering::Relaxed);
        let sum = self.sum.load();
        self.sum.store(0.0);
        let rms = if n > 0 { (sum.max(0.0) / n as f32).sqrt() } else { 0.0 };
        (peak, rms)
    }
}

#[derive(Default)]
pub struct Meter {
    pub l: MeterSide,
    pub r: MeterSide,
}

/// Live-Werte einer Spur: der Steuer-Thread setzt sie direkt, ohne den Mix neu zu bauen
pub struct TrackParams {
    /// Fader samt Mute/Solo, linear
    pub gain: AtomicF32,
    /// Pan (Mono-Spur) bzw. Balance (Stereo-Spur), -1 … +1
    pub pan: AtomicF32,
    pub meter: Meter,
}

impl TrackParams {
    pub fn new(gain: f32, pan: f32) -> Self {
        Self {
            gain: AtomicF32::new(gain),
            pan: AtomicF32::new(pan),
            meter: Meter::default(),
        }
    }
}

/// Eine Aufnahme im Speicher, Kanäle getrennt
pub struct AudioBuf {
    pub channels: Vec<Vec<f32>>,
    pub frames: usize,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FadeShape {
    Lin,
    EqualPower,
    S,
}

impl FadeShape {
    pub fn parse(s: &str) -> Self {
        match s {
            "eqp" => Self::EqualPower,
            "s" => Self::S,
            _ => Self::Lin,
        }
    }
    /// Verstärkung bei x ∈ [0, 1] eines Fade-Ins (wie fadeCurve in src/fades.ts)
    #[inline]
    pub fn gain(self, x: f32) -> f32 {
        let v = x.clamp(0.0, 1.0);
        match self {
            Self::Lin => v,
            Self::EqualPower => (v * std::f32::consts::FRAC_PI_2).sin(),
            Self::S => 0.5 - 0.5 * (v * std::f32::consts::PI).cos(),
        }
    }
}

/// Ein Clip auf der Zeitleiste, alle Längen in Samples
pub struct ClipPlay {
    pub buf: Arc<AudioBuf>,
    /// Lage auf der Zeitleiste
    pub start: i64,
    /// Versatz in der Aufnahme
    pub offset: i64,
    pub len: i64,
    pub gain: f32,
    pub fade_in: i64,
    pub fade_out: i64,
    pub in_shape: FadeShape,
    pub out_shape: FadeShape,
}

pub struct TrackMix {
    pub params: Arc<TrackParams>,
    pub stereo: bool,
    /// nach start sortiert
    pub clips: Vec<ClipPlay>,
    /// Geglättete Pegel links/rechts (Fader × Pan) am Ende des letzten Blocks
    cur: [f32; 2],
}

impl TrackMix {
    pub fn new(params: Arc<TrackParams>, stereo: bool, mut clips: Vec<ClipPlay>) -> Self {
        clips.sort_by_key(|c| c.start);
        let cur = side_gains(params.gain.load(), params.pan.load(), stereo);
        Self { params, stereo, clips, cur }
    }
}

/// Pegel links/rechts aus Fader und Pan, wie audio/panner.ts (Mono: Constant Power -3 dB, Stereo: Balance)
pub fn side_gains(gain: f32, pan: f32, stereo: bool) -> [f32; 2] {
    let p = pan.clamp(-1.0, 1.0);
    if stereo {
        let bal = |side: f32| {
            let x = p * side;
            if x >= 0.0 {
                1.0
            } else {
                (-x * std::f32::consts::FRAC_PI_2).cos()
            }
        };
        [gain * bal(-1.0), gain * bal(1.0)]
    } else {
        let a = (p + 1.0) * std::f32::consts::FRAC_PI_4;
        [gain * a.cos(), gain * a.sin()]
    }
}

/// Alles, was der Audio-Thread zum Abspielen braucht. Wird als Ganzes ausgetauscht.
pub struct Mix {
    pub tracks: Vec<TrackMix>,
    scratch: [Vec<f32>; 2],
}

impl Mix {
    pub fn new(tracks: Vec<TrackMix>) -> Self {
        Self {
            tracks,
            scratch: [vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]],
        }
    }

    /// Übernimmt die geglätteten Pegel der Vorgänger-Mischung (gleiche Spur = gleiche Parameter),
    /// damit ein neuer Mix nicht mit einem Pegelsprung beginnt.
    pub fn inherit(&mut self, old: &Mix) {
        for t in &mut self.tracks {
            if let Some(o) = old.tracks.iter().find(|o| Arc::ptr_eq(&o.params, &t.params) && o.stereo == t.stereo) {
                t.cur = o.cur;
            }
        }
    }

    /// Mischt alle Spuren für die Zeitleisten-Samples [pos, pos + n) in out_l/out_r (addierend).
    /// playing = false: nur die Pegel nachführen, nichts abspielen.
    pub fn render(&mut self, pos: i64, n: usize, playing: bool, out_l: &mut [f32], out_r: &mut [f32]) {
        debug_assert!(n <= MAX_BLOCK);
        let [sl, sr] = &mut self.scratch;
        let sl = &mut sl[..n];
        let sr = &mut sr[..n];
        for t in &mut self.tracks {
            let target = side_gains(t.params.gain.load(), t.params.pan.load(), t.stereo);
            let from = t.cur;
            t.cur = target;
            let silent = from == [0.0, 0.0] && target == [0.0, 0.0];
            let mut any = false;
            if playing && !silent {
                sl.fill(0.0);
                sr.fill(0.0);
                for c in &t.clips {
                    if c.start >= pos + n as i64 {
                        break;
                    }
                    if c.start + c.len <= pos {
                        continue;
                    }
                    render_clip(c, pos, n, t.stereo, sl, sr);
                    any = true;
                }
            }
            if !any {
                t.params.meter.l.add(&[0.0]);
                if t.stereo {
                    t.params.meter.r.add(&[0.0]);
                }
                continue;
            }
            // Pegel über den Block rampen (kein Zippern beim Fader-Ziehen)
            let inv = 1.0 / n as f32;
            if t.stereo {
                for i in 0..n {
                    let k = (i + 1) as f32 * inv;
                    sl[i] *= from[0] + (target[0] - from[0]) * k;
                    sr[i] *= from[1] + (target[1] - from[1]) * k;
                }
                t.params.meter.l.add(sl);
                t.params.meter.r.add(sr);
                for i in 0..n {
                    out_l[i] += sl[i];
                    out_r[i] += sr[i];
                }
            } else {
                // Mono-Spur: Meter hinter dem Fader, vor dem Pan (wie im Browser)
                for i in 0..n {
                    let k = (i + 1) as f32 * inv;
                    let x = sl[i];
                    out_l[i] += x * (from[0] + (target[0] - from[0]) * k);
                    out_r[i] += x * (from[1] + (target[1] - from[1]) * k);
                }
                // Meter: Pegel nach Fader (Pan-Gesetz herausgerechnet: Mitte = Fader)
                let fader = t.params.gain.load();
                for v in sl.iter_mut() {
                    *v *= fader;
                }
                t.params.meter.l.add(sl);
            }
        }
    }
}

/// Einen Clip in den Block rendern (mono-Spur: nur sl; Stereo-Spur: sl/sr)
fn render_clip(c: &ClipPlay, pos: i64, n: usize, stereo: bool, sl: &mut [f32], sr: &mut [f32]) {
    let first = (c.start - pos).max(0) as usize;
    let last = ((c.start + c.len - pos).min(n as i64)) as usize;
    let buf = &c.buf;
    let ch_l = &buf.channels[0];
    let ch_r = buf.channels.get(1).unwrap_or(ch_l);
    let two = buf.channels.len() > 1;
    for i in first..last {
        let local = pos + i as i64 - c.start;
        let idx = c.offset + local;
        if idx < 0 || idx as usize >= buf.frames {
            continue;
        }
        let idx = idx as usize;
        let mut g = c.gain;
        if local < c.fade_in {
            g *= c.in_shape.gain(local as f32 / c.fade_in as f32);
        }
        let rest = c.len - local;
        if rest < c.fade_out {
            g *= c.out_shape.gain(rest as f32 / c.fade_out as f32);
        }
        if stereo {
            sl[i] += ch_l[idx] * g;
            sr[i] += ch_r[idx] * g;
        } else if two {
            // Stereo-Aufnahme auf Mono-Spur: herunter mischen wie Web Audio ("speakers")
            sl[i] += 0.5 * (ch_l[idx] + ch_r[idx]) * g;
        } else {
            sl[i] += ch_l[idx] * g;
        }
    }
}

/// Metronom-Klick als kurzer Rechteck-Ton mit Abklingen, wie AudioEngine.click im Browser
pub struct Click {
    phase: f32,
    freq: f32,
    left: usize,
    total: usize,
    amp: f32,
}

impl Click {
    pub const fn idle() -> Self {
        Self {
            phase: 0.0,
            freq: 0.0,
            left: 0,
            total: 1,
            amp: 0.0,
        }
    }

    pub fn trigger(&mut self, accent: bool, sr: f32) {
        self.freq = if accent { 1760.0 } else { 1175.0 } / sr;
        self.amp = if accent { 0.9 } else { 0.6 } * 0.5;
        self.total = (sr * 0.05) as usize;
        self.left = self.total;
        self.phase = 0.0;
    }

    #[inline]
    pub fn next(&mut self) -> f32 {
        if self.left == 0 {
            return 0.0;
        }
        let t = 1.0 - self.left as f32 / self.total as f32;
        // exponentiell von amp auf 0,001 in 50 ms
        let env = self.amp * (0.001f32 / self.amp).powf(t);
        self.left -= 1;
        self.phase = (self.phase + self.freq).fract();
        if self.phase < 0.5 {
            env
        } else {
            -env
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buf(v: Vec<f32>) -> Arc<AudioBuf> {
        let frames = v.len();
        Arc::new(AudioBuf { channels: vec![v], frames })
    }

    fn clip(b: Arc<AudioBuf>, start: i64, len: i64) -> ClipPlay {
        ClipPlay {
            buf: b,
            start,
            offset: 0,
            len,
            gain: 1.0,
            fade_in: 0,
            fade_out: 0,
            in_shape: FadeShape::Lin,
            out_shape: FadeShape::Lin,
        }
    }

    #[test]
    fn pan_law_center_is_minus_3db() {
        let [l, r] = side_gains(1.0, 0.0, false);
        assert!((l - 0.70710677).abs() < 1e-6 && (r - 0.70710677).abs() < 1e-6);
        let [l, r] = side_gains(1.0, 0.0, true);
        assert_eq!([l, r], [1.0, 1.0]);
        let [l, r] = side_gains(1.0, 1.0, true);
        assert!(l.abs() < 1e-6 && r == 1.0);
    }

    #[test]
    fn plays_clip_at_its_position() {
        let p = Arc::new(TrackParams::new(1.0, 1.0));
        let t = TrackMix::new(p, false, vec![clip(buf(vec![1.0; 100]), 10, 100)]);
        let mut m = Mix::new(vec![t]);
        let mut l = vec![0.0; 64];
        let mut r = vec![0.0; 64];
        m.render(0, 64, true, &mut l, &mut r);
        assert_eq!(r[9], 0.0);
        assert!((r[10] - 1.0).abs() < 1e-6);
        assert!(l[20].abs() < 1e-6, "ganz rechts gepannt");
    }

    #[test]
    fn fades_follow_shape() {
        let p = Arc::new(TrackParams::new(1.0, 1.0));
        let mut c = clip(buf(vec![1.0; 100]), 0, 100);
        c.fade_in = 10;
        c.fade_out = 10;
        let t = TrackMix::new(p, false, vec![c]);
        let mut m = Mix::new(vec![t]);
        let mut l = vec![0.0; 100];
        let mut r = vec![0.0; 100];
        m.render(0, 100, true, &mut l, &mut r);
        assert_eq!(r[0], 0.0);
        assert!((r[5] - 0.5).abs() < 1e-6);
        assert!((r[50] - 1.0).abs() < 1e-6);
        assert!((r[95] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn stopped_mix_is_silent_and_meters_reset() {
        let p = Arc::new(TrackParams::new(1.0, 0.0));
        let t = TrackMix::new(p.clone(), false, vec![clip(buf(vec![1.0; 100]), 0, 100)]);
        let mut m = Mix::new(vec![t]);
        let mut l = vec![0.0; 32];
        let mut r = vec![0.0; 32];
        m.render(0, 32, false, &mut l, &mut r);
        assert!(l.iter().all(|&x| x == 0.0));
        assert_eq!(p.meter.l.take().0, 0.0);
    }

    #[test]
    fn meter_reports_peak_and_rms() {
        let m = MeterSide::default();
        m.add(&[0.5, -1.0, 0.5, 0.0]);
        let (peak, rms) = m.take();
        assert_eq!(peak, 1.0);
        assert!((rms - (1.5f32 / 4.0).sqrt()).abs() < 1e-6);
        assert_eq!(m.take(), (0.0, 0.0));
    }
}
