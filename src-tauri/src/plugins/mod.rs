//! Fremde Plugins (VST3 und CLAP) im FX-Rack der Desktop-App.
//!
//! Ein Plugin-Modul im Rack (FxUnit mit type "plugin") nennt Format, Pfad und Kennung des
//! Plugins und trägt seinen gespeicherten Zustand. Die Engine hält je Modul eine laufende Instanz
//! (Plugin), Schlüssel "Spur-ID/Modul-ID". Racks werden bei jeder Änderung neu gebaut, die
//! Instanz bleibt und wird nur weitergereicht.
//!
//! Threads: Laden, Aktivieren, Zustand und Editor laufen im Haupt-Thread (mainthread::run), das
//! Rechnen im Audio-Thread. Ein Merker (busy) sorgt dafür, dass nie beides gleichzeitig an die
//! Audio-Seite geht: Der Audio-Thread greift nur zu, wenn er frei ist, sonst reicht er das Signal
//! unverändert durch.
//!
//! Die Plugin-Suche (scan.rs) läuft in einem eigenen Prozess, damit ein abstürzendes Plugin nicht
//! die App mitnimmt.

pub mod clap;
pub mod editor;
pub mod host;
pub mod mainthread;
pub mod scan;
pub mod vst3;

#[cfg(target_os = "linux")]
pub mod runloop;

use std::cell::UnsafeCell;
use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};

use serde::{Deserialize, Serialize};

/// Größter Block, den die Engine auf einmal rechnet (mix::MAX_BLOCK)
pub const MAX_BLOCK: usize = crate::audio::mix::MAX_BLOCK;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Vst3,
    Clap,
}

/// Welches Plugin ein Modul lädt (FxUnit.plugin in src/fx/types.ts)
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PluginRef {
    pub format: Format,
    /// Datei oder Bundle (.vst3 / .clap)
    pub path: String,
    /// VST3: Klassen-ID (32 Hex-Zeichen), CLAP: Plugin-ID
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub vendor: String,
    /// Gespeicherter Zustand (Base64), nur beim Laden gebraucht
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
}

impl PluginRef {
    /// Dasselbe Plugin (ohne Zustand)
    pub fn same_plugin(&self, o: &PluginRef) -> bool {
        self.format == o.format && self.id == o.id && self.path == o.path
    }
}

/// Fenster, in das ein Plugin seinen Editor setzt
#[derive(Clone, Copy, Debug)]
pub enum ParentWindow {
    #[allow(dead_code)]
    Win32(*mut c_void),
    #[allow(dead_code)]
    X11(u64),
}

/// Was der Editor eines Plugins vom Fenster drumherum will (Rückrufe kommen im Haupt-Thread)
pub struct EditorHost {
    /// Neue Größe des Inhalts in Pixeln; false, wenn das Fenster nicht mitkann
    pub resize: Box<dyn Fn(u32, u32) -> bool + Send + Sync>,
    /// Plugin hat seinen Editor selbst geschlossen
    pub closed: Box<dyn Fn() + Send + Sync>,
}

/// Was ein Plugin über den Ablauf wissen kann (Tempo für synchronisierte Echos usw.)
#[derive(Clone, Copy, Debug)]
pub struct Transport {
    pub playing: bool,
    /// Position in Samples
    pub pos: i64,
    pub bpm: f64,
    pub sr: f64,
}

thread_local! {
    /// Ablauf des Threads, der gerade rechnet: Audio-Thread (live) oder Offline-Rendern (Export,
    /// Bounce). Beide rechnen ihre Plugins im eigenen Thread, so stört der Export die Wiedergabe nicht.
    static TRANSPORT: std::cell::Cell<(bool, i64, f64)> = const { std::cell::Cell::new((false, 0, 0.0)) };
}

/// Vor jedem Block, im rechnenden Thread
pub fn set_transport(playing: bool, pos: i64, bpm: f64) {
    TRANSPORT.with(|t| t.set((playing, pos, bpm)));
}

fn transport(sr: f64) -> Transport {
    let (playing, pos, bpm) = TRANSPORT.with(|t| t.get());
    Transport {
        playing,
        pos,
        bpm: if bpm > 0.0 { bpm } else { 120.0 },
        sr,
    }
}

/// Note für ein Instrument-Plugin, Zeit in Samples ab Blockanfang
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct NoteEvent {
    pub offset: u32,
    pub pitch: u8,
    /// Anschlag 0..1 (Note-Off: Loslass-Geschwindigkeit)
    pub vel: f32,
    pub on: bool,
}

/// Meldungen eines Plugins an die Engine (aus beliebigen Threads)
#[derive(Default)]
pub struct Flags {
    /// Zustand geändert (Regler im Editor bewegt), beim nächsten Speichern abholen
    pub dirty: AtomicBool,
    /// Laufzeit hat sich geändert: neu abfragen, Ausgleich neu planen
    pub latency_changed: AtomicBool,
    /// Plugin will neu aktiviert werden
    pub restart: AtomicBool,
    /// CLAP: on_main_thread aufrufen
    pub callback: AtomicBool,
}

/// Format-spezifischer Teil einer Instanz. Alles außer process() läuft im Haupt-Thread;
/// process() nur im Audio-Thread, und nie gleichzeitig mit activate/deactivate/destroy.
pub trait Backend: Send + Sync {
    /// Rechnet für Export/Bounce statt live (vor activate, im Haupt-Thread)
    fn set_offline(&self) {}
    fn activate(&self, sr: f64, max_block: u32) -> Result<(), String>;
    fn deactivate(&self);
    fn latency(&self) -> u32;
    fn save(&self) -> Option<Vec<u8>>;
    fn load(&self, data: &[u8]) -> Result<(), String>;
    /// Editor in parent setzen; gibt die Größe in Pixeln zurück
    fn open_editor(&self, parent: ParentWindow, scale: f64, host: Arc<EditorHost>) -> Result<(u32, u32), String>;
    /// Fenster wurde vom Benutzer auf w × h gezogen; gibt die Größe zurück, die der Editor annimmt
    fn editor_resized(&self, w: u32, h: u32) -> Option<(u32, u32)>;
    /// Darf man das Fenster des offenen Editors größer ziehen?
    fn editor_can_resize(&self) -> bool;
    fn close_editor(&self);
    /// Regelmäßig im Haupt-Thread (Rückrufe, Timer, Parameter-Abgleich)
    fn tick(&self);
    /// Rechnet n Samples, Ein- und Ausgang stereo, dazu Noten (Instrumente; nach Zeit sortiert).
    /// Im Audio-Thread.
    ///
    /// # Safety
    /// Nur aus dem Audio-Thread, exklusiv (Plugin::process sorgt dafür).
    unsafe fn process(&self, l: &mut [f32], r: &mut [f32], n: usize, t: &Transport, notes: &[NoteEvent]);
    /// Instanz freigeben (nach deactivate)
    fn destroy(&self);
}

static LIVE: AtomicUsize = AtomicUsize::new(0);
static INSTANCES: Mutex<Vec<Weak<Plugin>>> = Mutex::new(Vec::new());

pub fn live_count() -> usize {
    LIVE.load(Ordering::Relaxed)
}

/// Eine laufende Plugin-Instanz
pub struct Plugin {
    pub key: String,
    pub reference: PluginRef,
    backend: Option<Box<dyn Backend>>,
    pub flags: Arc<Flags>,
    busy: AtomicBool,
    active: AtomicBool,
    sr: AtomicU64,
    latency: AtomicU32,
    /// Stille für idle(), nur unter busy benutzt
    idle_buf: UnsafeCell<[Vec<f32>; 2]>,
    pub(crate) editor: Mutex<Option<editor::EditorWindow>>,
}

// idle_buf wird nur unter dem busy-Merker angefasst
unsafe impl Sync for Plugin {}

struct BusyGuard<'a>(&'a AtomicBool);

impl Drop for BusyGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

impl Plugin {
    /// Lädt das Plugin (im Haupt-Thread), spielt den Zustand ein und aktiviert es
    /// offline: eigene Instanz für Export/Bounce (Plugin darf sich Zeit lassen, z. B. mehr Oversampling)
    pub fn create(key: String, reference: PluginRef, state: Option<Vec<u8>>, sr: f64, offline: bool) -> Result<Arc<Plugin>, String> {
        if !std::path::Path::new(&reference.path).exists() {
            return Err("auf diesem Rechner nicht installiert".into());
        }
        let flags = Arc::new(Flags::default());
        let r = reference.clone();
        let f = flags.clone();
        let (backend, latency) = mainthread::run(move || -> Result<(Box<dyn Backend>, u32), String> {
            let b: Box<dyn Backend> = match r.format {
                Format::Vst3 => Box::new(vst3::Vst3Plugin::create(&r.path, &r.id, f)?),
                Format::Clap => Box::new(clap::ClapPlugin::create(&r.path, &r.id, f)?),
            };
            if let Some(s) = &state {
                if let Err(e) = b.load(s) {
                    eprintln!("Plugin {}: Zustand nicht geladen: {e}", r.name);
                }
            }
            if offline {
                b.set_offline();
            }
            if let Err(e) = b.activate(sr, MAX_BLOCK as u32) {
                b.destroy();
                return Err(e);
            }
            let l = b.latency();
            Ok((b, l))
        })?;
        let p = Arc::new(Plugin {
            key,
            reference,
            backend: Some(backend),
            flags,
            busy: AtomicBool::new(false),
            active: AtomicBool::new(true),
            sr: AtomicU64::new(sr.to_bits()),
            latency: AtomicU32::new(latency),
            idle_buf: UnsafeCell::new([vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]]),
            editor: Mutex::new(None),
        });
        LIVE.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut list) = INSTANCES.lock() {
            list.retain(|w| w.strong_count() > 0);
            list.push(Arc::downgrade(&p));
        }
        Ok(p)
    }

    pub(crate) fn backend(&self) -> &dyn Backend {
        self.backend.as_deref().expect("Plugin schon freigegeben")
    }

    /// Laufzeit in Samples (Ausgleich)
    pub fn latency(&self) -> usize {
        self.latency.load(Ordering::Relaxed) as usize
    }

    fn lock_audio(&self) -> BusyGuard<'_> {
        while self.busy.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed).is_err() {
            std::thread::yield_now();
        }
        BusyGuard(&self.busy)
    }

    /// Rechnet den Block an Ort und Stelle (stereo). false, wenn das Plugin gerade nicht kann
    /// (wird umkonfiguriert): dann bleibt das Signal unverändert.
    pub fn process(&self, l: &mut [f32], r: &mut [f32], n: usize) -> bool {
        self.process_notes(l, r, n, &[])
    }

    /// Wie process, mit Noten für ein Instrument (Zeiten im Block, sortiert)
    pub fn process_notes(&self, l: &mut [f32], r: &mut [f32], n: usize, notes: &[NoteEvent]) -> bool {
        if !self.active.load(Ordering::Acquire) {
            return false;
        }
        if self.busy.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed).is_err() {
            return false;
        }
        let _g = BusyGuard(&self.busy);
        mainthread::mark_audio(true);
        let t = transport(f64::from_bits(self.sr.load(Ordering::Relaxed)));
        unsafe { self.backend().process(l, r, n, &t, notes) };
        true
    }

    /// Spur ruht (gestoppt, ausgeklungen): Plugin bekommt trotzdem Stille, damit es Regler aus
    /// dem Editor übernimmt und in Ruhe weiterlaufen kann wie in jedem DAW
    pub fn idle(&self, n: usize) {
        if !self.active.load(Ordering::Acquire) {
            return;
        }
        if self.busy.compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed).is_err() {
            return;
        }
        let _g = BusyGuard(&self.busy);
        mainthread::mark_audio(true);
        let t = transport(f64::from_bits(self.sr.load(Ordering::Relaxed)));
        let [l, r] = unsafe { &mut *self.idle_buf.get() };
        let n = n.min(MAX_BLOCK);
        l[..n].fill(0.0);
        r[..n].fill(0.0);
        unsafe { self.backend().process(l, r, n, &t, &[]) };
    }

    /// Neue Samplerate (Gerät gewechselt): neu aktivieren. Im Steuer-Thread, ohne laufenden Stream.
    pub fn set_rate(self: &Arc<Self>, sr: f64) {
        if f64::from_bits(self.sr.load(Ordering::Relaxed)) == sr && self.active.load(Ordering::Relaxed) {
            return;
        }
        self.reactivate(sr);
    }

    /// Deaktivieren und wieder aktivieren (Samplerate, Wunsch des Plugins)
    pub fn reactivate(self: &Arc<Self>, sr: f64) {
        let me = self.clone();
        mainthread::run(move || {
            me.active.store(false, Ordering::Release);
            {
                let _g = me.lock_audio();
                me.backend().deactivate();
                if let Err(e) = me.backend().activate(sr, MAX_BLOCK as u32) {
                    eprintln!("Plugin {}: lässt sich nicht aktivieren: {e}", me.reference.name);
                    return;
                }
                me.sr.store(sr.to_bits(), Ordering::Relaxed);
            }
            me.latency.store(me.backend().latency(), Ordering::Relaxed);
            me.active.store(true, Ordering::Release);
        });
    }

    /// Laufzeit neu abfragen (nach Meldung des Plugins); true, wenn sie sich geändert hat
    pub fn refresh_latency(self: &Arc<Self>) -> bool {
        let me = self.clone();
        let l = mainthread::run(move || me.backend().latency());
        self.latency.swap(l, Ordering::Relaxed) != l
    }

    /// Zustand für das Projekt
    pub fn save(self: &Arc<Self>) -> Option<Vec<u8>> {
        let me = self.clone();
        mainthread::run(move || me.backend().save())
    }

    /// Im Haupt-Thread, regelmäßig
    fn tick(&self) {
        self.backend().tick();
    }
}

impl std::fmt::Debug for Plugin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Plugin({}, {})", self.key, self.reference.name)
    }
}

/// Editor einer Instanz schließen (aus jedem Thread)
pub fn editor_close(p: &Arc<Plugin>) {
    let key = p.key.clone();
    mainthread::run(move || editor::close(&key));
}

/// Editor öffnen (aus jedem Thread außer dem Haupt-Thread selbst wartend)
pub fn editor_open(p: &Arc<Plugin>, title: String) -> Result<(), String> {
    let p = p.clone();
    mainthread::run(move || editor::open(&p, &title))
}

impl Drop for Plugin {
    fn drop(&mut self) {
        LIVE.fetch_sub(1, Ordering::Relaxed);
        let Some(b) = self.backend.take() else { return };
        let editor = self.editor.lock().ok().and_then(|mut e| e.take());
        // Freigeben gehört in den Haupt-Thread; hier kann auch der Steuer-Thread sein
        let job = SendBox(b, editor);
        mainthread::post(move || {
            let SendBox(b, editor) = job;
            if let Some(e) = editor {
                b.close_editor();
                e.destroy();
            }
            b.deactivate();
            b.destroy();
        });
    }
}

struct SendBox(Box<dyn Backend>, Option<editor::EditorWindow>);
unsafe impl Send for SendBox {}

/// Alle lebenden Instanzen
pub fn instances() -> Vec<Arc<Plugin>> {
    INSTANCES.lock().map(|l| l.iter().filter_map(|w| w.upgrade()).collect()).unwrap_or_default()
}

/// Takt im Haupt-Thread: Rückrufe und Timer der Plugins, Wünsche nach Neustart
pub fn tick_all() {
    for p in instances() {
        if p.backend.is_none() {
            continue;
        }
        if p.flags.restart.swap(false, Ordering::AcqRel) {
            let sr = f64::from_bits(p.sr.load(Ordering::Relaxed));
            p.reactivate(sr);
        }
        p.tick();
    }
    #[cfg(target_os = "linux")]
    runloop::tick();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Echte Plugins aus /usr/lib/vst3 und /usr/lib/clap (z. B. Pakete lsp-plugins-vst3,
    /// lsp-plugins-clap, dragonfly-reverb): suchen, laden, rechnen, Zustand hin und zurück.
    /// cargo test -- --ignored real_plugins
    #[test]
    #[ignore]
    fn real_plugins() {
        let found = scan::scan_all(None, true, None);
        for f in &found.failed {
            eprintln!("FEHLER {}: {}", f.path, f.error);
        }
        eprintln!("{} Plugins gefunden", found.plugins.len());
        let want = std::env::var("PLUGIN_FILTER").unwrap_or_else(|_| "Dragonfly Room|Compressor Stereo|Para Equalizer x8 Stereo".into());
        let picks: Vec<_> = found.plugins.iter().filter(|p| want.split('|').any(|w| p.name.contains(w))).collect();
        assert!(!picks.is_empty(), "keine passenden Plugins installiert");
        for e in picks {
            eprintln!("--- {:?} {} / {} ({})", e.format, e.name, e.vendor, e.category);
            let r = PluginRef {
                format: e.format,
                path: e.path.clone(),
                id: e.id.clone(),
                name: e.name.clone(),
                vendor: e.vendor.clone(),
                state: None,
            };
            let p = Plugin::create("t/1".into(), r.clone(), None, 48_000.0, false).unwrap_or_else(|err| panic!("{}: {err}", e.name));
            eprintln!("Laufzeit {} Samples", p.latency());
            let mut energy = 0.0f64;
            for b in 0..200 {
                let mut l: Vec<f32> = (0..256).map(|i| (((b * 256 + i) as f32) * 0.03).sin() * 0.5).collect();
                let mut rr = l.clone();
                assert!(p.process(&mut l, &mut rr, 256));
                energy += l.iter().chain(&rr).map(|v| (*v as f64).powi(2)).sum::<f64>();
                assert!(l.iter().all(|v| v.is_finite()));
            }
            p.idle(128);
            eprintln!("Energie {energy:.2}");
            assert!(energy > 0.0, "{} gibt nichts aus", e.name);
            let state = p.save().expect("kein Zustand");
            eprintln!("Zustand {} Bytes", state.len());
            p.reactivate(44_100.0);
            drop(p);
            let q = Plugin::create("t/2".into(), r, Some(state.clone()), 48_000.0, false).unwrap();
            let again = q.save().unwrap();
            eprintln!("Zustand wieder {} Bytes", again.len());
            assert!(!again.is_empty());
        }
    }

    /// Instrument-Plugins (z. B. Surge XT als VST3 und CLAP): Note an, Klang, Note aus, Ausklang.
    /// cargo test -- --ignored real_instruments
    #[test]
    #[ignore]
    fn real_instruments() {
        let found = scan::scan_all(None, true, None);
        let want = std::env::var("PLUGIN_FILTER").unwrap_or_else(|_| "Surge XT".into());
        let picks: Vec<_> = found.plugins.iter().filter(|p| p.instrument && p.name == want).collect();
        assert!(!picks.is_empty(), "kein Instrument {want} installiert");
        for e in picks {
            eprintln!("--- {:?} {} ({})", e.format, e.name, e.category);
            let r = PluginRef {
                format: e.format,
                path: e.path.clone(),
                id: e.id.clone(),
                name: e.name.clone(),
                vendor: e.vendor.clone(),
                state: None,
            };
            let p = Plugin::create("t/inst".into(), r, None, 48_000.0, false).unwrap_or_else(|err| panic!("{}: {err}", e.name));
            let energy = |notes: &[NoteEvent], blocks: usize| {
                let mut sum = 0.0f64;
                for b in 0..blocks {
                    let mut l = vec![0.0f32; 256];
                    let mut rr = vec![0.0f32; 256];
                    assert!(p.process_notes(&mut l, &mut rr, 256, if b == 0 { notes } else { &[] }));
                    assert!(l.iter().all(|v| v.is_finite()));
                    sum += l.iter().chain(&rr).map(|v| (*v as f64).powi(2)).sum::<f64>();
                }
                sum
            };
            let quiet = energy(&[], 20);
            let on = NoteEvent {
                offset: 10,
                pitch: 60,
                vel: 0.8,
                on: true,
            };
            let playing = energy(&[on], 100);
            let off = NoteEvent {
                offset: 0,
                pitch: 60,
                vel: 0.0,
                on: false,
            };
            energy(&[off], 400);
            let after = energy(&[], 50);
            eprintln!("still {quiet:.4}, Note {playing:.2}, nach dem Ausklang {after:.6}");
            assert!(playing > 1.0, "{:?} {} spielt die Note nicht", e.format, e.name);
            assert!(after < playing * 0.01, "Note hört nicht auf");
        }
    }
}
