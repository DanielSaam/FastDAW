//! Native Audio-Engine: Geräte, Streams und die Verbindung zwischen Steuer-Thread und Audio-Thread.
//!
//! Aufbau:
//! - Ein eigener Steuer-Thread besitzt alle cpal-Streams (nicht jeder Stream ist `Send`) und
//!   bekommt Aufträge über einen Kanal (`EngineHandle::call`).
//! - Der Ausgabe-Callback (Echtzeit) besitzt den Mix. Neuer Mix, Start, Stop und Metronom kommen
//!   über einen sperrfreien Ring (rtrb); den alten Mix schickt er zum Abräumen zurück.
//! - Fader, Pan und Mute sind Atomics in `TrackParams`: Regler wirken ohne neuen Mix.
//! - Der Eingangs-Callback schreibt Pegel und bei Aufnahme die Samples in einen zweiten Ring,
//!   den ein Hilfs-Thread leert.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
#[cfg(target_os = "windows")]
use cpal::HostId;
use cpal::{FromSample, Sample, SampleFormat, SizedSample, StreamConfig, SupportedBufferSize};
use serde::{Deserialize, Serialize};

use super::conv::Convolver;
use super::fxdsp::{FxKind, FxParams};
use super::instr::{Instrument, NoteSpec};
use super::koloss::{KolossLive, KolossParams, KolossSpec};
use super::master::{Master, MasterGr, MasterSettings};
use super::mastering::LOUD_FIELDS;

/// Höchstens so viele Spektrum-Samples je Abruf
const SCOPE_MAX: usize = 4096;
use super::mix::{AtomicF32, AudioBuf, Click, ClipPlay, FadeShape, LiveInput, Meter, Mix, TrackMix, TrackParams, AUX_COUNT, MAX_BLOCK, MON_INPUT};
use super::preview::PreviewVoice;
use super::rack::{rack_latency, FxUnitSpec, Rack, SlotMeter};
use super::space::build_convolver;
use super::strip::{StripSettings, StripSpec};
use crate::plugins::host::{self as plughost, PluginHost};

// ---------------------------------------------------------------------------------------------
// Einstellungen und Beschreibung für die Oberfläche
// ---------------------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct AudioConfig {
    /// Treiber-Schnittstelle ("ASIO", "WASAPI", "PipeWire", "JACK", "ALSA"), None = automatisch
    pub host: Option<String>,
    pub output: Option<String>,
    pub input: Option<String>,
    pub sample_rate: Option<u32>,
    /// Puffer in Samples, None = Treiber-Standard
    pub buffer: Option<u32>,
    /// Erster Ausgangskanal (0 = Ausgang 1/2)
    pub out_channel: u16,
    /// Erster Eingangskanal (0 = Eingang 1)
    pub in_channel: u16,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub channels: u16,
    pub rates: Vec<u32>,
    pub buffer_min: Option<u32>,
    pub buffer_max: Option<u32>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HostInfo {
    pub name: String,
    pub outputs: Vec<DeviceInfo>,
    pub inputs: Vec<DeviceInfo>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct AudioStatus {
    pub running: bool,
    pub host: String,
    pub output: String,
    pub input: String,
    pub sample_rate: u32,
    /// Eingestellte Puffergröße (None = vom Treiber bestimmt)
    pub buffer: Option<u32>,
    /// Tatsächlich gemeldete Blockgröße im Callback
    pub block: u32,
    pub out_channels: u16,
    pub in_channels: u16,
    pub out_latency_ms: f64,
    pub in_latency_ms: f64,
    pub xruns: u32,
    pub error: Option<String>,
    pub config: AudioConfig,
}

// ---------------------------------------------------------------------------------------------
// Gemeinsamer Zustand Steuer-Thread <-> Audio-Threads
// ---------------------------------------------------------------------------------------------

pub struct Shared {
    pub playing: AtomicBool,
    /// Nächstes zu rechnendes Sample der Zeitleiste
    pub render_pos: AtomicI64,
    // Schnappschuss des letzten Ausgabeblocks (Seqlock): Zeitleisten-Sample, das zum Zeitpunkt
    // play_ns aus dem Wandler kommt
    seq: AtomicU32,
    snap_pos: AtomicI64,
    snap_ns: AtomicU64,
    snap_playing: AtomicBool,
    pub out_latency_ns: AtomicU64,
    pub in_latency_ns: AtomicU64,
    pub block: AtomicU32,
    pub master_gain: AtomicF32,
    pub master: Meter,
    /// Pegelreduktion von Bus-Kompressor und Limiter
    pub master_gr: MasterGr,
    /// Samples für die Spektrum-Anzeige in den Scope-Ring schreiben
    pub scope_on: AtomicBool,
    pub input: Meter,
    pub xruns: AtomicU32,
    pub recording: AtomicBool,
    /// Zeitleisten-Sample des ersten aufgenommenen Samples (i64::MIN = noch keins)
    pub rec_first: AtomicI64,
    pub rec_overflow: AtomicU32,
    /// Hört eine Spur den Eingang mit? Dann schreibt der Eingangs-Callback in den Mithör-Ring
    pub monitor_on: AtomicBool,
    /// Blockgröße des Eingangs-Callbacks (für den Puffer zwischen Eingang und Ausgang)
    pub in_block: AtomicU32,
    pub error: Mutex<Option<String>>,
}

impl Shared {
    fn new() -> Self {
        Self {
            playing: AtomicBool::new(false),
            render_pos: AtomicI64::new(0),
            seq: AtomicU32::new(0),
            snap_pos: AtomicI64::new(0),
            snap_ns: AtomicU64::new(0),
            snap_playing: AtomicBool::new(false),
            out_latency_ns: AtomicU64::new(0),
            in_latency_ns: AtomicU64::new(0),
            block: AtomicU32::new(0),
            master_gain: AtomicF32::new(1.0),
            master_gr: MasterGr::default(),
            scope_on: AtomicBool::new(false),
            master: Meter::default(),
            input: Meter::default(),
            xruns: AtomicU32::new(0),
            recording: AtomicBool::new(false),
            rec_first: AtomicI64::new(i64::MIN),
            rec_overflow: AtomicU32::new(0),
            monitor_on: AtomicBool::new(false),
            in_block: AtomicU32::new(0),
            error: Mutex::new(None),
        }
    }

    fn write_snapshot(&self, pos: i64, ns: u64, playing: bool) {
        let s = self.seq.load(Ordering::Relaxed);
        self.seq.store(s.wrapping_add(1), Ordering::Release);
        self.snap_pos.store(pos, Ordering::Relaxed);
        self.snap_ns.store(ns, Ordering::Relaxed);
        self.snap_playing.store(playing, Ordering::Relaxed);
        self.seq.store(s.wrapping_add(2), Ordering::Release);
    }

    fn read_snapshot(&self) -> Option<(i64, u64, bool)> {
        for _ in 0..4 {
            let a = self.seq.load(Ordering::Acquire);
            if a & 1 == 1 {
                continue;
            }
            let v = (
                self.snap_pos.load(Ordering::Relaxed),
                self.snap_ns.load(Ordering::Relaxed),
                self.snap_playing.load(Ordering::Relaxed),
            );
            if self.seq.load(Ordering::Acquire) == a {
                return Some(v);
            }
        }
        None
    }
}

// Strip ist groß, aber Copy: so geht es ohne Allokation durch den Ring zum Audio-Thread
#[allow(clippy::large_enum_variant)]
enum Cmd {
    SetMix(Box<Mix>),
    Play {
        from: i64,
        lp: Option<(i64, i64)>,
        /// Aufnahme: Bereich, in dem Auto Input den Eingang statt der Spur hören lässt
        punch: Option<(i64, i64)>,
    },
    /// Neuer Mithör-Ring vom Eingangs-Callback (Eingang wurde geöffnet)
    Monitor(Box<rtrb::Consumer<f32>>),
    Stop,
    Metronome(Metro),
    /// Kanalzug einer Spur neu einstellen, ohne den Mix neu zu bauen
    Strip {
        key: u32,
        settings: StripSettings,
    },
    /// Neues FX-Rack einer Spur (andere Module oder Reihenfolge)
    Rack {
        key: u32,
        rack: Box<Rack>,
    },
    /// IN und Reglerwerte eines Moduls
    Unit {
        key: u32,
        unit: u64,
        on: bool,
        params: Option<FxParams>,
    },
    /// Master-Sektion ohne Rack (das kommt über Rack/Unit mit MASTER_KEY)
    Master(MasterSettings),
    /// Live gespielte Taste an das Instrument einer Spur (vel 0 = loslassen)
    Note {
        key: u32,
        pitch: u8,
        vel: u8,
    },
    /// Neue Einstellungen des eingebauten KOLOSS einer Spur
    Koloss {
        key: u32,
        params: Box<KolossParams>,
        bpm: f64,
    },
    /// Vorhören aus dem Dateibrowser (None = aus)
    Preview(Option<Box<PreviewVoice>>),
    PreviewGain(f32),
    /// Neue Impulsantwort für einen Hall
    Ir {
        key: u32,
        unit: u64,
        conv: Box<Convolver>,
    },
}

/// Schlüssel des Master-Racks in Befehlen an den Audio-Thread (Spuren zählen von 1 an hoch)
const MASTER_KEY: u32 = u32::MAX;
/// ID des Master-Racks wie in der Oberfläche (FxPanel.open('master'))
const MASTER_ID: &str = "master";

/// Master-Sektion aus der Oberfläche (MasterBus + MONO)
#[derive(Deserialize, Debug, Clone)]
pub struct MasterSpec {
    #[serde(flatten)]
    pub settings: MasterSettings,
    #[serde(default)]
    pub fx: Vec<FxUnitSpec>,
}

/// So lange nach der letzten Änderung von TYPE/DECAY wird die Impulsantwort gerechnet (reverb.ts)
const IR_DEBOUNCE: Duration = Duration::from_millis(90);

struct IrJob {
    key: u32,
    unit: u64,
    kind: f64,
    decay: f64,
    due: Instant,
}

/// TYPE und DECAY eines Halls (Reihenfolge wie FxKind::keys)
fn reverb_ir(p: &FxParams) -> (f64, f64) {
    (p.v[5].round(), p.v[0])
}

/// Was der Audio-Thread zum Freigeben an den Steuer-Thread zurückgibt
enum Garbage {
    // Felder werden nur fallen gelassen
    #[allow(dead_code)]
    Mix(Box<Mix>),
    #[allow(dead_code)]
    Rack(Box<Rack>),
    #[allow(dead_code)]
    Conv(Box<Convolver>),
    #[allow(dead_code)]
    Monitor(Box<rtrb::Consumer<f32>>),
    #[allow(dead_code)]
    Koloss(Box<KolossParams>),
    #[allow(dead_code)]
    Preview(Box<PreviewVoice>),
}

#[derive(Clone, Copy, Default)]
struct Metro {
    on: bool,
    bpm: f64,
    beats: u32,
    /// Vorzähler: bis zu diesem Sample klicken, auch wenn das Metronom aus ist
    count_in_until: Option<i64>,
}

fn nanos(i: cpal::StreamInstant) -> u64 {
    i.as_nanos() as u64
}

// ---------------------------------------------------------------------------------------------
// Ausgabe-Callback
// ---------------------------------------------------------------------------------------------

struct OutState {
    cmds: rtrb::Consumer<Cmd>,
    garbage: rtrb::Producer<Garbage>,
    /// Lautheits-Messblöcke (0 = hinter dem Limiter, 1 = Eingang) und Spektrum-Samples zum Steuer-Thread
    loud: rtrb::Producer<(u8, [f64; LOUD_FIELDS])>,
    scope: rtrb::Producer<f32>,
    mix: Box<Mix>,
    master: Box<Master>,
    shared: Arc<Shared>,
    pos: i64,
    playing: bool,
    lp: Option<(i64, i64)>,
    metro: Metro,
    click: Click,
    bus: [Vec<f32>; 2],
    channels: usize,
    first_out: usize,
    sr: f64,
    /// Aufnahme-Bereich für Auto Input (Zeitleisten-Samples), None = keine Aufnahme
    punch: Option<(i64, i64)>,
    mon: MonitorIn,
    /// Vorhören aus dem Dateibrowser (am Master vorbei)
    preview: Option<Box<PreviewVoice>>,
}

/// Mithören: Eingangs-Samples (L/R abwechselnd) aus dem Ring des Eingangs-Callbacks.
///
/// Bei ASIO und JACK laufen Ein- und Ausgang im selben Takt: im Ring liegt genau ein Block, es
/// kommt keine Verzögerung dazu. Laufen sie getrennt (WASAPI, PipeWire, zwei Geräte), hält der
/// Ring etwas Vorrat; läuft er leer, wächst der Vorrat, wird er zu voll, fällt der Überschuss weg.
struct MonitorIn {
    ring: Option<Box<rtrb::Consumer<f32>>>,
    buf: [Vec<f32>; 2],
    /// Wartet nach einem Leerlauf, bis wieder genug im Ring liegt
    starving: bool,
    /// Vorrat zusätzlich zum Block (Frames)
    cushion: usize,
    /// Kleinster Füllstand zu Blockbeginn im laufenden Messfenster und verbleibende Frames darin
    low: usize,
    window: usize,
    /// Anlaufzeit nach dem Öffnen (Frames): Leerläufe hier vergrößern den Vorrat nicht
    grace: usize,
}

/// Höchster Vorrat im Mithör-Ring (Frames), auch nach vielen Leerläufen
const MON_CUSHION_MAX: usize = 2048;
/// Messfenster (Frames): lag der Füllstand so lange immer über dem Nötigen, fällt der Rest weg
const MON_WINDOW: usize = 8192;

impl MonitorIn {
    fn new() -> Self {
        Self {
            ring: None,
            buf: [vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]],
            starving: true,
            cushion: 0,
            low: usize::MAX,
            window: MON_WINDOW,
            grace: MON_WINDOW,
        }
    }

    fn reset(&mut self) {
        self.starving = true;
        self.cushion = 0;
        self.low = usize::MAX;
        self.window = MON_WINDOW;
        self.grace = MON_WINDOW;
    }

    /// Zu Beginn eines Ausgabe-Callbacks mit `frames` Frames: Vorrat prüfen, Überschuss verwerfen
    fn prepare(&mut self, frames: usize, in_block: usize) {
        let Some(ring) = &mut self.ring else { return };
        let avail = ring.slots() / 2;
        if self.starving && avail >= frames + self.cushion {
            self.starving = false;
        }
        if self.starving {
            return;
        }
        self.grace = self.grace.saturating_sub(frames);
        // Zu viel im Ring (z. B. alte Samples nach dem Einschalten): sofort auf das Nötige kürzen.
        // Sonst über ein Fenster beobachten: lag immer mehr als nötig drin, den Überschuss verwerfen.
        let keep = frames + self.cushion;
        self.low = self.low.min(avail);
        self.window = self.window.saturating_sub(frames);
        let drop = if avail > keep + 2 * in_block.max(frames) {
            avail - keep
        } else if self.window == 0 && self.low > keep {
            self.low - keep
        } else {
            0
        };
        if self.window == 0 || drop > 0 {
            self.low = usize::MAX;
            self.window = MON_WINDOW;
        }
        if drop > 0 {
            if let Ok(c) = ring.read_chunk(drop * 2) {
                c.commit_all();
            }
        }
    }

    /// n Frames lesen (fehlende = Stille). false, wenn kein Eingang da ist.
    fn read(&mut self, n: usize) -> bool {
        let Some(ring) = &mut self.ring else { return false };
        let [l, r] = &mut self.buf;
        l[..n].fill(0.0);
        r[..n].fill(0.0);
        if self.starving {
            return true;
        }
        let avail = ring.slots() / 2;
        let got = avail.min(n);
        if let Ok(c) = ring.read_chunk(got * 2) {
            let (a, b) = c.as_slices();
            for (i, v) in a.iter().chain(b.iter()).enumerate() {
                if i & 1 == 0 {
                    l[i / 2] = *v;
                } else {
                    r[i / 2] = *v;
                }
            }
            c.commit_all();
        }
        if got < n {
            self.starving = true;
            if self.grace == 0 {
                self.cushion = (self.cushion + (n / 4).max(32)).min(MON_CUSHION_MAX);
            }
        }
        true
    }
}

impl OutState {
    fn commands(&mut self) {
        while let Ok(cmd) = self.cmds.pop() {
            match cmd {
                Cmd::SetMix(mut m) => {
                    m.inherit(&mut self.mix);
                    let old = std::mem::replace(&mut self.mix, m);
                    self.dispose(Garbage::Mix(old));
                }
                Cmd::Play { from, lp, punch } => {
                    self.pos = from;
                    self.lp = lp.filter(|(s, e)| e > s && from < *e);
                    self.punch = punch;
                    self.playing = true;
                }
                Cmd::Stop => {
                    self.playing = false;
                    self.lp = None;
                    self.punch = None;
                }
                Cmd::Monitor(ring) => {
                    self.mon.reset();
                    if let Some(old) = self.mon.ring.replace(ring) {
                        self.dispose(Garbage::Monitor(old));
                    }
                }
                Cmd::Metronome(m) => self.metro = m,
                Cmd::Strip { key, settings } => self.mix.set_strip(key, &settings),
                Cmd::Rack { key: MASTER_KEY, rack } => self.master.rack.replace(rack),
                Cmd::Rack { key, rack } => {
                    if let Some(r) = self.mix.set_rack(key, rack) {
                        self.dispose(Garbage::Rack(r));
                    }
                }
                Cmd::Unit {
                    key: MASTER_KEY,
                    unit,
                    on,
                    params,
                } => self.master.rack.set_unit(unit, on, params),
                Cmd::Unit { key, unit, on, params } => self.mix.set_unit(key, unit, on, params),
                Cmd::Master(m) => self.master.set(&m),
                Cmd::Note { key, pitch, vel } => self.mix.note(key, pitch, vel),
                Cmd::Koloss { key, params, bpm } => {
                    if let Some(old) = self.mix.set_koloss(key, params, bpm) {
                        self.dispose(Garbage::Koloss(old));
                    }
                }
                Cmd::Preview(v) => {
                    if let Some(old) = std::mem::replace(&mut self.preview, v) {
                        self.dispose(Garbage::Preview(old));
                    }
                }
                Cmd::PreviewGain(g) => {
                    if let Some(v) = &mut self.preview {
                        v.set_gain(g);
                    }
                }
                Cmd::Ir { key, unit, conv } => {
                    let spare = if key == MASTER_KEY {
                        self.master.rack.load_ir(unit, conv)
                    } else {
                        self.mix.load_ir(key, unit, conv)
                    };
                    if let Some(c) = spare {
                        self.dispose(Garbage::Conv(c));
                    }
                }
            }
        }
        while let Some(r) = self.mix.take_retired() {
            self.dispose(Garbage::Rack(r));
        }
        while let Some(c) = self.mix.take_spent() {
            self.dispose(Garbage::Conv(c));
        }
        if let Some(r) = self.master.rack.take_retired() {
            self.dispose(Garbage::Rack(r));
        }
        if let Some(c) = self.master.rack.take_spent() {
            self.dispose(Garbage::Conv(c));
        }
    }

    /// Laufzeit von Spuren (Ausgleich) und Master-Sektion: um so viel ist alles später zu hören
    fn latency(&self) -> i64 {
        self.mix.latency + self.master.latency() as i64
    }

    /// Freigeben darf nur der Steuer-Thread; ist sein Ring voll, lieber ein Leck
    fn dispose(&mut self, g: Garbage) {
        if let Err(rtrb::PushError::Full(g)) = self.garbage.push(g) {
            std::mem::forget(g);
        }
    }

    fn process<T: SizedSample + FromSample<f32>>(&mut self, data: &mut [T], info: &cpal::OutputCallbackInfo) {
        self.commands();
        let ts = info.timestamp();
        let lat = nanos(ts.playback).saturating_sub(nanos(ts.callback));
        self.shared.out_latency_ns.store(lat, Ordering::Relaxed);
        let ch = self.channels.max(1);
        let frames = data.len() / ch;
        self.shared.block.store(frames as u32, Ordering::Relaxed);
        self.shared.playing.store(self.playing, Ordering::Relaxed);
        // Zu hören ist, was vor der Laufzeit der Effekte gerechnet wurde (Laufzeitausgleich)
        let lat = self.latency();
        self.shared.write_snapshot(self.pos - lat, nanos(ts.playback), self.playing);
        let master = self.shared.master_gain.load();
        let monitoring = self.shared.monitor_on.load(Ordering::Relaxed) && self.mon.ring.is_some();
        if monitoring {
            self.mon.prepare(frames, self.shared.in_block.load(Ordering::Relaxed) as usize);
        }
        let mut done = 0;
        while done < frames {
            let mut n = (frames - done).min(MAX_BLOCK);
            if let (true, Some((_, end))) = (self.playing, self.lp) {
                if self.pos < end {
                    n = n.min((end - self.pos) as usize);
                }
            }
            let [l, r] = &mut self.bus;
            let l = &mut l[..n];
            let r = &mut r[..n];
            l.fill(0.0);
            r.fill(0.0);
            let input = if monitoring && self.mon.read(n) {
                // Auto Input: im Stillstand, bei der Aufnahme nur im Punch-Bereich (hörbare Position)
                let heard = self.pos - lat;
                let rec = self.shared.recording.load(Ordering::Relaxed);
                let auto = !self.playing || (rec && self.punch.is_some_and(|(a, b)| heard >= a && heard < b));
                Some(LiveInput {
                    l: &self.mon.buf[0][..n],
                    r: &self.mon.buf[1][..n],
                    auto,
                })
            } else {
                None
            };
            crate::plugins::set_transport(self.playing, self.pos, self.metro.bpm);
            self.mix.render(self.pos, n, self.playing, input, l, r);
            // Master-Sektion, Meter hinter dem Limiter, dann MONO (nur Abhöre)
            self.master.process(l, r, master, &self.shared.master_gr);
            self.shared.master.l.add(l);
            self.shared.master.r.add(r);
            let loud = &mut self.loud;
            self.master.take_loudness(|which, b| {
                let _ = loud.push((which, b));
            });
            if self.shared.scope_on.load(Ordering::Relaxed) {
                for i in 0..n {
                    if self.scope.push(0.5 * (l[i] + r[i])).is_err() {
                        break;
                    }
                }
            }
            self.master.monitor(l, r);
            // Metronom am Master vorbei (wie im Browser)
            self.metronome(n);
            // Vorhören ebenso; im Takt zur hörbaren Position (wie die Klicks)
            if let Some(v) = &mut self.preview {
                let song = self.playing.then_some(self.pos - lat);
                let [bl, br] = &mut self.bus;
                v.render(song, &mut bl[..n], &mut br[..n]);
                if v.finished() {
                    let old = self.preview.take().unwrap();
                    self.dispose(Garbage::Preview(old));
                }
            }
            let out = &mut data[done * ch..(done + n) * ch];
            let first = self.first_out.min(ch.saturating_sub(1));
            for (i, frame) in out.chunks_mut(ch).enumerate() {
                for s in frame.iter_mut() {
                    *s = T::from_sample(0.0f32);
                }
                let (a, b) = (self.bus[0][i], self.bus[1][i]);
                if ch == 1 {
                    frame[0] = T::from_sample(0.5 * (a + b));
                } else {
                    let f = first.min(ch - 2);
                    frame[f] = T::from_sample(a);
                    frame[f + 1] = T::from_sample(b);
                }
            }
            if self.playing {
                self.pos += n as i64;
                if let Some((start, end)) = self.lp {
                    if self.pos >= end {
                        self.pos = start;
                    }
                }
            }
            done += n;
        }
        self.shared.render_pos.store(self.pos - self.latency(), Ordering::Relaxed);
    }

    /// Klicks im aktuellen Block auslösen und dazumischen
    fn metronome(&mut self, n: usize) {
        let m = self.metro;
        let lat = self.latency();
        let active = self.playing && m.bpm > 0.0 && (m.on || m.count_in_until.is_some_and(|u| self.pos - lat < u));
        let mut hits = [(usize::MAX, false); 4];
        // Klicks so spät wie die Musik (Laufzeitausgleich der Effekte)
        let pos = self.pos - lat;
        if active {
            let beat = self.sr * 60.0 / m.bpm;
            let mut k = (pos as f64 / beat).ceil() as i64;
            let mut h = 0;
            while h < hits.len() {
                let at = (k as f64 * beat).round() as i64;
                if at >= pos + n as i64 {
                    break;
                }
                if at >= pos && (m.on || m.count_in_until.is_some_and(|u| at < u)) {
                    hits[h] = ((at - pos) as usize, k.rem_euclid(m.beats.max(1) as i64) == 0);
                    h += 1;
                }
                k += 1;
            }
        }
        let sr = self.sr as f32;
        let mut next = 0;
        for i in 0..n {
            if next < hits.len() && hits[next].0 == i {
                self.click.trigger(hits[next].1, sr);
                next += 1;
            }
            let c = self.click.next();
            if c != 0.0 {
                self.bus[0][i] += c;
                self.bus[1][i] += c;
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Eingangs-Callback
// ---------------------------------------------------------------------------------------------

struct InState {
    ring: rtrb::Producer<f32>,
    /// Mithör-Ring zum Ausgabe-Callback (L/R abwechselnd)
    mon: rtrb::Producer<f32>,
    shared: Arc<Shared>,
    channels: usize,
    first: usize,
    count: usize,
    sr: f64,
    started: bool,
    scratch: Vec<f32>,
}

impl InState {
    fn process<T: SizedSample>(&mut self, data: &[T], info: &cpal::InputCallbackInfo)
    where
        f32: FromSample<T>,
    {
        let ts = info.timestamp();
        self.shared
            .in_latency_ns
            .store(nanos(ts.callback).saturating_sub(nanos(ts.capture)), Ordering::Relaxed);
        let ch = self.channels.max(1);
        let frames = data.len() / ch;
        let first = self.first.min(ch - 1);
        let count = self.count.min(ch - first).max(1);
        self.shared.in_block.store(frames as u32, Ordering::Relaxed);
        // Mithören: L/R in den Ring (mono auf beide Seiten); voll = der Ausgang liest gerade nicht
        if self.shared.monitor_on.load(Ordering::Relaxed) {
            let second = if count == 2 { 1 } else { 0 };
            if let Ok(mut w) = self.mon.write_chunk_uninit((frames * 2).min(self.mon.slots() & !1)) {
                let (a, b) = w.as_mut_slices();
                for (i, s) in a.iter_mut().chain(b.iter_mut()).enumerate() {
                    let f = i / 2;
                    let c = if i & 1 == 0 { 0 } else { second };
                    s.write(f32::from_sample(data[f * ch + first + c]));
                }
                // Safety: alle Slots wurden oben beschrieben
                unsafe { w.commit_all() };
            }
        }
        // Pegel der gewählten Eingänge
        for c in 0..count {
            let mut done = 0;
            while done < frames {
                let n = (frames - done).min(self.scratch.len());
                for i in 0..n {
                    self.scratch[i] = f32::from_sample(data[(done + i) * ch + first + c]);
                }
                let side = if c == 0 { &self.shared.input.l } else { &self.shared.input.r };
                side.add(&self.scratch[..n]);
                done += n;
            }
        }
        if !self.shared.recording.load(Ordering::Acquire) {
            self.started = false;
            return;
        }
        if !self.started {
            // Erst aufnehmen, wenn die Wiedergabe wirklich läuft: dann ist bekannt, welches Sample
            // der Zeitleiste gerade zu hören ist, als dieser Block aufgenommen wurde
            let Some((pos, play_ns, playing)) = self.shared.read_snapshot() else { return };
            if !playing {
                return;
            }
            let dt = nanos(ts.capture) as i128 - play_ns as i128;
            let mut first_pos = pos + (dt * self.sr as i128 / 1_000_000_000) as i64;
            // Uhren passen nicht zusammen (sollte nicht vorkommen): grob über die Blockposition
            if dt.abs() > 2_000_000_000 {
                first_pos = self.shared.render_pos.load(Ordering::Relaxed);
            }
            self.shared.rec_first.store(first_pos, Ordering::Release);
            self.started = true;
        }
        for f in 0..frames {
            if self.ring.slots() < count {
                self.shared.rec_overflow.fetch_add(1, Ordering::Relaxed);
                break;
            }
            for c in 0..count {
                let _ = self.ring.push(f32::from_sample(data[f * ch + first + c]));
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Steuer-Thread
// ---------------------------------------------------------------------------------------------

struct OutputRig {
    _stream: cpal::Stream,
    cmds: rtrb::Producer<Cmd>,
    garbage: rtrb::Consumer<Garbage>,
    loud: rtrb::Consumer<(u8, [f64; LOUD_FIELDS])>,
    scope: rtrb::Consumer<f32>,
    sr: u32,
    channels: u16,
    device: cpal::Device,
}

struct InputRig {
    _stream: cpal::Stream,
    channels: u16,
    /// Kanäle, die aufgenommen werden (1 oder 2)
    count: u16,
    ring: Arc<Mutex<rtrb::Consumer<f32>>>,
    take: Arc<Mutex<Vec<f32>>>,
    stop: Arc<AtomicBool>,
    name: String,
}

fn unity() -> f32 {
    1.0
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ClipSpec {
    pub buffer: String,
    pub start: f64,
    pub offset: f64,
    pub duration: f64,
    #[serde(default = "unity")]
    pub gain: f32,
    #[serde(default)]
    pub fade_in: f64,
    #[serde(default)]
    pub fade_out: f64,
    #[serde(default)]
    pub in_shape: String,
    #[serde(default)]
    pub out_shape: String,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TrackSpec {
    pub id: String,
    pub gain: f32,
    pub pan: f32,
    /// Fader der Routing-Ordner (wirkt nach Meter und Sends)
    #[serde(default = "unity")]
    pub bus: f32,
    /// Send A/B linear, PRE-Schalter
    #[serde(default)]
    pub sends: [f32; AUX_COUNT],
    #[serde(default)]
    pub pre: [bool; AUX_COUNT],
    /// Nur Returns: bekommt Signal
    #[serde(default)]
    pub active: bool,
    /// Mithören über den Kanalzug (MON_OFF/MON_AUTO/MON_INPUT), nur die scharfe Spur
    #[serde(default)]
    pub monitor: u8,
    pub stereo: bool,
    /// Routing-Ordner (Bus): eigener Kanalzug ohne Clips, Eingang = seine Spuren
    #[serde(default)]
    pub folder: bool,
    /// Ausgang: id des Routing-Ordners, in dem die Spur steckt (None = Summe)
    #[serde(default)]
    pub out: Option<String>,
    pub clips: Vec<ClipSpec>,
    /// EQ und Kanal-Kompressor
    #[serde(default)]
    pub strip: StripSpec,
    /// FX-Rack
    #[serde(default)]
    pub fx: Vec<FxUnitSpec>,
    /// Instrument-Plugin (höchstens ein Modul, type "plugin", id "inst"): Klang aus `notes`
    #[serde(default)]
    pub inst: Vec<FxUnitSpec>,
    /// Noten der MIDI-Clips auf der Zeitleiste (nur mit Instrument-Plugin)
    #[serde(default)]
    pub notes: Vec<NoteSpec>,
    /// Eingebauter KOLOSS: spielt live gespielte Tasten (Clips kommen vorab gerechnet)
    #[serde(default)]
    pub koloss: Option<KolossSpec>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MixSpec {
    pub tracks: Vec<TrackSpec>,
    /// AUX-Returns (id "aux:0", "aux:1"): stereo, ohne Clips, Eingang = Sends der Spuren
    #[serde(default)]
    pub returns: Vec<TrackSpec>,
    pub master_gain: f32,
}

impl MixSpec {
    fn find_mut(&mut self, id: &str) -> Option<&mut TrackSpec> {
        self.tracks.iter_mut().chain(self.returns.iter_mut()).find(|t| t.id == id)
    }
}

/// Routing-Ordner im Mix: Reihenfolge der Kanäle, Bus-Schienen und Laufzeitausgleich
struct Routing<'a> {
    /// Index in MixSpec.tracks je Kanal: erst Spuren, dann Ordner von innen nach außen
    order: Vec<usize>,
    /// Bus-Schiene je Routing-Ordner (id)
    bus: HashMap<String, usize>,
    by_id: HashMap<&'a str, &'a TrackSpec>,
    /// Längster Weg bis zur Summe (Samples)
    max: usize,
}

impl<'a> Routing<'a> {
    fn new(tracks: &'a [TrackSpec]) -> Self {
        let by_id: HashMap<&str, &TrackSpec> = tracks.iter().map(|t| (t.id.as_str(), t)).collect();
        let mut r = Self {
            order: vec![],
            bus: HashMap::new(),
            by_id,
            max: 0,
        };
        // Ordner nach Tiefe: der innerste zuerst, damit er vor dem äußeren gerechnet ist
        let mut folders: Vec<(usize, usize)> = tracks
            .iter()
            .enumerate()
            .filter(|(_, t)| t.folder)
            .map(|(i, t)| (r.chain(t).len(), i))
            .collect();
        folders.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        for (j, &(_, i)) in folders.iter().enumerate() {
            r.bus.insert(tracks[i].id.clone(), j);
        }
        r.order = (0..tracks.len()).filter(|&i| !tracks[i].folder).chain(folders.iter().map(|f| f.1)).collect();
        r.max = tracks.iter().filter(|t| !t.folder).map(|t| r.path(t)).max().unwrap_or(0);
        r
    }

    /// Routing-Ordner, durch die die Spur nacheinander läuft (innerster zuerst, wie busChain)
    fn chain(&self, t: &TrackSpec) -> Vec<&'a TrackSpec> {
        let mut out: Vec<&TrackSpec> = vec![];
        let mut next = t.out.as_deref();
        while let Some(b) = next.and_then(|id| self.by_id.get(id)).filter(|b| b.folder) {
            // Schutz gegen Kreise in kaputten Daten
            if out.iter().any(|x| x.id == b.id) || b.id == t.id {
                break;
            }
            out.push(b);
            next = b.out.as_deref();
        }
        out
    }

    /// Weg bis zur Summe (Samples): eigenes Rack und die Racks der Routing-Ordner (wie planPdc)
    fn path(&self, t: &TrackSpec) -> usize {
        rack_latency(&t.fx) + rack_latency(&t.inst) + self.chain(t).iter().map(|b| rack_latency(&b.fx)).sum::<usize>()
    }

    /// Bus-Schiene, in die der Kanal spielt (None = Summe)
    fn out(&self, t: &TrackSpec) -> Option<usize> {
        self.chain(t).first().and_then(|b| self.bus.get(&b.id).copied())
    }
}

impl TrackParams {
    /// Pegel, Sends und PRE aus der Oberfläche übernehmen
    pub(super) fn store_levels(&self, gain: f32, pan: f32, bus: f32, sends: [f32; AUX_COUNT], pre: [bool; AUX_COUNT], active: bool) {
        self.gain.store(gain);
        self.pan.store(pan);
        self.bus.store(bus);
        for j in 0..AUX_COUNT {
            self.sends[j].store(sends[j]);
            self.pre[j].store(pre[j], Ordering::Relaxed);
        }
        self.active.store(active, Ordering::Relaxed);
    }
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StripUpdate {
    pub id: String,
    pub strip: StripSpec,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ParamSpec {
    pub id: String,
    pub gain: f32,
    pub pan: f32,
    /// Fader der Routing-Ordner (wirkt nach Meter und Sends)
    #[serde(default = "unity")]
    pub bus: f32,
    /// Send A/B linear, PRE-Schalter
    #[serde(default)]
    pub sends: [f32; AUX_COUNT],
    #[serde(default)]
    pub pre: [bool; AUX_COUNT],
    /// Nur Returns: bekommt Signal
    #[serde(default)]
    pub active: bool,
    /// Mithören über den Kanalzug (MON_OFF/MON_AUTO/MON_INPUT)
    #[serde(default)]
    pub monitor: u8,
}

#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Poll {
    pub playing: bool,
    /// Hörbare Position (s): gerechnete Position minus Ausgangslatenz
    pub pos: f64,
    /// Je Spur [Spitze L, RMS L, Spitze R, RMS R]
    pub meters: HashMap<String, [f32; 4]>,
    /// Je Spur größte Pegelreduktion des Kanal-Kompressors (dB) seit dem letzten Abruf
    pub gr: HashMap<String, f32>,
    /// Pegelreduktion der Rack-Module (dB), Schlüssel "Spur-ID/Modul-ID", nur rechnende Module
    pub fx: HashMap<String, f32>,
    /// Frisch gelernte Rauschbilder der DENOISER-Module (dB je Band), Schlüssel "Spur-ID/Modul-ID"
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub learn: HashMap<String, Vec<f32>>,
    pub master: [f32; 4],
    /// Pegelreduktion (dB) von Bus-Kompressor und Limiter seit dem letzten Abruf
    pub master_gr: [f32; 2],
    pub input: [f32; 4],
    /// Lautheits-Messblöcke seit dem letzten Abruf: hinter dem Limiter, am Master-Eingang
    pub loud: [Vec<f64>; 2],
    /// Spektrum-Samples (Mitte hinter dem Limiter), nur mit set_scope(true)
    pub scope: Vec<f32>,
    pub xruns: u32,
    pub recording: bool,
    pub rec_seconds: f64,
    /// Ein Plugin wurde in seinem Editor verstellt (Zustand fürs Speichern abholen)
    pub plugins_dirty: bool,
    /// Module, deren Plugin nicht lädt: "Spur-ID/Modul-ID" → Grund
    pub plugin_errors: HashMap<String, String>,
    pub error: Option<String>,
}

pub struct Engine {
    cfg: AudioConfig,
    shared: Arc<Shared>,
    out: Option<OutputRig>,
    input: Option<InputRig>,
    buffers: HashMap<String, Arc<AudioBuf>>,
    /// Klang fürs Vorhören (eigener Platz: drop_buffers soll ihn nicht wegräumen)
    preview_buf: Option<Arc<AudioBuf>>,
    params: HashMap<String, Arc<TrackParams>>,
    next_key: u32,
    /// Meter der Rack-Module je Spur (Schlüssel aus unit_key)
    fx_meters: HashMap<String, HashMap<u64, Arc<SlotMeter>>>,
    /// Neue Impulsantworten für Hall-Module, erst nach einer Pause im Drehen (wie IR_DEBOUNCE)
    ir_jobs: Vec<IrJob>,
    /// Zuletzt geschickte Master-Sektion (wird nach einem Neustart der Streams wieder eingespielt)
    master: Option<MasterSpec>,
    last_mix: Option<MixSpec>,
    /// Loop-Bereich der laufenden Wiedergabe (für output_after_input)
    last_lp: Option<(f64, f64)>,
    metro: Metro,
    host_name: String,
    error: Option<String>,
    /// ASIO-Geräteliste, gelesen in restart() während kein Treiber geladen ist. ASIO erlaubt nur
    /// einen geladenen Treiber pro Prozess: läuft ein Stream, bricht cpals Aufzählung beim ersten
    /// fremden Treiber ab und zeigt nur den aktiven (oder gar keinen) an.
    asio_cache: Option<HostInfo>,
    /// Laufende VST3/CLAP-Instanzen der Rack-Module
    pub plugins: PluginHost,
}

fn host_by_name(name: &str) -> Option<cpal::Host> {
    let id = cpal::available_hosts().into_iter().find(|h| h.name().eq_ignore_ascii_case(name))?;
    cpal::host_from_id(id).ok()
}

/// Bevorzugte Schnittstelle: ASIO unter Windows (falls ein Treiber installiert ist), sonst die
/// Vorgabe des Systems (Linux: PipeWire, sonst ALSA)
fn default_host() -> cpal::Host {
    #[cfg(target_os = "windows")]
    {
        if let Ok(h) = cpal::host_from_id(HostId::Asio) {
            if h.output_devices().map(|mut d| d.next().is_some()).unwrap_or(false) {
                return h;
            }
        }
    }
    cpal::default_host()
}

fn device_info(d: &cpal::Device, input: bool) -> Option<DeviceInfo> {
    let configs: Vec<_> = if input {
        d.supported_input_configs().ok()?.collect()
    } else {
        d.supported_output_configs().ok()?.collect()
    };
    if configs.is_empty() {
        return None;
    }
    let channels = configs.iter().map(|c| c.channels()).max().unwrap_or(0);
    let mut rates: Vec<u32> = [44_100, 48_000, 88_200, 96_000, 176_400, 192_000]
        .into_iter()
        .filter(|r| configs.iter().any(|c| c.contains_rate(*r)))
        .collect();
    rates.dedup();
    let (mut bmin, mut bmax) = (None, None);
    for c in &configs {
        if let SupportedBufferSize::Range { min, max } = c.buffer_size() {
            bmin = Some(bmin.map_or(*min, |m: u32| m.min(*min)));
            bmax = Some(bmax.map_or(*max, |m: u32| m.max(*max)));
        }
    }
    Some(DeviceInfo {
        id: d.id().map(|i| i.to_string()).unwrap_or_default(),
        name: d.to_string(),
        channels,
        rates,
        buffer_min: bmin,
        buffer_max: bmax,
    })
}

fn host_info(host: &cpal::Host) -> HostInfo {
    let outputs = host
        .output_devices()
        .map(|ds| ds.filter_map(|d| device_info(&d, false)).collect())
        .unwrap_or_default();
    let inputs = host
        .input_devices()
        .map(|ds| ds.filter_map(|d| device_info(&d, true)).collect())
        .unwrap_or_default();
    HostInfo {
        name: host.id().name().to_string(),
        outputs,
        inputs,
    }
}

fn is_asio(host: &cpal::Host) -> bool {
    host.id().name() == "ASIO"
}

/// ASIO-Treiber, die kein eigenes Interface sind, sondern andere Geräte durchreichen (FL Studio,
/// ASIO4ALL, ...). Sie stehen oft alphabetisch vorne und dürfen nicht die Vorgabe werden.
const ASIO_WRAPPERS: [&str; 9] = [
    "fl studio asio",
    "asio4all",
    "generic low latency",
    "asio2wasapi",
    "flexasio",
    "realtek asio",
    "voicemeeter",
    "magix low latency",
    "steinberg built-in",
];

fn is_asio_wrapper(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    ASIO_WRAPPERS.iter().any(|w| n.contains(w))
}

/// Vorgabe-Gerät. ASIO kennt keine Vorgabe (cpal nimmt den ersten Treiber der Liste), daher
/// das erste echte Interface vor Durchreich-Treibern
fn default_device(host: &cpal::Host, input: bool) -> Option<cpal::Device> {
    if !is_asio(host) {
        return if input { host.default_input_device() } else { host.default_output_device() };
    }
    let devices: Vec<cpal::Device> = if input {
        host.input_devices().ok()?.collect()
    } else {
        host.output_devices().ok()?.collect()
    };
    let pos = devices.iter().position(|d| !is_asio_wrapper(&d.to_string())).unwrap_or(0);
    devices.into_iter().nth(pos)
}

fn find_device(host: &cpal::Host, id: Option<&str>, input: bool) -> Option<cpal::Device> {
    if let Some(id) = id {
        if let Ok(did) = id.parse::<cpal::DeviceId>() {
            if let Some(d) = host.device_by_id(&did) {
                return Some(d);
            }
        }
    }
    default_device(host, input)
}

/// Unterstützte Konfiguration mit Wunsch-Samplerate wählen; Formate nach Güte (f32 zuerst)
fn pick_config(
    configs: Vec<cpal::SupportedStreamConfigRange>,
    default: Option<cpal::SupportedStreamConfig>,
    rate: Option<u32>,
) -> Option<(cpal::SupportedStreamConfig, SupportedBufferSize)> {
    let rate = rate.or(default.as_ref().map(|d| d.sample_rate()))?;
    let rank = |f: SampleFormat| match f {
        SampleFormat::F32 => 0,
        SampleFormat::I32 => 1,
        SampleFormat::I24 => 2,
        SampleFormat::I16 => 3,
        _ => 9,
    };
    let want_ch = default.as_ref().map(|d| d.channels());
    let mut cands: Vec<_> = configs.into_iter().filter(|c| c.contains_rate(rate) && rank(c.sample_format()) < 9).collect();
    cands.sort_by_key(|c| {
        (
            rank(c.sample_format()),
            if Some(c.channels()) == want_ch { 0 } else { 1 },
            std::cmp::Reverse(c.channels()),
        )
    });
    let c = cands.into_iter().next()?;
    let bs = *c.buffer_size();
    Some((c.with_sample_rate(rate), bs))
}

fn buffer_for(want: Option<u32>, range: SupportedBufferSize) -> cpal::BufferSize {
    match (want, range) {
        (Some(n), SupportedBufferSize::Range { min, max }) => cpal::BufferSize::Fixed(n.clamp(min, max)),
        (Some(n), SupportedBufferSize::Unknown) => cpal::BufferSize::Fixed(n),
        _ => cpal::BufferSize::Default,
    }
}

/// Kanäle eines Mixes bauen (Spuren, Routing-Ordner, Returns in Rechen-Reihenfolge) samt
/// Laufzeitausgleich. params: Live-Werte je Kanal, rack: FX-Rack je Kanal. Liefert die Kanäle und
/// die längste Laufzeit (Samples). Live-Mix und Offline-Rendern bauen gleich.
pub(super) fn build_tracks(
    spec: &MixSpec,
    buffers: &HashMap<String, Arc<AudioBuf>>,
    sr: f64,
    mut params: impl FnMut(&TrackSpec) -> Arc<TrackParams>,
    mut rack: impl FnMut(&str, &[FxUnitSpec]) -> Rack,
) -> (Vec<TrackMix>, i64) {
    let routing = Routing::new(&spec.tracks);
    let frames = |s: f64| (s * sr).round() as i64;
    let mut tracks = vec![];
    let returns = spec.returns.iter().enumerate().map(|(j, t)| (t, Some(j)));
    let ordered = routing.order.iter().map(|&i| (&spec.tracks[i], None));
    for (t, ret) in ordered.chain(returns) {
        let p = params(t);
        let clips = t
            .clips
            .iter()
            .filter_map(|c| {
                let buf = buffers.get(&c.buffer)?.clone();
                Some(ClipPlay {
                    buf,
                    start: frames(c.start),
                    offset: frames(c.offset),
                    len: frames(c.duration),
                    gain: c.gain,
                    fade_in: frames(c.fade_in),
                    fade_out: frames(c.fade_out),
                    in_shape: FadeShape::parse(&c.in_shape),
                    out_shape: FadeShape::parse(&c.out_shape),
                })
            })
            .collect();
        let r = Box::new(rack(&t.id, &t.fx));
        let inst = t.inst.first().and_then(|u| u.plug.clone()).map(|plug| Instrument::new(plug, &t.notes, sr));
        let koloss = t
            .koloss
            .as_ref()
            .filter(|_| inst.is_none() && !t.folder && ret.is_none())
            .map(|k| KolossLive::new(k, sr, MAX_BLOCK));
        let tm = TrackMix::new(p, t.stereo, clips, sr, t.strip.settings(), r)
            .with_instrument(inst)
            .with_koloss(koloss);
        tracks.push(match ret {
            // Returns: kein Laufzeitausgleich (wie im Browser)
            Some(j) => tm.into_return(j),
            // Routing-Ordner: kein eigener Ausgleich, den tragen ihre Spuren
            None if t.folder => tm.into_bus(routing.bus[&t.id]).routed_to(routing.out(t)),
            None => tm.with_pdc(routing.max - routing.path(t)).routed_to(routing.out(t)),
        });
    }
    (tracks, routing.max as i64)
}

impl Engine {
    fn new(cfg: AudioConfig) -> Self {
        let mut e = Self {
            cfg,
            shared: Arc::new(Shared::new()),
            out: None,
            input: None,
            buffers: HashMap::new(),
            preview_buf: None,
            params: HashMap::new(),
            next_key: 0,
            fx_meters: HashMap::new(),
            ir_jobs: Vec::new(),
            master: None,
            last_mix: None,
            last_lp: None,
            metro: Metro::default(),
            host_name: String::new(),
            error: None,
            asio_cache: None,
            plugins: PluginHost::default(),
        };
        e.restart();
        e
    }

    /// Alle Schnittstellen mit ihren Geräten. Für ASIO die Liste aus restart(), solange ein
    /// ASIO-Stream läuft (siehe asio_cache)
    pub fn list_hosts(&mut self) -> Vec<HostInfo> {
        let asio_busy = self.out.is_some() && self.host_name == "ASIO";
        let mut out = vec![];
        for id in cpal::available_hosts() {
            let Ok(host) = cpal::host_from_id(id) else { continue };
            if is_asio(&host) && asio_busy {
                if let Some(c) = &self.asio_cache {
                    out.push(c.clone());
                    continue;
                }
            }
            let info = host_info(&host);
            if is_asio(&host) && !asio_busy {
                self.asio_cache = Some(info.clone());
            }
            out.push(info);
        }
        out
    }

    fn host(&self) -> cpal::Host {
        self.cfg.host.as_deref().and_then(host_by_name).unwrap_or_else(default_host)
    }

    /// Streams nach den Einstellungen (neu) aufbauen
    fn restart(&mut self) {
        let was_input = self.input.as_ref().map(|i| i.count);
        self.close_input();
        self.out = None;
        self.shared = Arc::new(Shared::new());
        self.error = None;
        // Jetzt ist kein ASIO-Treiber geladen: einzige Gelegenheit, alle Treiber aufzuzählen
        let host = self.host();
        if is_asio(&host) {
            self.asio_cache = Some(host_info(&host));
        }
        match self.open_output(None) {
            Ok(rig) => self.out = Some(rig),
            Err(e) => self.error = Some(e),
        }
        // Plugins auf die (vielleicht neue) Samplerate; noch rechnet kein Rack mit ihnen
        let sr = self.sr();
        self.plugins.set_rate(sr);
        // Mix, Master und Metronom wieder einspielen
        if let Some(spec) = self.last_mix.take() {
            self.set_mix(spec);
        }
        if let Some(m) = self.master.take() {
            self.set_master(m);
        }
        let m = self.metro;
        self.send(Cmd::Metronome(m));
        if let Some(n) = was_input {
            if let Err(e) = self.open_input(n) {
                self.error = Some(e);
            }
        }
    }

    /// Ausgabe öffnen; `device`: dieses Gerät statt neu suchen (ASIO zählt bei laufendem Treiber nicht
    /// alle Geräte auf)
    fn open_output(&mut self, device: Option<cpal::Device>) -> Result<OutputRig, String> {
        let host = self.host();
        self.host_name = host.id().name().to_string();
        let device = match device {
            Some(d) => d,
            None => find_device(&host, self.cfg.output.as_deref(), false).ok_or("Kein Ausgabegerät gefunden")?,
        };
        let configs = device.supported_output_configs().map_err(|e| e.to_string())?.collect();
        let (sc, range) = pick_config(configs, device.default_output_config().ok(), self.cfg.sample_rate)
            .or_else(|| pick_config(device.supported_output_configs().ok()?.collect(), device.default_output_config().ok(), None))
            .ok_or("Keine passende Ausgabe-Konfiguration")?;
        let config = StreamConfig {
            channels: sc.channels(),
            sample_rate: sc.sample_rate(),
            buffer_size: buffer_for(self.cfg.buffer, range),
        };
        let (cmd_tx, cmd_rx) = rtrb::RingBuffer::new(256);
        let (gb_tx, gb_rx) = rtrb::RingBuffer::new(256);
        let (loud_tx, loud_rx) = rtrb::RingBuffer::new(512);
        let (scope_tx, scope_rx) = rtrb::RingBuffer::new(16384);
        let state = OutState {
            cmds: cmd_rx,
            garbage: gb_tx,
            loud: loud_tx,
            scope: scope_tx,
            mix: Box::new(Mix::new(vec![])),
            master: Box::new(Master::new(
                config.sample_rate as f64,
                Box::new(Rack::new(&[], config.sample_rate as f64, &mut HashMap::new())),
            )),
            shared: self.shared.clone(),
            pos: 0,
            playing: false,
            lp: None,
            metro: Metro::default(),
            click: Click::idle(),
            bus: [vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]],
            channels: config.channels as usize,
            first_out: self.cfg.out_channel as usize,
            sr: config.sample_rate as f64,
            punch: None,
            mon: MonitorIn::new(),
            preview: None,
        };
        let shared = self.shared.clone();
        let err = move |e: cpal::Error| {
            if e.kind() == cpal::ErrorKind::Xrun {
                shared.xruns.fetch_add(1, Ordering::Relaxed);
            } else if let Ok(mut g) = shared.error.lock() {
                *g = Some(e.to_string());
            }
        };
        macro_rules! build {
            ($t:ty) => {{
                let mut st = state;
                device.build_output_stream::<$t, _, _>(config, move |d: &mut [$t], info| st.process(d, info), err, Some(Duration::from_secs(5)))
            }};
        }
        let stream = match sc.sample_format() {
            SampleFormat::F32 => build!(f32),
            SampleFormat::I32 => build!(i32),
            SampleFormat::I24 => build!(cpal::I24),
            SampleFormat::I16 => build!(i16),
            f => return Err(format!("Sample-Format {f} wird nicht unterstützt")),
        }
        .map_err(|e| format!("Ausgabe lässt sich nicht öffnen: {e}"))?;
        stream.play().map_err(|e| e.to_string())?;
        Ok(OutputRig {
            _stream: stream,
            cmds: cmd_tx,
            garbage: gb_rx,
            loud: loud_rx,
            scope: scope_rx,
            sr: config.sample_rate,
            channels: config.channels,
            device,
        })
    }

    fn open_input(&mut self, count: u16) -> Result<(), String> {
        let Some(out) = &self.out else { return Err("Keine Ausgabe aktiv".into()) };
        let sr = out.sr;
        let host = self.host();
        // ASIO: Ein- und Ausgang sind dasselbe Gerät
        // (ein zweiter Treiber lässt sich nicht laden, solange der Ausgang läuft)
        let device = match &self.cfg.input {
            _ if is_asio(&host) => Some(out.device.clone()),
            Some(id) => find_device(&host, Some(id), true),
            None => host.default_input_device(),
        }
        .ok_or("Kein Eingangsgerät gefunden")?;
        let configs = device.supported_input_configs().map_err(|e| e.to_string())?.collect();
        let (sc, range) = pick_config(configs, device.default_input_config().ok(), Some(sr)).ok_or(format!("Eingang kann nicht mit {sr} Hz laufen"))?;
        let config = StreamConfig {
            channels: sc.channels(),
            sample_rate: sr,
            buffer_size: buffer_for(self.cfg.buffer, range),
        };
        // 4 s Puffer zwischen Audio-Thread und Hilfs-Thread
        let (tx, rx) = rtrb::RingBuffer::new(sr as usize * 4 * 2);
        let first = (self.cfg.in_channel as usize).min(config.channels as usize - 1);
        let count = if count == 2 && config.channels as usize - first >= 2 { 2 } else { 1 };
        // Mithör-Ring: 16384 Frames L/R, der Ausgang hält davon nur ein bis zwei Blöcke vor
        let (mon_tx, mon_rx) = rtrb::RingBuffer::new(16384 * 2);
        let state = InState {
            ring: tx,
            mon: mon_tx,
            shared: self.shared.clone(),
            channels: config.channels as usize,
            first,
            count,
            sr: sr as f64,
            started: false,
            scratch: vec![0.0; 1024],
        };
        let shared = self.shared.clone();
        let err = move |e: cpal::Error| {
            if e.kind() == cpal::ErrorKind::Xrun {
                shared.xruns.fetch_add(1, Ordering::Relaxed);
            } else if let Ok(mut g) = shared.error.lock() {
                *g = Some(format!("Eingang: {e}"));
            }
        };
        macro_rules! build {
            ($t:ty) => {{
                let mut st = state;
                device.build_input_stream::<$t, _, _>(config, move |d: &[$t], info| st.process(d, info), err, Some(Duration::from_secs(5)))
            }};
        }
        let stream = match sc.sample_format() {
            SampleFormat::F32 => build!(f32),
            SampleFormat::I32 => build!(i32),
            SampleFormat::I24 => build!(cpal::I24),
            SampleFormat::I16 => build!(i16),
            f => return Err(format!("Sample-Format {f} wird nicht unterstützt")),
        }
        .map_err(|e| format!("Eingang lässt sich nicht öffnen: {e}"))?;
        stream.play().map_err(|e| e.to_string())?;
        if is_asio(&host) {
            self.output_after_input();
        }
        self.send(Cmd::Monitor(Box::new(mon_rx)));
        let ring = Arc::new(Mutex::new(rx));
        let take = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        {
            // Hilfs-Thread: leert den Ring, damit er auch bei ruckelnder Oberfläche nie überläuft
            let (ring, take, stop, shared) = (ring.clone(), take.clone(), stop.clone(), self.shared.clone());
            thread::Builder::new()
                .name("fastdaw-rec".into())
                .spawn(move || {
                    while !stop.load(Ordering::Relaxed) {
                        drain(&ring, &take, &shared);
                        thread::sleep(Duration::from_millis(10));
                    }
                })
                .map_err(|e| e.to_string())?;
        }
        self.input = Some(InputRig {
            _stream: stream,
            channels: config.channels,
            count: count as u16,
            ring,
            take,
            stop,
            name: device.to_string(),
        });
        Ok(())
    }

    /// ASIO ruft die Callbacks aller Streams nacheinander auf, in der Reihenfolge, in der sie angelegt
    /// wurden (asio-sys: buffer_switch_time_info). Läuft der Ausgang vor dem Eingang, kommt das Mithören
    /// erst einen Block später an. Deshalb den Ausgang hinter dem Eingang neu anlegen: die Puffer
    /// des Treibers bleiben, nur der Callback wird neu eingereiht. Mix, Master, Metronom und eine
    /// laufende Wiedergabe werden wieder eingespielt.
    fn output_after_input(&mut self) {
        let Some(old) = self.out.take() else { return };
        let playing = self.shared.playing.load(Ordering::Relaxed);
        let pos = self.shared.render_pos.load(Ordering::Relaxed);
        let device = old.device.clone();
        drop(old);
        match self.open_output(Some(device)) {
            Ok(rig) => self.out = Some(rig),
            Err(e) => {
                self.error = Some(e);
                return;
            }
        }
        if let Some(spec) = self.last_mix.take() {
            self.set_mix(spec);
        }
        if let Some(m) = self.master.take() {
            self.set_master(m);
        }
        let m = self.metro;
        self.send(Cmd::Metronome(m));
        if playing {
            let sr = self.sr();
            self.start(pos as f64 / sr, self.last_lp, None);
        }
    }

    fn close_input(&mut self) {
        if let Some(i) = self.input.take() {
            i.stop.store(true, Ordering::Relaxed);
        }
        self.shared.recording.store(false, Ordering::Release);
    }

    fn send(&mut self, cmd: Cmd) {
        if let Some(out) = &mut self.out {
            let _ = out.cmds.push(cmd);
        }
    }

    fn collect_garbage(&mut self) {
        if let Some(out) = &mut self.out {
            while out.garbage.pop().is_ok() {}
        }
    }

    fn sr(&self) -> f64 {
        self.out.as_ref().map_or(48_000.0, |o| o.sr as f64)
    }

    pub fn status(&self) -> AudioStatus {
        let s = &self.shared;
        let err = self.error.clone().or_else(|| s.error.lock().ok().and_then(|g| g.clone()));
        AudioStatus {
            running: self.out.is_some(),
            host: self.host_name.clone(),
            output: self.out.as_ref().map(|o| o.device.to_string()).unwrap_or_default(),
            input: self.input.as_ref().map(|i| i.name.clone()).unwrap_or_default(),
            sample_rate: self.out.as_ref().map_or(0, |o| o.sr),
            buffer: self.cfg.buffer,
            block: s.block.load(Ordering::Relaxed),
            out_channels: self.out.as_ref().map_or(0, |o| o.channels),
            in_channels: self.input.as_ref().map_or(0, |i| i.channels),
            out_latency_ms: s.out_latency_ns.load(Ordering::Relaxed) as f64 / 1e6,
            in_latency_ms: s.in_latency_ns.load(Ordering::Relaxed) as f64 / 1e6,
            xruns: s.xruns.load(Ordering::Relaxed),
            error: err,
            config: self.cfg.clone(),
        }
    }

    pub fn configure(&mut self, cfg: AudioConfig) -> AudioStatus {
        self.cfg = cfg;
        self.restart();
        self.status()
    }

    pub fn upload(&mut self, id: String, channels: usize, data: &[u8]) -> Result<(), String> {
        // 1 oder 2 für Aufnahmen, 4 für Automationstabellen (offline.rs)
        if channels == 0 || channels > 4 {
            return Err("1 bis 4 Kanäle".into());
        }
        let samples: Vec<f32> = data.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
        let frames = samples.len() / channels;
        let chans = (0..channels).map(|c| samples[c * frames..(c + 1) * frames].to_vec()).collect();
        self.buffers.insert(id, Arc::new(AudioBuf { channels: chans, frames }));
        Ok(())
    }

    /// Klang fürs Vorhören laden (Kanäle hintereinander, f32 wie upload)
    pub fn preview_load(&mut self, channels: usize, data: &[u8]) -> Result<(), String> {
        if channels == 0 || channels > 2 {
            return Err("1 oder 2 Kanäle".into());
        }
        let samples: Vec<f32> = data.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
        let frames = samples.len() / channels;
        let chans = (0..channels).map(|c| samples[c * frames..(c + 1) * frames].to_vec()).collect();
        self.preview_buf = Some(Arc::new(AudioBuf { channels: chans, frames }));
        Ok(())
    }

    /// Geladenen Klang vorhören. loop_len/from in Sekunden (loop_len 0 = One-Shot)
    pub fn preview_play(&mut self, gain: f32, loop_len: f64, sync: bool, from: f64, bpm: f64) -> Result<(), String> {
        self.collect_garbage();
        let buf = self.preview_buf.clone().ok_or("Kein Klang zum Vorhören geladen")?;
        let sr = self.sr();
        let v = PreviewVoice::new(
            buf,
            gain,
            (loop_len * sr).round().max(0.0) as usize,
            sync,
            (from * sr).round().max(0.0) as usize,
            bpm,
            sr,
        );
        self.send(Cmd::Preview(Some(Box::new(v))));
        Ok(())
    }

    pub fn preview_stop(&mut self) {
        self.send(Cmd::Preview(None));
    }

    pub fn preview_gain(&mut self, gain: f32) {
        self.send(Cmd::PreviewGain(gain));
    }

    pub fn buffer_ids(&self) -> Vec<String> {
        self.buffers.keys().cloned().collect()
    }

    /// Aufnahmen vergessen, die keine Spur mehr braucht (der Mix hält eigene Referenzen)
    pub fn drop_buffers(&mut self, keep: Vec<String>) {
        let keep: std::collections::HashSet<_> = keep.into_iter().collect();
        self.buffers.retain(|k, _| keep.contains(k));
    }

    pub fn set_mix(&mut self, mut spec: MixSpec) {
        self.collect_garbage();
        let sr = self.sr();
        for t in spec.tracks.iter_mut().chain(spec.returns.iter_mut()) {
            self.plugins.attach(&t.id, &mut t.fx, sr);
            self.plugins.attach(&t.id, &mut t.inst, sr);
        }
        let mut ids = std::collections::HashSet::new();
        let params = &mut self.params;
        let key = &mut self.next_key;
        let fx_meters = &mut self.fx_meters;
        let (tracks, latency) = build_tracks(
            &spec,
            &self.buffers,
            sr,
            |t| {
                ids.insert(t.id.clone());
                let p = params
                    .entry(t.id.clone())
                    .or_insert_with(|| {
                        *key += 1;
                        Arc::new(TrackParams::new(t.gain, t.pan, *key))
                    })
                    .clone();
                p.store_levels(t.gain, t.pan, t.bus, t.sends, t.pre, t.active);
                p.monitor.store(t.monitor.min(MON_INPUT), Ordering::Relaxed);
                p
            },
            |id, units| {
                let meters = fx_meters.entry(id.to_string()).or_default();
                meters.retain(|k, _| units.iter().any(|u| u.key() == *k));
                Rack::new(units, sr, meters)
            },
        );
        self.params.retain(|k, _| ids.contains(k));
        self.fx_meters.retain(|k, _| ids.contains(k));
        self.update_monitor();
        self.shared.master_gain.store(spec.master_gain);
        self.last_mix = Some(spec);
        let mut mix = Mix::new(tracks);
        mix.latency = latency;
        self.send(Cmd::SetMix(Box::new(mix)));
        self.prune_plugins();
    }

    /// Plugin-Instanzen freigeben, die in keinem Rack mehr stecken
    fn prune_plugins(&mut self) {
        let mut keep = std::collections::HashSet::new();
        if let Some(spec) = &self.last_mix {
            for t in spec.tracks.iter().chain(&spec.returns) {
                keep.extend(t.fx.iter().chain(&t.inst).filter(|u| u.plugin.is_some()).map(|u| plughost::key(&t.id, &u.id)));
            }
        }
        if let Some(m) = &self.master {
            keep.extend(m.fx.iter().filter(|u| u.plugin.is_some()).map(|u| plughost::key(MASTER_ID, &u.id)));
        }
        self.plugins.prune(&keep);
    }

    /// EQ/Kompressor-Regler: nur die Einstellungen schicken, der Mix bleibt
    pub fn set_strips(&mut self, strips: Vec<StripUpdate>) {
        for u in strips {
            if let Some(p) = self.params.get(&u.id) {
                self.send(Cmd::Strip {
                    key: p.key,
                    settings: u.strip.settings(),
                });
            }
            if let Some(spec) = &mut self.last_mix {
                if let Some(t) = spec.tracks.iter_mut().find(|t| t.id == u.id) {
                    t.strip = u.strip;
                }
            }
        }
    }

    /// FX-Rack einer Spur: nur Werte/IN → einzelne Befehle, sonst neues Rack
    pub fn set_fx(&mut self, id: String, mut units: Vec<FxUnitSpec>) {
        let sr = self.sr();
        self.plugins.attach(&id, &mut units, sr);
        if id == MASTER_ID {
            if let Some(m) = &mut self.master {
                let old = std::mem::replace(&mut m.fx, units.clone());
                self.update_rack(MASTER_KEY, id, &old, units);
            }
            self.prune_plugins();
            return;
        }
        let Some(key) = self.params.get(&id).map(|p| p.key) else {
            return;
        };
        let is_return = self.last_mix.as_ref().is_some_and(|m| m.returns.iter().any(|t| t.id == id));
        let Some(t) = self.last_mix.as_mut().and_then(|m| m.find_mut(&id)) else {
            return;
        };
        if !is_return && rack_latency(&t.fx) != rack_latency(&units) {
            // Andere Laufzeit: Ausgleich aller Spuren ändert sich, also den ganzen Mix neu bauen
            t.fx = units;
            if let Some(spec) = self.last_mix.clone() {
                self.set_mix(spec);
            }
            return;
        }
        let old = std::mem::replace(&mut t.fx, units);
        let units = t.fx.clone();
        self.update_rack(key, id, &old, units);
        self.prune_plugins();
    }

    /// Neue Einstellungen des KOLOSS einer Spur: gehen direkt an die laufende Engine (Stimmen klingen
    /// weiter); hatte die Spur noch keinen KOLOSS, wird der Mix neu gebaut
    pub fn set_koloss(&mut self, id: String, spec: KolossSpec) {
        let Some(t) = self.last_mix.as_mut().and_then(|m| m.find_mut(&id)) else {
            return;
        };
        let had = t.koloss.is_some();
        t.koloss = Some(spec.clone());
        if !had {
            if let Some(spec) = self.last_mix.clone() {
                self.set_mix(spec);
            }
            return;
        }
        let Some(key) = self.params.get(&id).map(|p| p.key) else {
            return;
        };
        let mut p = Box::new(spec.params);
        p.sanitize();
        self.send(Cmd::Koloss { key, params: p, bpm: spec.bpm });
    }

    /// Live gespielte Taste an das Instrument-Plugin einer Spur (vel 0 = loslassen)
    pub fn note(&mut self, id: &str, pitch: u8, vel: u8) {
        if let Some(key) = self.params.get(id).map(|p| p.key) {
            self.send(Cmd::Note {
                key,
                pitch: pitch.min(127),
                vel: vel.min(127),
            });
        }
    }

    /// Zustände der Plugins fürs Projekt (Base64), nur verstellte oder alle
    pub fn plugin_states(&mut self, all: bool) -> HashMap<String, String> {
        self.plugins.take_states(all)
    }

    pub fn plugin(&self, key: &str) -> Option<Arc<crate::plugins::Plugin>> {
        self.plugins.get(key)
    }

    /// Nach einer neuen Plugin-Suche: Module, deren Plugin nicht lud, noch einmal versuchen
    pub fn plugins_retry(&mut self) {
        self.plugins.retry();
        if let Some(spec) = self.last_mix.clone() {
            self.set_mix(spec);
        }
        if let Some(m) = self.master.clone() {
            self.set_master(m);
        }
    }

    /// Export/Bounce vorbereiten: eigener Mix samt Plugins, gerendert wird außerhalb der Engine
    pub fn prepare_render(&mut self, spec: super::offline::RenderSpec) -> Result<super::offline::OfflineJob, String> {
        let sr = self.sr();
        super::offline::OfflineJob::new(spec, &mut self.buffers, sr)
    }

    /// Spektrum-Samples mitschicken (Mastering-Konsole offen)
    pub fn set_scope(&mut self, on: bool) {
        self.shared.scope_on.store(on, Ordering::Relaxed);
    }

    /// Master-Sektion: Einstellungen als Befehl, Rack wie bei einer Spur
    pub fn set_master(&mut self, mut spec: MasterSpec) {
        let sr = self.sr();
        self.plugins.attach(MASTER_ID, &mut spec.fx, sr);
        self.send(Cmd::Master(spec.settings));
        let old = self.master.take().map(|m| m.fx);
        let units = spec.fx.clone();
        self.master = Some(spec);
        match old {
            Some(old) => self.update_rack(MASTER_KEY, MASTER_ID.into(), &old, units),
            None => {
                let rack = Box::new(Rack::new(&units, self.sr(), self.fx_meters.entry(MASTER_ID.into()).or_default()));
                self.send(Cmd::Rack { key: MASTER_KEY, rack });
            }
        }
        self.prune_plugins();
    }

    /// Gleiche Module in gleicher Reihenfolge: nur Werte/IN schicken, sonst neues Rack
    fn update_rack(&mut self, key: u32, id: String, old: &[FxUnitSpec], units: Vec<FxUnitSpec>) {
        let sr = self.sr();
        let same = old.len() == units.len() && old.iter().zip(&units).all(|(a, b)| a.id == b.id && a.kind == b.kind && a.same_extra(b));
        if same {
            for (u, o) in units.iter().zip(old) {
                if let (Some(p), Some(q)) = (u.params(), o.params()) {
                    if p.kind == FxKind::Reverb && reverb_ir(&p) != reverb_ir(&q) {
                        let (kind, decay) = reverb_ir(&p);
                        self.ir_jobs.retain(|j| !(j.key == key && j.unit == u.key()));
                        self.ir_jobs.push(IrJob {
                            key,
                            unit: u.key(),
                            kind,
                            decay,
                            due: Instant::now() + IR_DEBOUNCE,
                        });
                    }
                }
                if u.on != o.on || u.params != o.params {
                    self.send(Cmd::Unit {
                        key,
                        unit: u.key(),
                        on: u.on,
                        params: u.params(),
                    });
                }
            }
            return;
        }
        let meters = self.fx_meters.entry(id).or_default();
        meters.retain(|k, _| units.iter().any(|u| u.key() == *k));
        let rack = Box::new(Rack::new(&units, sr, meters));
        self.send(Cmd::Rack { key, rack });
    }

    pub fn set_params(&mut self, params: Vec<ParamSpec>, master_gain: f32) {
        for p in params {
            if let Some(t) = self.params.get(&p.id) {
                t.store_levels(p.gain, p.pan, p.bus, p.sends, p.pre, p.active);
                t.monitor.store(p.monitor.min(MON_INPUT), Ordering::Relaxed);
            }
            // Auch im gemerkten Mix, damit ein Neustart der Streams die Werte behält
            if let Some(t) = self.last_mix.as_mut().and_then(|m| m.find_mut(&p.id)) {
                t.gain = p.gain;
                t.pan = p.pan;
                t.bus = p.bus;
                t.sends = p.sends;
                t.pre = p.pre;
                t.active = p.active;
                t.monitor = p.monitor;
            }
        }
        self.update_monitor();
        self.shared.master_gain.store(master_gain);
        if let Some(spec) = &mut self.last_mix {
            spec.master_gain = master_gain;
        }
    }

    /// Hört eine Spur den Eingang mit? Nur dann füllt der Eingangs-Callback den Mithör-Ring
    fn update_monitor(&mut self) {
        let on = self.params.values().any(|p| p.monitor.load(Ordering::Relaxed) > 0);
        self.shared.monitor_on.store(on, Ordering::Relaxed);
    }

    pub fn play(&mut self, from: f64, lp: Option<(f64, f64)>) {
        self.start(from, lp, None);
    }

    fn start(&mut self, from: f64, lp: Option<(f64, f64)>, punch: Option<(f64, f64)>) {
        self.last_lp = lp;
        let sr = self.sr();
        let f = |s: f64| (s * sr).round().clamp(i64::MIN as f64 / 2.0, i64::MAX as f64 / 2.0) as i64;
        self.send(Cmd::Play {
            from: f(from),
            lp: lp.map(|(a, b)| (f(a), f(b))),
            punch: punch.map(|(a, b)| (f(a), f(b))),
        });
    }

    pub fn stop(&mut self) {
        self.shared.recording.store(false, Ordering::Release);
        self.send(Cmd::Stop);
    }

    pub fn metronome(&mut self, on: bool, bpm: f64, beats: u32, count_in_until: Option<f64>) {
        let sr = self.sr();
        self.metro = Metro {
            on,
            bpm,
            beats,
            count_in_until: count_in_until.map(|s| (s * sr).round() as i64),
        };
        let m = self.metro;
        self.send(Cmd::Metronome(m));
    }

    /// Fällige Impulsantworten rechnen und an den Audio-Thread geben
    fn run_ir_jobs(&mut self) {
        let now = Instant::now();
        let sr = self.sr();
        let (due, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut self.ir_jobs).into_iter().partition(|j| j.due <= now);
        self.ir_jobs = rest;
        for j in due {
            let conv = build_convolver(j.kind, j.decay, sr);
            self.send(Cmd::Ir {
                key: j.key,
                unit: j.unit,
                conv,
            });
        }
    }

    pub fn poll(&mut self) -> Poll {
        self.run_ir_jobs();
        self.collect_garbage();
        if self.plugins.latency_changed() {
            // Ein Plugin rechnet jetzt mit anderer Laufzeit: Ausgleich neu planen
            if let Some(spec) = self.last_mix.clone() {
                self.set_mix(spec);
            }
        }
        let s = &self.shared;
        let sr = self.sr();
        let side = |m: &Meter| {
            let (pl, rl) = m.l.take();
            let (pr, rr) = m.r.take();
            [pl, rl, pr, rr]
        };
        let meters = self.params.iter().map(|(id, p)| (id.clone(), side(&p.meter))).collect();
        let gr = self.params.iter().map(|(id, p)| (id.clone(), p.take_reduction())).collect();
        let fx = self
            .fx_meters
            .iter()
            .filter_map(|(id, m)| {
                if id == MASTER_ID {
                    return self.master.as_ref().map(|s| (id.as_str(), &s.fx, m));
                }
                let spec = self.last_mix.as_ref()?;
                spec.tracks.iter().chain(&spec.returns).find(|t| &t.id == id).map(|t| (t.id.as_str(), &t.fx, m))
            })
            .flat_map(|(id, fx, m)| fx.iter().filter_map(move |u| Some((format!("{id}/{}", u.id), m.get(&u.key())?.take()))))
            .collect();
        // Gelernte Rauschbilder (DENOISER): Schlüssel wie oben, nur Module, die gerade fertig gelernt haben
        let learn = self
            .fx_meters
            .iter()
            .filter_map(|(id, m)| {
                if id == MASTER_ID {
                    return self.master.as_ref().map(|s| (id.as_str(), &s.fx, m));
                }
                let spec = self.last_mix.as_ref()?;
                spec.tracks.iter().chain(&spec.returns).find(|t| &t.id == id).map(|t| (t.id.as_str(), &t.fx, m))
            })
            .flat_map(|(id, fx, m)| {
                fx.iter()
                    .filter(|u| u.kind == "denoise")
                    .filter_map(move |u| Some((format!("{id}/{}", u.id), m.get(&u.key())?.take_learned()?)))
            })
            .collect();
        let mut loud: [Vec<f64>; 2] = [vec![], vec![]];
        let mut scope = vec![];
        if let Some(out) = &mut self.out {
            while let Ok((which, b)) = out.loud.pop() {
                loud[which as usize & 1].extend_from_slice(&b);
            }
            let n = out.scope.slots();
            if n > 0 {
                if let Ok(chunk) = out.scope.read_chunk(n) {
                    let (a, b) = chunk.as_slices();
                    // Nur die letzten SCOPE_MAX Samples schicken
                    let all: Vec<f32> = a.iter().chain(b).copied().collect();
                    chunk.commit_all();
                    scope = all[all.len().saturating_sub(SCOPE_MAX)..].to_vec();
                }
            }
        }
        let lat = s.out_latency_ns.load(Ordering::Relaxed) as f64 / 1e9;
        let rec_seconds = self
            .input
            .as_ref()
            .map_or(0.0, |i| i.take.lock().map(|t| t.len()).unwrap_or(0) as f64 / i.count.max(1) as f64 / sr);
        Poll {
            learn,
            playing: s.playing.load(Ordering::Relaxed),
            pos: s.render_pos.load(Ordering::Relaxed) as f64 / sr - lat,
            meters,
            gr,
            fx,
            master_gr: s.master_gr.take(),
            master: side(&s.master),
            input: side(&s.input),
            loud,
            scope,
            xruns: s.xruns.load(Ordering::Relaxed),
            recording: s.recording.load(Ordering::Relaxed),
            rec_seconds,
            plugins_dirty: self.plugins.any_dirty(),
            plugin_errors: self.plugins.errors(),
            error: s.error.lock().ok().and_then(|g| g.clone()).or_else(|| self.error.clone()),
        }
    }

    /// Eingang öffnen (für Pegel und Aufnahme). count = 2 für eine Stereo-Spur.
    pub fn open_mic(&mut self, count: u16) -> Result<u16, String> {
        if let Some(i) = &self.input {
            // Gleiche Wahl, oder stereo gewünscht, aber das Gerät hat nur einen Kanal: bleibt offen
            if i.count == count || (count == 2 && i.count == 1 && i.channels < 2) {
                return Ok(i.count);
            }
            self.close_input();
        }
        self.open_input(count)?;
        Ok(self.input.as_ref().map_or(0, |i| i.count))
    }

    pub fn close_mic(&mut self) {
        self.close_input();
    }

    /// Aufnahme scharf schalten und Wiedergabe starten (Vorlauf liegt schon in `from`).
    /// punch: Aufnahme-Bereich (s); dort hört eine Spur mit Auto Input den Eingang statt sich selbst
    pub fn start_recording(&mut self, from: f64, lp: Option<(f64, f64)>, punch: Option<(f64, f64)>) -> Result<(), String> {
        let Some(i) = &self.input else { return Err("Eingang ist nicht offen".into()) };
        drain(&i.ring, &i.take, &self.shared);
        if let Ok(mut t) = i.take.lock() {
            t.clear();
        }
        self.shared.rec_first.store(i64::MIN, Ordering::Release);
        self.shared.rec_overflow.store(0, Ordering::Relaxed);
        self.shared.recording.store(true, Ordering::Release);
        self.start(from, lp, punch);
        Ok(())
    }

    /// Aufnahme beenden: Kopf (Kanäle, erstes Sample in s) + Samples kanalweise, f32 little endian
    pub fn stop_recording(&mut self) -> Vec<u8> {
        self.shared.recording.store(false, Ordering::Release);
        self.send(Cmd::Stop);
        let Some(i) = &self.input else { return vec![] };
        // Der Eingangs-Callback hört beim nächsten Block auf; den Rest aus dem Ring holen
        thread::sleep(Duration::from_millis(30));
        let mut take = i.take.lock().map(|mut t| std::mem::take(&mut *t)).unwrap_or_default();
        if let Ok(mut r) = i.ring.lock() {
            while let Ok(v) = r.pop() {
                take.push(v);
            }
        }
        let count = i.count.max(1) as usize;
        let frames = take.len() / count;
        let first = self.shared.rec_first.load(Ordering::Acquire);
        let start = if first == i64::MIN { f64::NAN } else { first as f64 / self.sr() };
        let mut out = Vec::with_capacity(16 + frames * count * 4);
        out.extend_from_slice(&(count as u32).to_le_bytes());
        out.extend_from_slice(&self.shared.rec_overflow.load(Ordering::Relaxed).to_le_bytes());
        out.extend_from_slice(&start.to_le_bytes());
        for c in 0..count {
            for f in 0..frames {
                out.extend_from_slice(&take[f * count + c].to_le_bytes());
            }
        }
        out
    }

    /// Erstes Sample der laufenden Aufnahme (s), sobald bekannt
    pub fn recording_start(&self) -> Option<f64> {
        let first = self.shared.rec_first.load(Ordering::Acquire);
        (first != i64::MIN).then(|| first as f64 / self.sr())
    }
}

fn drain(ring: &Mutex<rtrb::Consumer<f32>>, take: &Mutex<Vec<f32>>, shared: &Shared) {
    let Ok(mut r) = ring.lock() else { return };
    let n = r.slots();
    if n == 0 {
        return;
    }
    let Ok(chunk) = r.read_chunk(n) else { return };
    if shared.recording.load(Ordering::Acquire) || shared.rec_first.load(Ordering::Acquire) != i64::MIN {
        if let Ok(mut t) = take.lock() {
            let (a, b) = chunk.as_slices();
            t.extend_from_slice(a);
            t.extend_from_slice(b);
        }
    }
    chunk.commit_all();
}

// ---------------------------------------------------------------------------------------------
// Zugang aus den Tauri-Befehlen
// ---------------------------------------------------------------------------------------------

type Job = Box<dyn FnOnce(&mut Engine) + Send>;

#[derive(Clone)]
pub struct EngineHandle {
    tx: mpsc::Sender<Job>,
}

impl EngineHandle {
    pub fn start(cfg: AudioConfig) -> Self {
        let (tx, rx) = mpsc::channel::<Job>();
        thread::Builder::new()
            .name("fastdaw-engine".into())
            .spawn(move || {
                let mut engine = Engine::new(cfg);
                while let Ok(job) = rx.recv() {
                    job(&mut engine);
                }
            })
            .expect("Engine-Thread");
        Self { tx }
    }

    /// Führt f im Steuer-Thread aus, ohne zu warten (live gespielte Tasten)
    pub fn post(&self, f: impl FnOnce(&mut Engine) + Send + 'static) -> Result<(), String> {
        self.tx.send(Box::new(f)).map_err(|_| "Engine läuft nicht".to_string())
    }

    /// Führt f im Steuer-Thread aus und wartet auf das Ergebnis
    pub fn call<R: Send + 'static>(&self, f: impl FnOnce(&mut Engine) -> R + Send + 'static) -> Result<R, String> {
        let (rtx, rrx) = mpsc::sync_channel(1);
        self.tx
            .send(Box::new(move |e| {
                let _ = rtx.send(f(e));
            }))
            .map_err(|_| "Engine läuft nicht".to_string())?;
        rrx.recv().map_err(|_| "Engine antwortet nicht".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asio_default_skips_wrappers() {
        assert!(is_asio_wrapper("FL Studio ASIO"));
        assert!(is_asio_wrapper("ASIO4ALL v2"));
        assert!(is_asio_wrapper("Realtek ASIO"));
        assert!(!is_asio_wrapper("Universal Audio Volt"));
        assert!(!is_asio_wrapper("Focusrite USB ASIO"));
    }

    /// Routing-Ordner: innere vor äußeren rechnen, Bus-Schienen, Laufzeitausgleich über den Ordner
    #[test]
    fn routing_orders_folders_and_plans_pdc() {
        let t = |id: &str, folder: bool, out: Option<&str>, tube: bool| {
            let fx = if tube {
                r#"[{"id":"tb","type":"tube","on":true,"params":{"mix":100}}]"#
            } else {
                "[]"
            };
            let out = out.map(|o| format!("\"{o}\"")).unwrap_or("null".into());
            let json = format!(r#"{{"id":"{id}","gain":1,"pan":0,"stereo":true,"folder":{folder},"out":{out},"clips":[],"fx":{fx}}}"#);
            serde_json::from_str::<TrackSpec>(&json).unwrap()
        };
        // Außen-Ordner A (mit TUBE) enthält Innen-Ordner B; Spur 1 in B, Spur 2 in A, Spur 3 frei
        let tracks = vec![
            t("A", true, None, true),
            t("B", true, Some("A"), false),
            t("1", false, Some("B"), false),
            t("2", false, Some("A"), false),
            t("3", false, None, false),
        ];
        let r = Routing::new(&tracks);
        let ids: Vec<&str> = r.order.iter().map(|&i| tracks[i].id.as_str()).collect();
        assert_eq!(ids, ["1", "2", "3", "B", "A"]);
        assert_eq!(r.bus["B"], 0);
        assert_eq!(r.bus["A"], 1);
        assert_eq!(r.out(&tracks[2]), Some(0));
        assert_eq!(r.out(&tracks[3]), Some(1));
        assert_eq!(r.out(&tracks[1]), Some(1));
        assert_eq!(r.out(&tracks[0]), None);
        // TUBE im Ordner A: Spuren darin tragen seine Laufzeit, Spur 3 wartet so lange
        assert_eq!(r.max, 192);
        assert_eq!(r.path(&tracks[2]), 192);
        assert_eq!(r.path(&tracks[4]), 0);
        // Ordner, die es im Mix nicht gibt (ausgeblendet), gehen auf die Summe
        let lone = vec![t("x", false, Some("weg"), false)];
        assert_eq!(Routing::new(&lone).out(&lone[0]), None);
    }

    /// So schickt die Oberfläche eine Spur (NativeEngine.buildSpec): Rack und Kanalzug kommen an
    #[test]
    fn track_spec_from_ui_json() {
        let json = r#"{"id":"t1","gain":1,"pan":0,"stereo":false,"clips":[],
            "strip":{"model":"brit","eqOn":true,"filters":[],"comp":{"on":true,"preEq":false,"threshold":-20,"ratio":4,"attack":3,"release":300,"makeup":0}},
            "fx":[{"id":"u1","type":"opto","on":true,"params":{"gain":6,"peak":40,"mode":0}},{"id":"u2","type":"future","on":false,"params":{"rate":3}}]}"#;
        let t: TrackSpec = serde_json::from_str(json).unwrap();
        assert_eq!(t.fx.len(), 2);
        let p = t.fx[0].params().unwrap();
        assert_eq!(&p.v[..3], &[6.0, 40.0, 0.0]);
        assert!(t.fx[1].params().is_none());
        assert!(t.strip.settings().comp.on);
    }

    /// Mix mit AUX-Returns, wie ihn NativeEngine.buildSpec schickt (Returns ohne Kanalzug)
    #[test]
    fn mix_spec_with_returns_from_ui_json() {
        let json = r#"{"tracks":[{"id":"t1","gain":1,"pan":0,"bus":0.5,"sends":[0.7,0],"pre":[true,false],"active":false,"stereo":false,"clips":[],
            "strip":{"model":"brit","eqOn":false,"filters":[],"comp":{"on":false,"preEq":false,"threshold":-20,"ratio":4,"attack":3,"release":300,"makeup":0}},"fx":[]}],
            "returns":[{"id":"aux:0","stereo":true,"clips":[],"fx":[{"id":"r","type":"reverb","on":true,"params":{"mix":100}}],"gain":1,"pan":0,"bus":1,"sends":[0,0],"pre":[false,false],"active":true}],
            "masterGain":1}"#;
        let m: MixSpec = serde_json::from_str(json).unwrap();
        assert_eq!(m.tracks[0].sends, [0.7, 0.0]);
        assert!(m.tracks[0].pre[0] && m.returns[0].active);
        assert_eq!(m.tracks[0].bus, 0.5);
        assert_eq!(m.returns[0].fx[0].params().unwrap().kind, FxKind::Reverb);
    }

    /// Master-Sektion, wie NativeEngine.pushMaster sie schickt
    #[test]
    fn master_spec_from_ui_json() {
        let json = r#"{"comp":{"on":true,"threshold":-12,"ratio":4,"attack":10,"release":0,"makeup":2},"width":{"on":false,"amount":120},
            "limiter":{"on":true,"gain":3,"ceiling":-0.3},"fx":[{"id":"m1","type":"tape","on":true,"params":{}}],"mono":false}"#;
        let m: MasterSpec = serde_json::from_str(json).unwrap();
        assert!(m.settings.comp.on && m.settings.limiter.on && !m.settings.mono);
        assert_eq!(m.settings.width.amount, 120.0);
        assert_eq!(m.fx.len(), 1);
    }

    /// Schleife über JACK (Ausgang → Eingang): liegt der aufgenommene Klick an der richtigen
    /// Stelle der Zeitleiste? Braucht einen laufenden JACK-Server, z. B. `jackd -d dummy`.
    /// Start: `cargo test -- --ignored --nocapture loopback`
    #[test]
    #[ignore]
    fn loopback_alignment_jack() {
        let mut e = Engine::new(AudioConfig {
            host: Some("JACK".into()),
            ..Default::default()
        });
        assert!(e.out.is_some(), "Ausgabe: {:?}", e.error);
        let sr = e.sr();
        let mut click = vec![0.0f32; sr as usize];
        let at = (sr * 0.1) as usize;
        click[at] = 1.0;
        click[at + 1] = -1.0;
        let bytes: Vec<u8> = click.iter().flat_map(|v| v.to_le_bytes()).collect();
        e.upload("c".into(), 1, &bytes).unwrap();
        e.set_mix(MixSpec {
            tracks: vec![TrackSpec {
                id: "t".into(),
                gain: 1.0,
                pan: 0.0,
                monitor: 0,
                stereo: false,
                clips: vec![ClipSpec {
                    buffer: "c".into(),
                    start: 1.0,
                    offset: 0.0,
                    duration: 1.0,
                    gain: 1.0,
                    fade_in: 0.0,
                    fade_out: 0.0,
                    in_shape: String::new(),
                    out_shape: String::new(),
                }],
                strip: Default::default(),
                fx: vec![],
                inst: vec![],
                notes: vec![],
                koloss: None,
                bus: 1.0,
                sends: [0.0; AUX_COUNT],
                pre: [false; AUX_COUNT],
                active: false,
                folder: false,
                out: None,
            }],
            returns: vec![],
            master_gain: 1.0,
        });
        e.open_mic(1).unwrap();
        thread::sleep(Duration::from_millis(300));
        // Eigene Ausgänge auf eigene Eingänge legen (nur unsere Ports, nicht system:)
        let ports = String::from_utf8(std::process::Command::new("jack_lsp").output().unwrap().stdout).unwrap();
        let ours: Vec<&str> = ports.lines().filter(|l| !l.starts_with("system:")).collect();
        eprintln!("Ports: {ours:?}");
        let outs: Vec<&str> = ours.iter().copied().filter(|p| p.contains("out")).collect();
        let ins: Vec<&str> = ours.iter().copied().filter(|p| p.contains("in")).collect();
        for o in &outs {
            for i in &ins {
                let _ = std::process::Command::new("jack_connect").args([o, i]).status();
            }
        }
        e.start_recording(0.0, None, None).unwrap();
        thread::sleep(Duration::from_millis(2500));
        let raw = e.stop_recording();
        let count = u32::from_le_bytes(raw[0..4].try_into().unwrap()) as usize;
        let start = f64::from_le_bytes(raw[8..16].try_into().unwrap());
        let data: Vec<f32> = raw[16..].chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
        let frames = data.len() / count;
        let (idx, peak) = data[..frames]
            .iter()
            .enumerate()
            .fold((0, 0.0f32), |a, (i, v)| if v.abs() > a.1 { (i, v.abs()) } else { a });
        let st = e.status();
        eprintln!("Status: {st:?}");
        eprintln!("Take: {frames} Samples ab {start:.6} s, Spitze {peak} bei {idx}");
        assert!(peak > 0.3, "Klick nicht aufgenommen");
        let pos = start + idx as f64 / sr;
        // Die Schleife läuft hier ohne Wandler: Ein- und Ausgangslatenz, die der Ausgleich
        // abzieht, fallen in Wirklichkeit gar nicht an. Erwartet ist also 1,1 s minus Roundtrip.
        let rtl = (st.in_latency_ms + st.out_latency_ms) / 1000.0;
        let err_ms = (pos - (1.1 - rtl)) * 1000.0;
        eprintln!("Klick auf der Zeitleiste bei {pos:.6} s, Abweichung {err_ms:.3} ms");
        // Ein Block Toleranz (JACK-Schleife im selben Zyklus oder einen später)
        assert!(err_ms.abs() < st.block as f64 / sr * 1000.0 + 0.5, "Abweichung {err_ms} ms");
    }
    /// Mithör-Ring wie im Ausgabe-Callback: Eingangsblöcke rein, Ausgabeblöcke raus. Gibt die
    /// Verzögerung (Frames) zwischen Eingang und Ausgang zurück und zählt Leerläufe nach dem Anlauf.
    fn monitor_run(cycles: usize, frames: usize, mut order: impl FnMut(usize) -> bool) -> (usize, usize) {
        let (mut tx, rx) = rtrb::RingBuffer::<f32>::new(16384 * 2);
        let mut m = MonitorIn::new();
        m.ring = Some(Box::new(rx));
        let mut t_in = 0usize;
        let mut t_out = 0usize;
        let mut delay = 0;
        let mut gaps = 0;
        let push = |tx: &mut rtrb::Producer<f32>, t: &mut usize| {
            for _ in 0..frames {
                let _ = tx.push(*t as f32);
                let _ = tx.push(*t as f32);
                *t += 1;
            }
        };
        for c in 0..cycles {
            let in_first = order(c);
            if in_first {
                push(&mut tx, &mut t_in);
            }
            m.prepare(frames, frames);
            m.read(frames);
            let v = m.buf[0][frames - 1];
            if c > cycles / 2 {
                if v == 0.0 {
                    gaps += 1;
                } else {
                    delay = t_out + frames - 1 - v as usize;
                }
            }
            t_out += frames;
            if !in_first {
                push(&mut tx, &mut t_in);
            }
        }
        (delay, gaps)
    }

    #[test]
    fn monitor_ring_adds_no_delay_when_input_runs_first() {
        // ASIO nach output_after_input: Eingang vor Ausgang im selben Takt
        assert_eq!(monitor_run(400, 64, |_| true), (0, 0));
        // Ausgang zuerst: genau ein Block
        assert_eq!(monitor_run(400, 64, |_| false), (64, 0));
        // Wechselnde Reihenfolge (getrennte Threads): kein Dauer-Leerlauf, höchstens zwei Blöcke
        let (d, gaps) = monitor_run(4000, 64, |c| (c * 7919) % 3 != 0);
        assert!(d <= 128 && gaps == 0, "Verzögerung {d}, Leerläufe {gaps}");
    }

    /// Alte Samples im Ring (Mithören erst später eingeschaltet) fallen sofort weg
    #[test]
    fn monitor_ring_drops_stale_input() {
        let (mut tx, rx) = rtrb::RingBuffer::<f32>::new(16384 * 2);
        for i in 0..8000 {
            tx.push(i as f32).unwrap();
            tx.push(i as f32).unwrap();
        }
        let mut m = MonitorIn::new();
        m.ring = Some(Box::new(rx));
        m.prepare(128, 128);
        m.read(128);
        assert_eq!(m.buf[0][0], (8000 - 128) as f32);
    }

    /// Mithören über JACK: jack_iodelay schickt ein Messsignal in unseren Eingang und misst, wann es
    /// am Ausgang wieder ankommt (durch den Kanalzug der Spur). Braucht `jackd -d dummy`.
    /// Start: `cargo test -- --ignored --nocapture monitor_latency`
    /// KOLOSS: live gespielte Taste klingt über die Engine, Regler gehen ohne Neubau durch
    /// (jackd -d dummy laufen lassen, dann `cargo test --lib -- --ignored koloss_live_jack`)
    #[test]
    #[ignore]
    fn koloss_live_jack() {
        let mut e = Engine::new(AudioConfig {
            host: Some("JACK".into()),
            ..Default::default()
        });
        assert!(e.out.is_some(), "Ausgabe: {:?}", e.error);
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/koloss.json");
        let f: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let params = f["cases"].as_array().unwrap().iter().find(|c| c["name"] == "STRAHL").unwrap()["params"].clone();
        // Ohne Hall und Echo: sonst trägt der Ausklang den alten Pegel weiter
        let mut params = params;
        params["fx"]["reverb"]["on"] = false.into();
        params["fx"]["delay"]["on"] = false.into();
        let track = serde_json::json!({"id": "t", "gain": 1, "pan": 0, "stereo": true, "clips": [], "koloss": {"params": params, "bpm": 120}});
        e.set_mix(MixSpec {
            tracks: vec![serde_json::from_value(track).unwrap()],
            returns: vec![],
            master_gain: 1.0,
        });
        let peak = |e: &mut Engine, ms: u64| {
            thread::sleep(Duration::from_millis(ms));
            e.poll().meters.get("t").map(|m| m[0].max(m[2])).unwrap_or(0.0)
        };
        peak(&mut e, 200);
        assert!(peak(&mut e, 200) == 0.0, "ohne Taste still");
        e.note("t", 60, 100);
        assert!(peak(&mut e, 400) > 0.01);
        // Gehaltener Ton (Sustain)
        let on = peak(&mut e, 200);
        eprintln!("Taste gehalten: Spitze {on}");
        assert!(on > 0.01);
        // Regler: Pegel -24 dB, die Stimme klingt weiter (leiser)
        let mut p2: KolossSpec = serde_json::from_value(serde_json::json!({"params": params, "bpm": 120})).unwrap();
        p2.params.level = -24.0;
        e.set_koloss("t".into(), p2);
        peak(&mut e, 300);
        let quiet = peak(&mut e, 200);
        eprintln!("nach -24 dB: Spitze {quiet}");
        assert!(quiet > 0.0 && quiet < on * 0.2);
        e.note("t", 60, 0);
        peak(&mut e, 4000);
        assert!(peak(&mut e, 300) < 1e-4, "klingt aus");
    }

    #[test]
    #[ignore]
    fn monitor_latency_jack() {
        let mut e = Engine::new(AudioConfig {
            host: Some("JACK".into()),
            ..Default::default()
        });
        assert!(e.out.is_some(), "Ausgabe: {:?}", e.error);
        e.set_mix(MixSpec {
            tracks: vec![serde_json::from_str(r#"{"id":"t","gain":1,"pan":0,"stereo":false,"clips":[],"monitor":1}"#).unwrap()],
            returns: vec![],
            master_gain: 1.0,
        });
        e.open_mic(1).unwrap();
        let mut io = std::process::Command::new("stdbuf")
            .args(["-o0", "jack_iodelay"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        thread::sleep(Duration::from_millis(500));
        let ports = String::from_utf8(std::process::Command::new("jack_lsp").output().unwrap().stdout).unwrap();
        let ours: Vec<&str> = ports.lines().filter(|l| !l.starts_with("system:") && !l.starts_with("jack_delay")).collect();
        eprintln!("Ports: {ours:?}");
        for p in &ours {
            let (a, b) = if p.contains("in") { ("jack_delay:out", *p) } else { (*p, "jack_delay:in") };
            let _ = std::process::Command::new("jack_connect").args([a, b]).status();
        }
        thread::sleep(Duration::from_millis(3000));
        let _ = io.kill();
        let out = io.wait_with_output().unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        let last = text.lines().rev().find(|l| l.contains("total roundtrip")).unwrap_or("").to_string();
        let st = e.status();
        eprintln!("Status: Block {} bei {} Hz", st.block, st.sample_rate);
        eprintln!("jack_iodelay: {last}");
        let frames: f64 = last.split_whitespace().next().and_then(|v| v.parse().ok()).expect("kein Messwert");
        // Ohne Wandler (dummy): eine Schleife direkt von jack_delay:out nach jack_delay:in misst schon
        // einen Block (JACK löst die Rückkopplung mit einem Zyklus auf). Was darüber liegt, kommt von uns:
        // ein Block, weil JACK unseren Ausgangs-Client vor dem Eingangs-Client rechnet (bei ASIO
        // reiht output_after_input den Ausgang hinter den Eingang, dort kommt nichts dazu).
        let extra = frames - st.block as f64;
        eprintln!("Mithören: {extra} Frames zusätzlich");
        // JACK2 rechnet unverbundene Clients parallel: Ein- und Ausgang kommen in wechselnder Reihenfolge,
        // der Ring braucht dann Vorrat. Mehr als zwei Blöcke sollen es nicht werden.
        assert!(
            extra <= 2.0 * st.block as f64 + 1.0,
            "Mithören verzögert um {extra} Frames (Block {})",
            st.block
        );
    }
}
