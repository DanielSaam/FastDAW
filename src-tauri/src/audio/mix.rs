//! Echtzeit-Mischer: läuft im Audio-Callback. Hier wird nichts angelegt, freigegeben oder
//! gesperrt; alles, was wächst oder wegfällt, baut der Steuer-Thread vorher bzw. räumt es danach ab.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::Arc;

use super::color::Delay;
use super::conv::Convolver;
use super::fxdsp::FxParams;
use super::instr::Instrument;
use super::koloss::{KolossLive, KolossParams};
use super::rack::Rack;
use super::strip::{StripDsp, StripSettings};

/// Größter Block, den der Mischer am Stück rechnet (größere Puffer werden zerlegt)
pub const MAX_BLOCK: usize = 2048;
/// AUX-Wege (Send A/B, zwei Returns), wie AUX_COUNT in auxsend.ts
pub const AUX_COUNT: usize = 2;
/// Nach dem Stoppen klingen Racks höchstens so lange aus (s), wie MAX_TAIL in auxsend.ts
const RING_MAX_S: f64 = 12.0;
/// So lange still, dann gilt ein Rack als ausgeklungen (s)
const QUIET_S: f64 = 0.3;
const QUIET_LEVEL: f32 = 1e-6;

/// Mithören (TrackParams::monitor): aus
pub const MON_OFF: u8 = 0;
/// Auto Input wie in Pro Tools: Eingang im Stillstand und während der Aufnahme (im Punch-Bereich),
/// beim reinen Abspielen die Clips der Spur
pub const MON_AUTO: u8 = 1;
/// Nur Eingang: die Spur spielt keine Clips, man hört immer den Eingang
pub const MON_INPUT: u8 = 2;

/// Eingang zum Mithören für einen Block: links/rechts (Mono-Eingang liegt auf beiden Seiten)
pub struct LiveInput<'a> {
    pub l: &'a [f32],
    pub r: &'a [f32],
    /// Hören Spuren mit MON_AUTO gerade den Eingang (Stillstand oder Aufnahme im Punch-Bereich)?
    pub auto: bool,
}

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
    /// Fader der Routing-Ordner, durch die die Spur läuft (wirkt nach Meter und Sends)
    pub bus: AtomicF32,
    /// Send A/B, linear (0 = zu); PRE: vor dem Fader abgegriffen (schon mit Mute/Solo verrechnet)
    pub sends: [AtomicF32; AUX_COUNT],
    pub pre: [AtomicBool; AUX_COUNT],
    /// Nur Returns: bekommt Signal (sonst ist der Eingang abgezogen, das Rack klingt nur aus)
    pub active: AtomicBool,
    /// Pan (Mono-Spur) bzw. Balance (Stereo-Spur), -1 … +1
    pub pan: AtomicF32,
    pub meter: Meter,
    /// Größte Pegelreduktion des Kanal-Kompressors (dB) seit dem letzten Auslesen
    gr: AtomicU32,
    /// Mithören über den Kanalzug: MON_OFF, MON_AUTO oder MON_INPUT (nur die scharfe Spur)
    pub monitor: AtomicU8,
    /// Fester Schlüssel der Spur für Befehle an den Audio-Thread (Kanalzug-Einstellungen)
    pub key: u32,
}

impl TrackParams {
    pub fn new(gain: f32, pan: f32, key: u32) -> Self {
        Self {
            gain: AtomicF32::new(gain),
            bus: AtomicF32::new(1.0),
            sends: Default::default(),
            pre: Default::default(),
            active: AtomicBool::new(false),
            pan: AtomicF32::new(pan),
            meter: Meter::default(),
            gr: AtomicU32::new(0),
            monitor: AtomicU8::new(MON_OFF),
            key,
        }
    }

    /// Pegelreduktion seit dem letzten Aufruf (dB)
    pub fn take_reduction(&self) -> f32 {
        f32::from_bits(self.gr.swap(0, Ordering::Relaxed))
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
    /// Geglättete Pegel am Ende des letzten Blocks: links/rechts (Fader × Pan), Fader, Routing-Ordner
    cur: [f32; 4],
    /// Geglättete Send-Pegel
    send_cur: [f32; AUX_COUNT],
    /// Anteil des Eingangs am Ende des letzten Blocks (0 = Clips, 1 = Eingang)
    mon_cur: f32,
    /// Return-Kanal: liest diese AUX-Schiene statt Clips
    pub ret: Option<usize>,
    /// Routing-Ordner (Bus): liest diese Bus-Schiene, auf der seine Spuren landen
    pub bus_in: Option<usize>,
    /// Ausgang: Bus-Schiene eines Routing-Ordners, None = Summe
    pub out: Option<usize>,
    /// Ausklingen nach dem Stoppen: verbleibende und schon stille Samples
    ring: usize,
    quiet: usize,
    ring_max: usize,
    quiet_max: usize,
    /// EQ und Kompressor (vor dem Fader, wie im Browser)
    strip: Box<StripDsp>,
    strip_settings: StripSettings,
    /// FX-Rack hinter EQ/Kompressor, vor dem Fader (None nur kurz beim Übernehmen)
    rack: Option<Box<Rack>>,
    /// Laufzeitausgleich (PDC): wartet, bis die Spur mit der langsamsten gleichzieht
    pdc: Option<Box<Delay>>,
    /// Bounce vor dem Fader: Ausgang direkt hinter dem Rack (beide Seiten voll), ohne Sends
    pub direct: bool,
    /// Instrument-Plugin (VST3/CLAP): erzeugt den Klang der Spur aus Noten statt aus Clips
    pub inst: Option<Box<Instrument>>,
    /// Eingebauter KOLOSS: live gespielte Tasten (die Clips sind schon gerechnet und spielen normal)
    pub koloss: Option<Box<KolossLive>>,
}

impl TrackMix {
    pub fn new(params: Arc<TrackParams>, stereo: bool, mut clips: Vec<ClipPlay>, sr: f64, strip: StripSettings, rack: Box<Rack>) -> Self {
        clips.sort_by_key(|c| c.start);
        let g = params.gain.load();
        let [l, r] = side_gains(g, params.pan.load(), stereo);
        let cur = [l, r, g, params.bus.load()];
        let send_cur = std::array::from_fn(|j| params.sends[j].load());
        let mut dsp = Box::new(StripDsp::new(sr));
        dsp.set(&strip);
        Self {
            params,
            stereo,
            clips,
            cur,
            send_cur,
            mon_cur: 0.0,
            ret: None,
            bus_in: None,
            out: None,
            ring: 0,
            quiet: 0,
            ring_max: (RING_MAX_S * sr) as usize,
            quiet_max: (QUIET_S * sr) as usize,
            strip: dsp,
            strip_settings: strip,
            rack: Some(rack),
            pdc: None,
            direct: false,
            inst: None,
            koloss: None,
        }
    }

    /// Eingebauter KOLOSS für das Live-Spiel
    pub fn with_koloss(mut self, k: Option<KolossLive>) -> Self {
        self.koloss = k.map(Box::new);
        self
    }

    /// Instrument-Plugin statt Clips
    pub fn with_instrument(mut self, inst: Option<Instrument>) -> Self {
        self.inst = inst.map(Box::new);
        self
    }

    /// Return-Kanal: Eingang ist die AUX-Schiene `index`
    pub fn into_return(mut self, index: usize) -> Self {
        self.ret = Some(index);
        self
    }

    /// Routing-Ordner: Eingang ist die Bus-Schiene `index` (dort landen die Spuren des Ordners)
    pub fn into_bus(mut self, index: usize) -> Self {
        self.bus_in = Some(index);
        self
    }

    /// Ausgang in die Bus-Schiene `index` statt auf die Summe (Spur in einem Routing-Ordner)
    pub fn routed_to(mut self, index: Option<usize>) -> Self {
        self.out = index;
        self
    }

    /// Kanalzug sofort im Zielzustand (Offline-Rendern)
    pub fn snapped(mut self) -> Self {
        self.strip.snap();
        self
    }

    /// Bounce vor dem Fader: Ausgang voll auf beiden Seiten, keine Sends
    pub fn into_direct(mut self) -> Self {
        self.direct = true;
        self.cur = [1.0; 4];
        self.send_cur = [0.0; AUX_COUNT];
        self
    }

    /// Laufzeitausgleich in Samples (0 = keiner)
    pub fn with_pdc(mut self, frames: usize) -> Self {
        self.pdc = (frames > 0).then(|| Box::new(Delay::new(frames)));
        self
    }

    /// Neue Kanalzug-Einstellungen (Regler bewegt): gleitet wie im Browser
    pub fn set_strip(&mut self, s: &StripSettings) {
        self.strip_settings = *s;
        self.strip.set(s);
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
    /// Spuren, dann die Routing-Ordner (innere vor äußeren), danach die Returns: jeder Kanal liest,
    /// was die Kanäle vor ihm auf seine Bus- bzw. AUX-Schiene geschickt haben
    pub tracks: Vec<TrackMix>,
    scratch: [Vec<f32>; 2],
    aux: [[Vec<f32>; 2]; AUX_COUNT],
    /// Bus-Schienen der Routing-Ordner und ob im Block etwas darauf gelandet ist
    buses: Vec<[Vec<f32>; 2]>,
    bus_fed: Vec<bool>,
    /// Längste Laufzeit aller Spuren (Samples): um so viel ist alles später zu hören
    pub latency: i64,
}

impl Mix {
    pub fn new(tracks: Vec<TrackMix>) -> Self {
        let nb = tracks.iter().filter_map(|t| t.bus_in.max(t.out)).map(|j| j + 1).max().unwrap_or(0);
        Self {
            tracks,
            scratch: [vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]],
            aux: std::array::from_fn(|_| [vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]]),
            buses: (0..nb).map(|_| [vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]]).collect(),
            bus_fed: vec![false; nb],
            latency: 0,
        }
    }

    /// Übernimmt die geglätteten Pegel der Vorgänger-Mischung (gleiche Spur = gleiche Parameter),
    /// damit ein neuer Mix nicht mit einem Pegelsprung beginnt.
    /// Auch der Kanalzug wird übernommen (Filter- und Kompressor-Zustand), sonst knackt es.
    pub fn inherit(&mut self, old: &mut Mix) {
        for t in &mut self.tracks {
            // Instrument: Stand der Noten (was klingt, wo die Wiedergabe steht) übernehmen
            if let Some(i) = &mut t.inst {
                if let Some(oi) = old.tracks.iter().find(|o| Arc::ptr_eq(&o.params, &t.params)).and_then(|o| o.inst.as_ref()) {
                    if Arc::ptr_eq(&i.plug, &oi.plug) {
                        i.seq.inherit(&oi.seq);
                    }
                }
            }
            // KOLOSS: klingende Stimmen und Effekt-Ausklang laufen im neuen Mix weiter
            if let Some(k) = &mut t.koloss {
                if let Some(ok) = old
                    .tracks
                    .iter_mut()
                    .find(|o| Arc::ptr_eq(&o.params, &t.params))
                    .and_then(|o| o.koloss.as_mut())
                {
                    k.inherit(ok);
                }
            }
            if let Some(o) = old.tracks.iter_mut().find(|o| Arc::ptr_eq(&o.params, &t.params) && o.stereo == t.stereo) {
                t.cur = o.cur;
                t.send_cur = o.send_cur;
                t.mon_cur = o.mon_cur;
                t.ring = o.ring;
                t.quiet = o.quiet;
                std::mem::swap(&mut t.strip, &mut o.strip);
                let s = t.strip_settings;
                t.strip.set(&s);
                // Laufendes Rack behalten, das neu gebaute wie eine Rack-Änderung übernehmen
                if t.pdc.as_ref().map(|d| d.len()) == o.pdc.as_ref().map(|d| d.len()) {
                    std::mem::swap(&mut t.pdc, &mut o.pdc);
                }
                std::mem::swap(&mut t.rack, &mut o.rack);
                if let (Some(live), Some(fresh)) = (&mut t.rack, o.rack.take()) {
                    live.replace(fresh);
                }
            }
        }
    }

    /// Live gespielte Taste an das Instrument einer Spur (vel 0 = loslassen)
    pub fn note(&mut self, key: u32, pitch: u8, vel: u8) {
        let Some(t) = self.tracks.iter_mut().find(|t| t.params.key == key) else {
            return;
        };
        if let Some(i) = t.inst.as_mut() {
            i.seq.live(pitch, vel);
        } else if let Some(k) = t.koloss.as_mut() {
            k.note(pitch, vel);
        }
    }

    /// Neue KOLOSS-Einstellungen einer Spur; gibt die alten zum Entsorgen zurück
    pub fn set_koloss(&mut self, key: u32, p: Box<KolossParams>, bpm: f64) -> Option<Box<KolossParams>> {
        match self.tracks.iter_mut().find(|t| t.params.key == key).and_then(|t| t.koloss.as_mut()) {
            Some(k) => Some(k.set(p, bpm)),
            None => Some(p),
        }
    }

    /// Kanalzug einer Spur einstellen (Schlüssel aus TrackParams)
    pub fn set_strip(&mut self, key: u32, s: &StripSettings) {
        if let Some(t) = self.tracks.iter_mut().find(|t| t.params.key == key) {
            t.set_strip(s);
        }
    }

    /// Neues Rack einer Spur (andere Module oder Reihenfolge). Gibt es zurück, wenn die Spur fehlt.
    pub fn set_rack(&mut self, key: u32, rack: Box<Rack>) -> Option<Box<Rack>> {
        match self.tracks.iter_mut().find(|t| t.params.key == key).and_then(|t| t.rack.as_mut()) {
            Some(live) => {
                live.replace(rack);
                None
            }
            None => Some(rack),
        }
    }

    /// IN und Reglerwerte eines Moduls
    pub fn set_unit(&mut self, key: u32, unit: u64, on: bool, params: Option<FxParams>) {
        if let Some(r) = self.tracks.iter_mut().find(|t| t.params.key == key).and_then(|t| t.rack.as_mut()) {
            r.set_unit(unit, on, params);
        }
    }

    /// Neue Faltung (Hall) für ein Modul; gibt zurück, was freizugeben ist
    pub fn load_ir(&mut self, key: u32, unit: u64, conv: Box<Convolver>) -> Option<Box<Convolver>> {
        match self.tracks.iter_mut().find(|t| t.params.key == key).and_then(|t| t.rack.as_mut()) {
            Some(r) => r.load_ir(unit, conv),
            None => Some(conv),
        }
    }

    /// Ausgeblendete Faltungen einsammeln
    pub fn take_spent(&mut self) -> Option<Box<Convolver>> {
        self.tracks.iter_mut().find_map(|t| t.rack.as_mut().and_then(|r| r.take_spent()))
    }

    /// Abgelöste Racks einsammeln, damit der Steuer-Thread sie freigibt
    pub fn take_retired(&mut self) -> Option<Box<Rack>> {
        self.tracks.iter_mut().find_map(|t| t.rack.as_mut().and_then(|r| r.take_retired()))
    }

    /// Mischt alle Spuren für die Zeitleisten-Samples [pos, pos + n) in out_l/out_r (addierend).
    /// playing = false: nichts abspielen, Racks (Hall, Echo) klingen aber aus wie im Browser.
    /// input: Eingang zum Mithören; Spuren mit TrackParams::monitor nehmen ihn durch ihren ganzen
    /// Kanalzug (EQ, Kompressor, Rack, Sends, Fader), am Laufzeitausgleich vorbei.
    pub fn render(&mut self, pos: i64, n: usize, playing: bool, input: Option<LiveInput>, out_l: &mut [f32], out_r: &mut [f32]) {
        debug_assert!(n <= MAX_BLOCK);
        let wants_input = |t: &TrackMix| {
            input.as_ref().is_some_and(|inp| {
                t.ret.is_none()
                    && t.bus_in.is_none()
                    && match t.params.monitor.load(Ordering::Relaxed) {
                        MON_INPUT => true,
                        MON_AUTO => inp.auto,
                        _ => false,
                    }
            })
        };
        // Hört eine Spur gerade den Eingang, laufen Returns auch im Stillstand (Hall beim Einsingen)
        let any_live = self.tracks.iter().any(|t| t.mon_cur > 0.0 || wants_input(t));
        let [sl, sr] = &mut self.scratch;
        let sl = &mut sl[..n];
        let sr = &mut sr[..n];
        for bus in self.aux.iter_mut().chain(self.buses.iter_mut()) {
            bus[0][..n].fill(0.0);
            bus[1][..n].fill(0.0);
        }
        self.bus_fed.fill(false);
        for t in &mut self.tracks {
            let mon_to = if wants_input(t) { 1.0 } else { 0.0 };
            let mon_from = t.mon_cur;
            t.mon_cur = mon_to;
            let live = mon_from > 0.0 || mon_to > 0.0;
            let p = &t.params;
            let (target, send_to) = if t.direct {
                ([1.0; 4], [0.0; AUX_COUNT])
            } else {
                let g = p.gain.load();
                let [gl, gr] = side_gains(g, p.pan.load(), t.stereo);
                ([gl, gr, g, p.bus.load()], std::array::from_fn(|j| p.sends[j].load()))
            };
            let pre: [bool; AUX_COUNT] = std::array::from_fn(|j| p.pre[j].load(Ordering::Relaxed));
            let (from, send_from) = (t.cur, t.send_cur);
            t.cur = target;
            t.send_cur = send_to;
            let silent = from[..2] == [0.0, 0.0] && target[..2] == [0.0, 0.0] && send_from.iter().chain(&send_to).all(|v| *v == 0.0);
            let has_rack = t.rack.as_ref().is_some_and(|r| !r.is_empty());
            // Rechnet die Spur? Beim Abspielen ja (Returns nur mit Signal), sonst nur zum Ausklingen.
            // Routing-Ordner rechnen, sobald eine ihrer Spuren etwas schickt (auch deren Ausklang).
            // Instrumente rechnen immer (live gespielte Tasten, Ausklang nach dem Stoppen)
            let feeding = live
                || t.inst.is_some()
                || t.koloss.as_ref().is_some_and(|k| k.sounding())
                || match (t.bus_in, t.ret) {
                    (Some(j), _) => self.bus_fed[j],
                    (None, Some(_)) => (playing || any_live) && p.active.load(Ordering::Relaxed),
                    (None, None) => playing,
                };
            if feeding {
                t.ring = if has_rack { t.ring_max } else { 0 };
                t.quiet = 0;
            }
            if silent || (!feeding && t.ring == 0) {
                if let Some(r) = &mut t.rack {
                    r.settle();
                    r.idle(n);
                }
                t.params.meter.l.add(&[0.0]);
                if t.stereo {
                    t.params.meter.r.add(&[0.0]);
                }
                continue;
            }
            sl.fill(0.0);
            sr.fill(0.0);
            if feeding {
                match (t.ret, t.bus_in) {
                    (Some(j), _) => {
                        sl.copy_from_slice(&self.aux[j][0][..n]);
                        sr.copy_from_slice(&self.aux[j][1][..n]);
                    }
                    (None, Some(j)) => {
                        let [bl, br] = &self.buses[j];
                        if t.stereo {
                            sl.copy_from_slice(&bl[..n]);
                            sr.copy_from_slice(&br[..n]);
                        } else {
                            // Mono-Eingang wie channelInput im Browser ("speakers"): Mitte
                            for i in 0..n {
                                sl[i] = 0.5 * (bl[i] + br[i]);
                            }
                        }
                    }
                    (None, None) if t.inst.is_some() => {
                        let i = t.inst.as_mut().unwrap();
                        i.render(pos, n, playing, sl, sr);
                        if !t.stereo {
                            // Mono-Spur: Mitte des Instruments
                            for k in 0..n {
                                sl[k] = 0.5 * (sl[k] + sr[k]);
                            }
                        }
                    }
                    (None, None) => {
                        if playing && (mon_from < 1.0 || mon_to < 1.0) {
                            for c in &t.clips {
                                if c.start >= pos + n as i64 {
                                    break;
                                }
                                if c.start + c.len <= pos {
                                    continue;
                                }
                                render_clip(c, pos, n, t.stereo, sl, sr);
                            }
                        }
                        // Mithören: Eingang statt der Clips (über den Block übergeblendet)
                        if let (true, Some(inp)) = (live, &input) {
                            let inv = 1.0 / n as f32;
                            for i in 0..n {
                                let k = mon_from + (mon_to - mon_from) * (i + 1) as f32 * inv;
                                sl[i] = sl[i] * (1.0 - k) + inp.l[i] * k;
                                if t.stereo {
                                    sr[i] = sr[i] * (1.0 - k) + inp.r[i] * k;
                                }
                            }
                        }
                    }
                }
            }
            // KOLOSS live: zu den Clips dazu
            if let Some(k) = t.koloss.as_mut().filter(|k| k.sounding()) {
                k.add_to(sl, sr, n, t.stereo);
            }
            // EQ und Kompressor vor dem Fader (rechnen nur, wenn sie wirken oder überblenden)
            t.strip.reduction = 0.0;
            if t.stereo {
                t.strip.process(sl, Some(sr), n);
            } else {
                t.strip.process(sl, None, n);
            }
            t.params.gr.fetch_max(t.strip.reduction.max(0.0).to_bits(), Ordering::Relaxed);
            // Mono-Spur mit CHORUS oder Hall im Rack: ab da stereo
            let mut wide = t.stereo;
            if let Some(r) = t.rack.as_mut().filter(|r| !r.is_empty()) {
                wide = r.process(sl, sr, t.stereo, n);
            }
            if let Some(d) = &mut t.pdc {
                // Mithören geht am Ausgleich vorbei (so wenig Verzögerung wie möglich); die Leitung
                // läuft trotzdem weiter, damit der Wechsel zurück zu den Clips sauber überblendet
                let inv = 1.0 / n as f32;
                for i in 0..n {
                    let y = d.tick([sl[i] as f64, sr[i] as f64]);
                    let k = if live { mon_from + (mon_to - mon_from) * (i + 1) as f32 * inv } else { 0.0 };
                    sl[i] = sl[i] * k + y[0] as f32 * (1.0 - k);
                    sr[i] = sr[i] * k + y[1] as f32 * (1.0 - k);
                }
            }
            if !feeding {
                // Ausklingen: still genug (oder zu lange), dann Rack leeren und ruhen
                let peak = sl.iter().chain(sr.iter()).fold(0f32, |m, v| m.max(v.abs()));
                t.quiet = if peak < QUIET_LEVEL { t.quiet + n } else { 0 };
                t.ring = t.ring.saturating_sub(n);
                if t.quiet >= t.quiet_max {
                    t.ring = 0;
                }
                if t.ring == 0 {
                    if let Some(r) = &mut t.rack {
                        r.clear();
                    }
                }
            }
            // Pegel über den Block rampen (kein Zippern beim Fader-Ziehen)
            let inv = 1.0 / n as f32;
            let ramp = |a: f32, b: f32, k: f32| a + (b - a) * k;
            let sends_on = if t.ret.is_some() { 0 } else { AUX_COUNT };
            let [aux0, aux1] = &mut self.aux;
            let mut aux = [aux0, aux1];
            // Ausgang: Bus-Schiene des Routing-Ordners oder die Summe
            let (dst_l, dst_r): (&mut [f32], &mut [f32]) = match t.out {
                Some(k) => {
                    self.bus_fed[k] = true;
                    let [bl, br] = &mut self.buses[k];
                    (&mut bl[..n], &mut br[..n])
                }
                None => (&mut out_l[..n], &mut out_r[..n]),
            };
            for i in 0..n {
                let k = (i + 1) as f32 * inv;
                let xl = sl[i];
                let xr = if wide { sr[i] } else { xl };
                let pl = xl * ramp(from[0], target[0], k);
                let pr = xr * ramp(from[1], target[1], k);
                for (j, bus) in aux.iter_mut().enumerate().take(sends_on) {
                    let sg = ramp(send_from[j], send_to[j], k);
                    if sg == 0.0 {
                        continue;
                    }
                    // PRE: vor dem Fader (Mono liegt auf beiden Seiten), POST: hinter Fader und Pan
                    let (a, b) = if pre[j] { (xl, xr) } else { (pl, pr) };
                    bus[0][i] += a * sg;
                    bus[1][i] += b * sg;
                }
                let bg = ramp(from[3], target[3], k);
                dst_l[i] += pl * bg;
                dst_r[i] += pr * bg;
                // Meter hinter dem Fader, vor den Routing-Ordnern. Stereo: hinter der Balance;
                // Mono: vor dem Pan (Pan-Gesetz herausgerechnet), stereo gewordene Mono-Spur: Mitte
                if t.stereo {
                    sl[i] = pl;
                    sr[i] = pr;
                } else {
                    sl[i] = 0.5 * (xl + xr) * ramp(from[2], target[2], k);
                }
            }
            t.params.meter.l.add(sl);
            if t.stereo {
                t.params.meter.r.add(sr);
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
    use std::collections::HashMap;

    fn no_rack() -> Box<Rack> {
        Box::new(Rack::new(&[], 48_000.0, &mut HashMap::new()))
    }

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

    fn ret(key: u32, gain: f32) -> (Arc<TrackParams>, TrackMix) {
        let p = Arc::new(TrackParams::new(gain, 0.0, key));
        p.active.store(true, Ordering::Relaxed);
        let t = TrackMix::new(p.clone(), true, vec![], 48_000.0, StripSettings::default(), no_rack()).into_return(0);
        (p, t)
    }

    /// PRE-Send greift vor dem Fader ab (Mono auf beiden Seiten), POST hinter Fader und Pan
    #[test]
    fn sends_feed_return() {
        let p = Arc::new(TrackParams::new(0.0, 0.0, 1));
        p.sends[0].store(1.0);
        p.pre[0].store(true, Ordering::Relaxed);
        let t = TrackMix::new(
            p.clone(),
            false,
            vec![clip(buf(vec![1.0; 4096]), 0, 4096)],
            48_000.0,
            StripSettings::default(),
            no_rack(),
        );
        let (rp, r) = ret(2, 0.5);
        let mut m = Mix::new(vec![t, r]);
        let (mut l, mut rr) = (vec![0.0; 64], vec![0.0; 64]);
        m.render(0, 64, true, None, &mut l, &mut rr);
        assert!(
            (l[63] - 0.5).abs() < 1e-6 && (rr[63] - 0.5).abs() < 1e-6,
            "PRE bei Fader zu: {} {}",
            l[63],
            rr[63]
        );
        // POST, Fader auf, ganz rechts: Return bekommt nur rechts
        p.pre[0].store(false, Ordering::Relaxed);
        p.gain.store(1.0);
        p.pan.store(1.0);
        rp.gain.store(1.0);
        for b in 1..3 {
            l.fill(0.0);
            rr.fill(0.0);
            m.render(b * 64, 64, true, None, &mut l, &mut rr);
        }
        // Spur rechts (1) + Return rechts (1), links nichts
        assert!(l[63].abs() < 1e-6, "{}", l[63]);
        assert!((rr[63] - 2.0).abs() < 1e-5, "{}", rr[63]);
        // Return ohne Signal: Eingang zu
        rp.active.store(false, Ordering::Relaxed);
        l.fill(0.0);
        rr.fill(0.0);
        m.render(192, 64, true, None, &mut l, &mut rr);
        assert!((rr[63] - 1.0).abs() < 1e-5, "{}", rr[63]);
    }

    /// Nach dem Stoppen klingt das Echo aus, danach ist das Rack leer
    #[test]
    fn rack_rings_out_after_stop() {
        use super::super::rack::FxUnitSpec;
        let echo = FxUnitSpec {
            id: "e".into(),
            kind: "echo".into(),
            on: true,
            params: [("time", 20.0), ("feedback", 0.0), ("wow", 0.0), ("mix", 100.0)]
                .iter()
                .map(|(k, v)| (k.to_string(), *v))
                .collect(),
            plugin: None,
            plug: None,
        };
        let rack = Box::new(Rack::new(&[echo], 48_000.0, &mut HashMap::new()));
        let p = Arc::new(TrackParams::new(1.0, 0.0, 1));
        let t = TrackMix::new(p, true, vec![clip(buf(vec![0.5; 512]), 0, 512)], 48_000.0, StripSettings::default(), rack);
        let mut m = Mix::new(vec![t]);
        let (mut l, mut r) = (vec![0.0; 512], vec![0.0; 512]);
        m.render(0, 512, true, None, &mut l, &mut r);
        // Stopp: das Echo (20 ms = 960 Samples) kommt trotzdem
        let mut heard = 0f32;
        for _ in 0..4 {
            l.fill(0.0);
            r.fill(0.0);
            m.render(0, 512, false, None, &mut l, &mut r);
            heard = heard.max(l.iter().fold(0.0, |a, v| a.max(v.abs())));
        }
        assert!(heard > 0.1, "kein Ausklang: {heard}");
        for _ in 0..200 {
            m.render(0, 512, false, None, &mut l, &mut r);
        }
        assert_eq!(m.tracks[0].ring, 0);
    }

    /// Routing-Ordner: Spuren spielen in den Bus, dessen Fader und Pan wirken danach; innerer
    /// Ordner im äußeren; gestoppt bleibt alles still
    #[test]
    fn folder_bus_sums_its_tracks() {
        let track = |key, out| {
            let p = Arc::new(TrackParams::new(1.0, 0.0, key));
            TrackMix::new(
                p,
                false,
                vec![clip(buf(vec![1.0; 4096]), 0, 4096)],
                48_000.0,
                StripSettings::default(),
                no_rack(),
            )
            .routed_to(out)
        };
        let bus = |key, gain, pan, j, out| {
            let p = Arc::new(TrackParams::new(gain, pan, key));
            let t = TrackMix::new(p.clone(), true, vec![], 48_000.0, StripSettings::default(), no_rack())
                .into_bus(j)
                .routed_to(out);
            (p, t)
        };
        // Spur 1 im inneren Ordner (Bus 0), der im äußeren (Bus 1) steckt; Spur 2 direkt im äußeren
        let (inner_p, inner) = bus(10, 0.5, 0.0, 0, Some(1));
        let (outer_p, outer) = bus(11, 1.0, 0.0, 1, None);
        let mut m = Mix::new(vec![track(1, Some(0)), track(2, Some(1)), inner, outer]);
        let (mut l, mut r) = (vec![0.0; 64], vec![0.0; 64]);
        m.render(0, 64, true, None, &mut l, &mut r);
        let c = std::f32::consts::FRAC_1_SQRT_2;
        // Mono-Spuren in der Mitte (-3 dB), innerer Bus halbiert Spur 1
        assert!((l[63] - (0.5 * c + c)).abs() < 1e-5, "{}", l[63]);
        assert!((r[63] - (0.5 * c + c)).abs() < 1e-5, "{}", r[63]);
        assert!(inner_p.meter.l.take().0 > 0.0, "Meter des inneren Ordners");
        // Äußerer Ordner ganz rechts (Balance): links nichts mehr
        outer_p.pan.store(1.0);
        for b in 1..3 {
            l.fill(0.0);
            r.fill(0.0);
            m.render(b * 64, 64, true, None, &mut l, &mut r);
        }
        assert!(l[63].abs() < 1e-6, "{}", l[63]);
        assert!((r[63] - (0.5 * c + c)).abs() < 1e-5, "{}", r[63]);
        // Gestoppt: nichts auf den Bussen, Ausgang still
        l.fill(0.0);
        r.fill(0.0);
        m.render(192, 64, false, None, &mut l, &mut r);
        assert!(l.iter().chain(r.iter()).all(|v| *v == 0.0));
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
        let p = Arc::new(TrackParams::new(1.0, 1.0, 1));
        let t = TrackMix::new(
            p,
            false,
            vec![clip(buf(vec![1.0; 100]), 10, 100)],
            48_000.0,
            StripSettings::default(),
            no_rack(),
        );
        let mut m = Mix::new(vec![t]);
        let mut l = vec![0.0; 64];
        let mut r = vec![0.0; 64];
        m.render(0, 64, true, None, &mut l, &mut r);
        assert_eq!(r[9], 0.0);
        assert!((r[10] - 1.0).abs() < 1e-6);
        assert!(l[20].abs() < 1e-6, "ganz rechts gepannt");
    }

    #[test]
    fn fades_follow_shape() {
        let p = Arc::new(TrackParams::new(1.0, 1.0, 1));
        let mut c = clip(buf(vec![1.0; 100]), 0, 100);
        c.fade_in = 10;
        c.fade_out = 10;
        let t = TrackMix::new(p, false, vec![c], 48_000.0, StripSettings::default(), no_rack());
        let mut m = Mix::new(vec![t]);
        let mut l = vec![0.0; 100];
        let mut r = vec![0.0; 100];
        m.render(0, 100, true, None, &mut l, &mut r);
        assert_eq!(r[0], 0.0);
        assert!((r[5] - 0.5).abs() < 1e-6);
        assert!((r[50] - 1.0).abs() < 1e-6);
        assert!((r[95] - 0.5).abs() < 1e-6);
    }

    #[test]
    fn stopped_mix_is_silent_and_meters_reset() {
        let p = Arc::new(TrackParams::new(1.0, 0.0, 1));
        let t = TrackMix::new(
            p.clone(),
            false,
            vec![clip(buf(vec![1.0; 100]), 0, 100)],
            48_000.0,
            StripSettings::default(),
            no_rack(),
        );
        let mut m = Mix::new(vec![t]);
        let mut l = vec![0.0; 32];
        let mut r = vec![0.0; 32];
        m.render(0, 32, false, None, &mut l, &mut r);
        assert!(l.iter().all(|&x| x == 0.0));
        assert_eq!(p.meter.l.take().0, 0.0);
    }

    #[test]
    fn channel_compressor_reduces_and_survives_new_mix() {
        let sine: Vec<f32> = (0..48_000).map(|i| (i as f32 * 0.06).sin()).collect();
        let comp = |on| StripSettings {
            comp: super::super::strip::CompSettings {
                on,
                threshold: -30.0,
                ratio: 8.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let p = Arc::new(TrackParams::new(1.0, 0.0, 7));
        let track = |p: &Arc<TrackParams>, s| TrackMix::new(p.clone(), false, vec![clip(buf(sine.clone()), 0, 48_000)], 48_000.0, s, no_rack());
        let mut m = Mix::new(vec![track(&p, comp(true))]);
        let mut l = vec![0.0; 128];
        let mut r = vec![0.0; 128];
        for b in 0..100 {
            l.fill(0.0);
            r.fill(0.0);
            m.render(b * 128, 128, true, None, &mut l, &mut r);
        }
        let gr = p.take_reduction();
        assert!(gr > 10.0, "GR {gr}");
        let peak = l.iter().fold(0.0f32, |a, v| a.max(v.abs()));
        assert!(peak < 0.5, "peak {peak}");
        // Neuer Mix (z. B. Clip verschoben): Kompressor-Zustand bleibt, kein Sprung auf volle Lautstärke
        let mut m2 = Mix::new(vec![track(&p, comp(true))]);
        m2.inherit(&mut m);
        l.fill(0.0);
        m2.render(100 * 128, 128, true, None, &mut l, &mut r);
        let peak2 = l.iter().fold(0.0f32, |a, v| a.max(v.abs()));
        assert!(peak2 < 0.5, "peak nach neuem Mix {peak2}");
        // DYN aus per Befehl: nach dem Überblenden wieder der volle Pegel
        m2.set_strip(7, &comp(false));
        for b in 101..120 {
            l.fill(0.0);
            m2.render(b * 128, 128, true, None, &mut l, &mut r);
        }
        l.fill(0.0);
        m2.render(120 * 128, 128, true, None, &mut l, &mut r);
        let peak3 = l.iter().fold(0.0f32, |a, v| a.max(v.abs()));
        // Mono-Spur in der Mitte: -3 dB Pan-Gesetz
        assert!(peak3 > 0.69, "peak ohne DYN {peak3}");
    }

    #[test]
    fn latency_compensation_lines_tracks_up() {
        use super::super::rack::{rack_latency, FxUnitSpec};
        let mut click = vec![0.0; 1000];
        click[100] = 1.0;
        // Spur 1: TUBE ganz trocken (MIX 0) und ausgeschaltet: verzögert trotzdem um die Laufzeit
        let tube = FxUnitSpec {
            id: "tb".into(),
            kind: "tube".into(),
            on: false,
            params: [("mix".to_string(), 0.0)].into_iter().collect(),
            plugin: None,
            plug: None,
        };
        let lat = rack_latency(std::slice::from_ref(&tube));
        assert_eq!(lat, 192);
        let rack = Box::new(Rack::new(&[tube], 48_000.0, &mut HashMap::new()));
        let p1 = Arc::new(TrackParams::new(1.0, -1.0, 1));
        let p2 = Arc::new(TrackParams::new(1.0, 1.0, 2));
        let t1 = TrackMix::new(p1, false, vec![clip(buf(click.clone()), 0, 1000)], 48_000.0, StripSettings::default(), rack);
        let t2 = TrackMix::new(p2, false, vec![clip(buf(click), 0, 1000)], 48_000.0, StripSettings::default(), no_rack()).with_pdc(lat);
        let mut m = Mix::new(vec![t1, t2]);
        let mut l = vec![0.0; 1000];
        let mut r = vec![0.0; 1000];
        for b in 0..1000 / 125 {
            let o = b * 125;
            m.render(o as i64, 125, true, None, &mut l[o..o + 125], &mut r[o..o + 125]);
        }
        // Spur 1 hart links, Spur 2 hart rechts: beide Klicks landen am selben Sample
        let peak = |v: &[f32]| (0..v.len()).max_by(|&a, &b| v[a].abs().total_cmp(&v[b].abs())).unwrap();
        assert_eq!(peak(&l), 100 + 192);
        assert_eq!(peak(&r), 100 + 192);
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
    fn live<'a>(l: &'a [f32], r: &'a [f32], auto: bool) -> Option<LiveInput<'a>> {
        Some(LiveInput { l, r, auto })
    }

    /// Auto Input: im Stillstand der Eingang durch Fader und Pan, beim Abspielen die Clips
    #[test]
    fn monitor_auto_input_follows_transport() {
        let p = Arc::new(TrackParams::new(0.5, 0.0, 1));
        p.monitor.store(MON_AUTO, Ordering::Relaxed);
        let t = TrackMix::new(
            p.clone(),
            true,
            vec![clip(buf(vec![0.25; 4096]), 0, 4096)],
            48_000.0,
            StripSettings::default(),
            no_rack(),
        );
        let mut m = Mix::new(vec![t]);
        let (il, ir) = (vec![1.0; 64], vec![-1.0; 64]);
        let (mut l, mut r) = (vec![0.0; 64], vec![0.0; 64]);
        // Stillstand: erster Block blendet ein, danach voll
        for _ in 0..2 {
            l.fill(0.0);
            r.fill(0.0);
            m.render(0, 64, false, live(&il, &ir, true), &mut l, &mut r);
        }
        assert!((l[10] - 0.5).abs() < 1e-6 && (r[10] + 0.5).abs() < 1e-6, "{} {}", l[10], r[10]);
        // Abspielen ohne Aufnahme (auto = false): Clips, kein Eingang
        for b in 0..2 {
            l.fill(0.0);
            r.fill(0.0);
            m.render(b * 64, 64, true, live(&il, &ir, false), &mut l, &mut r);
        }
        assert!((l[10] - 0.125).abs() < 1e-6 && (r[10] - 0.125).abs() < 1e-6, "{} {}", l[10], r[10]);
        // Nur Eingang: auch beim Abspielen
        p.monitor.store(MON_INPUT, Ordering::Relaxed);
        for b in 2..4 {
            l.fill(0.0);
            r.fill(0.0);
            m.render(b * 64, 64, true, live(&il, &ir, false), &mut l, &mut r);
        }
        assert!((l[10] - 0.5).abs() < 1e-6, "{}", l[10]);
        // Aus: Eingang ist weg
        p.monitor.store(MON_OFF, Ordering::Relaxed);
        for _ in 0..2 {
            l.fill(0.0);
            r.fill(0.0);
            m.render(0, 64, false, live(&il, &ir, true), &mut l, &mut r);
        }
        assert!(l.iter().chain(&r).all(|v| *v == 0.0));
    }

    /// Mithören geht am Laufzeitausgleich vorbei und läuft über den Send in den Return (auch im Stillstand)
    #[test]
    fn monitor_skips_pdc_and_feeds_returns() {
        let p = Arc::new(TrackParams::new(1.0, 0.0, 1));
        p.monitor.store(MON_AUTO, Ordering::Relaxed);
        p.sends[0].store(1.0);
        p.pre[0].store(true, Ordering::Relaxed);
        let t = TrackMix::new(p, false, vec![], 48_000.0, StripSettings::default(), no_rack()).with_pdc(500);
        let (_rp, r) = ret(2, 1.0);
        let mut m = Mix::new(vec![t, r]);
        let mut click = vec![0.0; 128];
        let zero = vec![0.0; 128];
        let (mut l, mut rr) = (vec![0.0; 128], vec![0.0; 128]);
        m.render(0, 128, false, live(&zero, &zero, true), &mut l, &mut rr);
        click[20] = 1.0;
        l.fill(0.0);
        rr.fill(0.0);
        m.render(0, 128, false, live(&click, &click, true), &mut l, &mut rr);
        // Spur (Mitte, -3 dB) + Return (PRE, Mono auf beiden Seiten) am selben Sample, ohne 500 Samples Ausgleich
        let want = std::f32::consts::FRAC_1_SQRT_2 + 1.0;
        assert!((l[20] - want).abs() < 1e-5, "{}", l[20]);
        assert!((rr[20] - want).abs() < 1e-5, "{}", rr[20]);
    }

    fn koloss_track(key: u32) -> (Arc<TrackParams>, TrackMix) {
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/koloss.json");
        let f: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let c = f["cases"].as_array().unwrap().iter().find(|c| c["name"] == "STRAHL").unwrap();
        let params: KolossParams = serde_json::from_value(c["params"].clone()).unwrap();
        let spec = crate::audio::koloss::KolossSpec { params, bpm: 120.0 };
        let p = Arc::new(TrackParams::new(1.0, 0.0, key));
        let t = TrackMix::new(p.clone(), true, vec![], 48_000.0, StripSettings::default(), no_rack())
            .with_koloss(Some(KolossLive::new(&spec, 48_000.0, MAX_BLOCK)));
        (p, t)
    }

    /// KOLOSS spielt live gespielte Tasten auch im Stillstand, ein neu gebauter Mix spielt nahtlos weiter
    #[test]
    fn koloss_plays_live_keys_and_survives_rebuild() {
        let (pa, a) = koloss_track(1);
        let (_pb, b) = koloss_track(1);
        let mut ma = Mix::new(vec![a]);
        let mut mb = Mix::new(vec![b]);
        let (mut l, mut r) = (vec![0.0; 256], vec![0.0; 256]);
        let (mut l2, mut r2) = (vec![0.0; 256], vec![0.0; 256]);
        ma.render(0, 256, false, None, &mut l, &mut r);
        assert!(l.iter().chain(&r).all(|v| *v == 0.0), "ohne Taste still");
        ma.note(1, 60, 100);
        mb.note(1, 60, 100);
        let mut peak = 0f32;
        for k in 0..40 {
            if k == 10 {
                // Neuer Mix (z. B. Clip verschoben): gleiche Spur, frischer KOLOSS
                let t = TrackMix::new(pa.clone(), true, vec![], 48_000.0, StripSettings::default(), no_rack());
                let (_, fresh) = koloss_track(1);
                let mut m = Mix::new(vec![t.with_koloss(fresh.koloss.map(|b| *b))]);
                m.inherit(&mut ma);
                ma = m;
            }
            if k == 20 {
                ma.note(1, 60, 0);
                mb.note(1, 60, 0);
            }
            for v in [&mut l, &mut r, &mut l2, &mut r2] {
                v.fill(0.0);
            }
            ma.render(0, 256, false, None, &mut l, &mut r);
            mb.render(0, 256, false, None, &mut l2, &mut r2);
            assert_eq!(l, l2, "Block {k}");
            assert_eq!(r, r2, "Block {k}");
            peak = l.iter().chain(&r).fold(peak, |m, v| m.max(v.abs()));
        }
        assert!(peak > 0.01, "klingt: {peak}");
        // Nach dem Loslassen klingt er aus und ruht dann
        for _ in 0..2000 {
            ma.render(0, 256, false, None, &mut l, &mut r);
        }
        assert!(!ma.tracks[0].koloss.as_ref().unwrap().sounding());
    }
}
