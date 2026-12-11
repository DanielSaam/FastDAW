//! CLAP-Plugins hosten (C-Schnittstelle, clap-sys).
//!
//! Der Host bietet: thread-check, log, state (mark_dirty), latency, params, audio-ports, gui,
//! timer-support und unter Linux posix-fd-support (für Editoren unter X11).

use std::cell::UnsafeCell;
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicPtr, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use clap_sys::audio_buffer::clap_audio_buffer;
use clap_sys::entry::clap_plugin_entry;
use clap_sys::events::*;
use clap_sys::ext::audio_ports::*;
use clap_sys::ext::gui::*;
use clap_sys::ext::latency::*;
use clap_sys::ext::log::*;
use clap_sys::ext::note_ports::*;
use clap_sys::ext::params::*;
use clap_sys::ext::posix_fd_support::*;
use clap_sys::ext::render::{clap_plugin_render, CLAP_EXT_RENDER, CLAP_RENDER_OFFLINE};
use clap_sys::ext::state::*;
use clap_sys::ext::thread_check::*;
use clap_sys::ext::timer_support::*;
use clap_sys::factory::plugin_factory::*;
use clap_sys::fixedpoint::{CLAP_BEATTIME_FACTOR, CLAP_SECTIME_FACTOR};
use clap_sys::host::clap_host;
use clap_sys::id::clap_id;
use clap_sys::plugin::{clap_plugin, clap_plugin_descriptor};
use clap_sys::process::clap_process;
use clap_sys::stream::{clap_istream, clap_ostream};
use clap_sys::version::{clap_version_is_compatible, CLAP_VERSION};

use super::scan::ScanEntry;
use super::{mainthread, Backend, EditorHost, Flags, Format, NoteEvent, ParentWindow, Transport, MAX_BLOCK};

// ---------------------------------------------------------------------------------------------
// Bibliothek
// ---------------------------------------------------------------------------------------------

struct ClapLib {
    // Bleibt geladen, solange die App läuft (Entladen ist bei vielen Plugins heikel)
    _lib: libloading::Library,
    entry: *const clap_plugin_entry,
    factory: *const clap_plugin_factory,
}

unsafe impl Send for ClapLib {}
unsafe impl Sync for ClapLib {}

static LIBS: OnceLock<Mutex<HashMap<PathBuf, Arc<ClapLib>>>> = OnceLock::new();

fn load_lib(path: &Path) -> Result<Arc<ClapLib>, String> {
    let libs = LIBS.get_or_init(Default::default);
    let mut libs = libs.lock().map_err(|_| "Bibliotheken gesperrt")?;
    if let Some(l) = libs.get(path) {
        return Ok(l.clone());
    }
    unsafe {
        let lib = libloading::Library::new(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let entry: *const clap_plugin_entry = *lib
            .get::<*const clap_plugin_entry>(b"clap_entry\0")
            .map_err(|_| "kein clap_entry: keine CLAP-Datei".to_string())?;
        if entry.is_null() {
            return Err("clap_entry ist leer".into());
        }
        let e = &*entry;
        if !clap_version_is_compatible(e.clap_version) {
            return Err(format!("CLAP-Version {}.{} wird nicht unterstützt", e.clap_version.major, e.clap_version.minor));
        }
        let cpath = CString::new(path.to_string_lossy().as_bytes()).map_err(|e| e.to_string())?;
        if !e.init.is_some_and(|f| f(cpath.as_ptr())) {
            return Err("Plugin-Bibliothek ließ sich nicht starten (init)".into());
        }
        let factory = e.get_factory.map_or(ptr::null(), |f| f(CLAP_PLUGIN_FACTORY_ID.as_ptr())) as *const clap_plugin_factory;
        if factory.is_null() {
            return Err("keine Plugin-Fabrik".into());
        }
        let l = Arc::new(ClapLib { _lib: lib, entry, factory });
        libs.insert(path.to_path_buf(), l.clone());
        Ok(l)
    }
}

unsafe fn cstr(p: *const c_char) -> String {
    if p.is_null() {
        String::new()
    } else {
        CStr::from_ptr(p).to_string_lossy().into_owned()
    }
}

unsafe fn features(d: &clap_plugin_descriptor) -> Vec<String> {
    let mut out = vec![];
    let mut f = d.features;
    if f.is_null() {
        return out;
    }
    while !(*f).is_null() {
        out.push(cstr(*f));
        f = f.add(1);
    }
    out
}

/// Plugins in einer .clap-Datei (Effekte und Instrumente)
pub fn scan(path: &Path) -> Result<Vec<ScanEntry>, String> {
    let lib = load_lib(path)?;
    let mut out = vec![];
    unsafe {
        let f = &*lib.factory;
        let n = f.get_plugin_count.map_or(0, |c| c(lib.factory));
        for i in 0..n {
            let Some(d) = f.get_plugin_descriptor.map(|g| g(lib.factory, i)).filter(|d| !d.is_null()) else {
                continue;
            };
            let d = &*d;
            let feats = features(d);
            let effect = feats.iter().any(|x| x == "audio-effect");
            let instrument = feats.iter().any(|x| x == "instrument");
            if !effect && !instrument {
                continue;
            }
            let category = feats
                .iter()
                .find(|x| !matches!(x.as_str(), "audio-effect" | "instrument" | "stereo" | "mono" | "surround" | "ambisonic"))
                .cloned()
                .unwrap_or_default();
            out.push(ScanEntry {
                format: Format::Clap,
                path: path.to_string_lossy().into_owned(),
                id: cstr(d.id),
                name: cstr(d.name),
                vendor: cstr(d.vendor),
                version: cstr(d.version),
                category,
                instrument,
            });
        }
    }
    let _ = lib.entry;
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// Host-Seite
// ---------------------------------------------------------------------------------------------

struct Timer {
    id: clap_id,
    period: Duration,
    due: Instant,
}

/// Daten hinter clap_host.host_data. Liegt in einer Box, die Adresse bleibt fest.
#[repr(C)]
struct HostData {
    host: clap_host,
    flags: Arc<Flags>,
    plugin: AtomicPtr<clap_plugin>,
    editor: Mutex<Option<Arc<EditorHost>>>,
    timers: Mutex<Vec<Timer>>,
    next_timer: Mutex<clap_id>,
    fds: Mutex<Vec<(i32, u32)>>,
}

unsafe fn data<'a>(h: *const clap_host) -> &'a HostData {
    &*((*h).host_data as *const HostData)
}

const HOST_NAME: &CStr = c"FastDAW";
const HOST_VENDOR: &CStr = c"FastDAW";
const HOST_URL: &CStr = c"https://github.com/DanielSaam/FastDAW";
const HOST_VERSION: &CStr = c"0.1";

unsafe extern "C" fn host_get_extension(_h: *const clap_host, id: *const c_char) -> *const c_void {
    if id.is_null() {
        return ptr::null();
    }
    let id = CStr::from_ptr(id);
    if id == CLAP_EXT_THREAD_CHECK {
        return &THREAD_CHECK as *const _ as *const c_void;
    }
    if id == CLAP_EXT_LOG {
        return &LOG as *const _ as *const c_void;
    }
    if id == CLAP_EXT_STATE {
        return &STATE as *const _ as *const c_void;
    }
    if id == CLAP_EXT_LATENCY {
        return &LATENCY as *const _ as *const c_void;
    }
    if id == CLAP_EXT_PARAMS {
        return &PARAMS as *const _ as *const c_void;
    }
    if id == CLAP_EXT_AUDIO_PORTS {
        return &AUDIO_PORTS as *const _ as *const c_void;
    }
    if id == CLAP_EXT_GUI {
        return &GUI as *const _ as *const c_void;
    }
    if id == CLAP_EXT_TIMER_SUPPORT {
        return &TIMER as *const _ as *const c_void;
    }
    #[cfg(target_os = "linux")]
    if id == CLAP_EXT_POSIX_FD_SUPPORT {
        return &POSIX_FD as *const _ as *const c_void;
    }
    ptr::null()
}

unsafe extern "C" fn host_request_restart(h: *const clap_host) {
    data(h).flags.restart.store(true, Ordering::Release);
}
unsafe extern "C" fn host_request_process(_h: *const clap_host) {
    // Plugins bekommen ohnehin jeden Block (auch in Ruhe Stille)
}
unsafe extern "C" fn host_request_callback(h: *const clap_host) {
    data(h).flags.callback.store(true, Ordering::Release);
}

unsafe extern "C" fn is_main_thread(_h: *const clap_host) -> bool {
    mainthread::is_main()
}
unsafe extern "C" fn is_audio_thread(_h: *const clap_host) -> bool {
    mainthread::is_audio()
}
static THREAD_CHECK: clap_host_thread_check = clap_host_thread_check {
    is_main_thread: Some(is_main_thread),
    is_audio_thread: Some(is_audio_thread),
};

unsafe extern "C" fn log(_h: *const clap_host, severity: clap_log_severity, msg: *const c_char) {
    if severity >= CLAP_LOG_WARNING {
        eprintln!("CLAP: {}", cstr(msg));
    }
}
static LOG: clap_host_log = clap_host_log { log: Some(log) };

unsafe extern "C" fn mark_dirty(h: *const clap_host) {
    data(h).flags.dirty.store(true, Ordering::Release);
}
static STATE: clap_host_state = clap_host_state { mark_dirty: Some(mark_dirty) };

unsafe extern "C" fn latency_changed(h: *const clap_host) {
    data(h).flags.latency_changed.store(true, Ordering::Release);
}
static LATENCY: clap_host_latency = clap_host_latency {
    changed: Some(latency_changed),
};

unsafe extern "C" fn params_rescan(h: *const clap_host, flags: clap_param_rescan_flags) {
    if flags & CLAP_PARAM_RESCAN_VALUES != 0 {
        data(h).flags.dirty.store(true, Ordering::Release);
    }
}
unsafe extern "C" fn params_clear(_h: *const clap_host, _id: clap_id, _flags: clap_param_clear_flags) {}
unsafe extern "C" fn params_request_flush(_h: *const clap_host) {
    // Plugins rechnen jeden Block; dabei nehmen sie ihre Werte mit
}
static PARAMS: clap_host_params = clap_host_params {
    rescan: Some(params_rescan),
    clear: Some(params_clear),
    request_flush: Some(params_request_flush),
};

unsafe extern "C" fn ports_flag_supported(_h: *const clap_host, _flag: u32) -> bool {
    false
}
unsafe extern "C" fn ports_rescan(h: *const clap_host, _flags: u32) {
    data(h).flags.restart.store(true, Ordering::Release);
}
static AUDIO_PORTS: clap_host_audio_ports = clap_host_audio_ports {
    is_rescan_flag_supported: Some(ports_flag_supported),
    rescan: Some(ports_rescan),
};

unsafe extern "C" fn gui_hints_changed(_h: *const clap_host) {}
unsafe extern "C" fn gui_request_resize(h: *const clap_host, w: u32, hgt: u32) -> bool {
    let ed = data(h).editor.lock().ok().and_then(|e| e.clone());
    match ed {
        Some(e) => {
            // Darf aus jedem Thread kommen; das Fenster nur im Haupt-Thread anfassen
            if mainthread::is_main() {
                (e.resize)(w, hgt)
            } else {
                mainthread::post(move || {
                    (e.resize)(w, hgt);
                });
                true
            }
        }
        None => false,
    }
}
unsafe extern "C" fn gui_request_show(_h: *const clap_host) -> bool {
    false
}
unsafe extern "C" fn gui_request_hide(_h: *const clap_host) -> bool {
    false
}
unsafe extern "C" fn gui_closed(h: *const clap_host, _was_destroyed: bool) {
    let ed = data(h).editor.lock().ok().and_then(|e| e.clone());
    if let Some(e) = ed {
        mainthread::post(move || (e.closed)());
    }
}
static GUI: clap_host_gui = clap_host_gui {
    resize_hints_changed: Some(gui_hints_changed),
    request_resize: Some(gui_request_resize),
    request_show: Some(gui_request_show),
    request_hide: Some(gui_request_hide),
    closed: Some(gui_closed),
};

unsafe extern "C" fn register_timer(h: *const clap_host, period_ms: u32, id: *mut clap_id) -> bool {
    let d = data(h);
    let Ok(mut next) = d.next_timer.lock() else { return false };
    *next += 1;
    let tid = *next;
    if !id.is_null() {
        *id = tid;
    }
    let period = Duration::from_millis(period_ms.max(10) as u64);
    if let Ok(mut t) = d.timers.lock() {
        t.push(Timer {
            id: tid,
            period,
            due: Instant::now() + period,
        });
    }
    true
}
unsafe extern "C" fn unregister_timer(h: *const clap_host, id: clap_id) -> bool {
    if let Ok(mut t) = data(h).timers.lock() {
        t.retain(|x| x.id != id);
    }
    true
}
static TIMER: clap_host_timer_support = clap_host_timer_support {
    register_timer: Some(register_timer),
    unregister_timer: Some(unregister_timer),
};

#[cfg(target_os = "linux")]
unsafe extern "C" fn register_fd(h: *const clap_host, fd: i32, flags: clap_posix_fd_flags) -> bool {
    if let Ok(mut f) = data(h).fds.lock() {
        f.retain(|x| x.0 != fd);
        f.push((fd, flags));
    }
    true
}
#[cfg(target_os = "linux")]
unsafe extern "C" fn modify_fd(h: *const clap_host, fd: i32, flags: clap_posix_fd_flags) -> bool {
    register_fd(h, fd, flags)
}
#[cfg(target_os = "linux")]
unsafe extern "C" fn unregister_fd(h: *const clap_host, fd: i32) -> bool {
    if let Ok(mut f) = data(h).fds.lock() {
        f.retain(|x| x.0 != fd);
    }
    true
}
#[cfg(target_os = "linux")]
static POSIX_FD: clap_host_posix_fd_support = clap_host_posix_fd_support {
    register_fd: Some(register_fd),
    modify_fd: Some(modify_fd),
    unregister_fd: Some(unregister_fd),
};

// Ereignislisten: eingehend die Noten des Blocks (ctx = InEvents), ausgehend nur auf
// Parameteränderungen achten
unsafe extern "C" fn in_size(l: *const clap_input_events) -> u32 {
    let ev = (*l).ctx as *const InEvents;
    ev.as_ref().map_or(0, |e| e.len as u32)
}
unsafe extern "C" fn in_get(l: *const clap_input_events, i: u32) -> *const clap_event_header {
    let Some(e) = ((*l).ctx as *const InEvents).as_ref() else {
        return ptr::null();
    };
    if i as usize >= e.len {
        return ptr::null();
    }
    if e.midi {
        &e.midis[i as usize].header
    } else {
        &e.notes[i as usize].header
    }
}

/// Größte Zahl Noten-Ereignisse je Block
const MAX_EVENTS: usize = 512;

/// Noten eines Blocks, je nach Dialekt des Plugins als CLAP-Noten oder MIDI
struct InEvents {
    notes: Vec<clap_event_note>,
    midis: Vec<clap_event_midi>,
    len: usize,
    midi: bool,
}

impl InEvents {
    fn new() -> Self {
        InEvents {
            notes: Vec::with_capacity(MAX_EVENTS),
            midis: Vec::with_capacity(MAX_EVENTS),
            len: 0,
            midi: false,
        }
    }

    fn fill(&mut self, notes: &[NoteEvent], n: usize) {
        self.notes.clear();
        self.midis.clear();
        for e in notes.iter().take(MAX_EVENTS) {
            let time = (e.offset as usize).min(n.saturating_sub(1)) as u32;
            if self.midi {
                let v = ((e.vel * 127.0).round() as u8).clamp(if e.on { 1 } else { 0 }, 127);
                self.midis.push(clap_event_midi {
                    header: clap_event_header {
                        size: std::mem::size_of::<clap_event_midi>() as u32,
                        time,
                        space_id: CLAP_CORE_EVENT_SPACE_ID,
                        type_: CLAP_EVENT_MIDI,
                        flags: CLAP_EVENT_IS_LIVE,
                    },
                    port_index: 0,
                    data: [if e.on { 0x90 } else { 0x80 }, e.pitch.min(127), v],
                });
            } else {
                self.notes.push(clap_event_note {
                    header: clap_event_header {
                        size: std::mem::size_of::<clap_event_note>() as u32,
                        time,
                        space_id: CLAP_CORE_EVENT_SPACE_ID,
                        type_: if e.on { CLAP_EVENT_NOTE_ON } else { CLAP_EVENT_NOTE_OFF },
                        flags: CLAP_EVENT_IS_LIVE,
                    },
                    note_id: -1,
                    port_index: 0,
                    channel: 0,
                    key: e.pitch as i16,
                    velocity: e.vel as f64,
                });
            }
        }
        self.len = if self.midi { self.midis.len() } else { self.notes.len() };
    }
}
unsafe extern "C" fn out_push(l: *const clap_output_events, e: *const clap_event_header) -> bool {
    if !e.is_null() && (*e).space_id == CLAP_CORE_EVENT_SPACE_ID && matches!((*e).type_, CLAP_EVENT_PARAM_VALUE | CLAP_EVENT_PARAM_GESTURE_END) {
        let flags = &*((*l).ctx as *const Flags);
        flags.dirty.store(true, Ordering::Release);
    }
    true
}

// Zustand lesen/schreiben
struct ReadCursor<'a> {
    data: &'a [u8],
    pos: usize,
}
unsafe extern "C" fn stream_read(s: *const clap_istream, buf: *mut c_void, size: u64) -> i64 {
    let c = &mut *((*s).ctx as *mut ReadCursor);
    let n = (size as usize).min(c.data.len() - c.pos);
    ptr::copy_nonoverlapping(c.data.as_ptr().add(c.pos), buf as *mut u8, n);
    c.pos += n;
    n as i64
}
unsafe extern "C" fn stream_write(s: *const clap_ostream, buf: *const c_void, size: u64) -> i64 {
    let v = &mut *((*s).ctx as *mut Vec<u8>);
    v.extend_from_slice(std::slice::from_raw_parts(buf as *const u8, size as usize));
    size as i64
}

// ---------------------------------------------------------------------------------------------
// Instanz
// ---------------------------------------------------------------------------------------------

struct Port {
    channels: Vec<Vec<f32>>,
    ptrs: Vec<*mut f32>,
}

impl Port {
    fn new(n: usize) -> Self {
        let mut channels: Vec<Vec<f32>> = (0..n).map(|_| vec![0.0; MAX_BLOCK]).collect();
        let ptrs = channels.iter_mut().map(|c| c.as_mut_ptr()).collect();
        Port { channels, ptrs }
    }
}

/// Puffer und Zustand des Audio-Threads
struct Audio {
    inputs: Vec<Port>,
    outputs: Vec<Port>,
    in_bufs: Vec<clap_audio_buffer>,
    out_bufs: Vec<clap_audio_buffer>,
    processing: bool,
    steady: i64,
    events: InEvents,
}

impl Audio {
    fn empty() -> Self {
        Audio {
            inputs: vec![],
            outputs: vec![],
            in_bufs: vec![],
            out_bufs: vec![],
            processing: false,
            steady: 0,
            events: InEvents::new(),
        }
    }
}

pub struct ClapPlugin {
    _lib: Arc<ClapLib>,
    host: Box<HostData>,
    plugin: *const clap_plugin,
    audio_ports: *const clap_plugin_audio_ports,
    state: *const clap_plugin_state,
    latency: *const clap_plugin_latency,
    gui: *const clap_plugin_gui,
    timer: *const clap_plugin_timer_support,
    #[allow(dead_code)]
    posix_fd: *const clap_plugin_posix_fd_support,
    audio: UnsafeCell<Audio>,
    active: Mutex<bool>,
    gui_open: Mutex<bool>,
    out_events: clap_output_events,
}

unsafe impl Send for ClapPlugin {}
unsafe impl Sync for ClapPlugin {}

impl ClapPlugin {
    pub fn create(path: &str, id: &str, flags: Arc<Flags>) -> Result<Self, String> {
        let lib = load_lib(Path::new(path))?;
        let mut host = Box::new(HostData {
            host: clap_host {
                clap_version: CLAP_VERSION,
                host_data: ptr::null_mut(),
                name: HOST_NAME.as_ptr(),
                vendor: HOST_VENDOR.as_ptr(),
                url: HOST_URL.as_ptr(),
                version: HOST_VERSION.as_ptr(),
                get_extension: Some(host_get_extension),
                request_restart: Some(host_request_restart),
                request_process: Some(host_request_process),
                request_callback: Some(host_request_callback),
            },
            flags: flags.clone(),
            plugin: AtomicPtr::new(ptr::null_mut()),
            editor: Mutex::new(None),
            timers: Mutex::new(vec![]),
            next_timer: Mutex::new(0),
            fds: Mutex::new(vec![]),
        });
        host.host.host_data = &*host as *const HostData as *mut c_void;
        let cid = CString::new(id).map_err(|e| e.to_string())?;
        unsafe {
            let f = &*lib.factory;
            let plugin = f.create_plugin.map_or(ptr::null(), |c| c(lib.factory, &host.host, cid.as_ptr()));
            if plugin.is_null() {
                return Err(format!("Plugin {id} nicht gefunden"));
            }
            host.plugin.store(plugin as *mut _, Ordering::Release);
            let p = &*plugin;
            if !p.init.is_some_and(|i| i(plugin)) {
                if let Some(d) = p.destroy {
                    d(plugin);
                }
                return Err("Plugin ließ sich nicht starten (init)".into());
            }
            let ext = |id: &CStr| p.get_extension.map_or(ptr::null(), |g| g(plugin, id.as_ptr()));
            let flags_ptr = &*flags as *const Flags as *mut c_void;
            Ok(ClapPlugin {
                _lib: lib.clone(),
                audio_ports: ext(CLAP_EXT_AUDIO_PORTS) as _,
                state: ext(CLAP_EXT_STATE) as _,
                latency: ext(CLAP_EXT_LATENCY) as _,
                gui: ext(CLAP_EXT_GUI) as _,
                timer: ext(CLAP_EXT_TIMER_SUPPORT) as _,
                posix_fd: ext(CLAP_EXT_POSIX_FD_SUPPORT) as _,
                host,
                plugin,
                audio: UnsafeCell::new(Audio::empty()),
                active: Mutex::new(false),
                gui_open: Mutex::new(false),
                out_events: clap_output_events {
                    ctx: flags_ptr,
                    try_push: Some(out_push),
                },
            })
        }
    }

    fn p(&self) -> &clap_plugin {
        unsafe { &*self.plugin }
    }

    /// Kanalzahlen der Ports (Haupt-Port zuerst, wie vom Plugin gemeldet)
    fn ports(&self, input: bool) -> Vec<usize> {
        if self.audio_ports.is_null() {
            return vec![];
        }
        unsafe {
            let ap = &*self.audio_ports;
            let n = ap.count.map_or(0, |c| c(self.plugin, input));
            (0..n)
                .filter_map(|i| {
                    let mut info: clap_audio_port_info = std::mem::zeroed();
                    ap.get
                        .is_some_and(|g| g(self.plugin, i, input, &mut info))
                        .then_some(info.channel_count as usize)
                })
                .collect()
        }
    }

    /// Nimmt der erste Noten-Eingang nur MIDI (kein CLAP-Noten-Dialekt)?
    fn wants_midi(&self) -> bool {
        unsafe {
            let p = self.p();
            let np = p.get_extension.map_or(ptr::null(), |g| g(self.plugin, CLAP_EXT_NOTE_PORTS.as_ptr())) as *const clap_plugin_note_ports;
            let Some(np) = np.as_ref() else { return false };
            if np.count.map_or(0, |c| c(self.plugin, true)) == 0 {
                return false;
            }
            let mut info: clap_note_port_info = std::mem::zeroed();
            if !np.get.is_some_and(|g| g(self.plugin, 0, true, &mut info)) {
                return false;
            }
            info.supported_dialects & CLAP_NOTE_DIALECT_CLAP == 0 && info.supported_dialects & CLAP_NOTE_DIALECT_MIDI != 0
        }
    }

    fn gui(&self) -> Option<&clap_plugin_gui> {
        unsafe { self.gui.as_ref() }
    }

    fn window_api() -> &'static CStr {
        if cfg!(target_os = "windows") {
            CLAP_WINDOW_API_WIN32
        } else {
            CLAP_WINDOW_API_X11
        }
    }
}

impl Backend for ClapPlugin {
    fn set_offline(&self) {
        unsafe {
            let p = &*self.plugin;
            let ext = p.get_extension.map_or(ptr::null(), |g| g(self.plugin, CLAP_EXT_RENDER.as_ptr())) as *const clap_plugin_render;
            if let Some(set) = ext.as_ref().and_then(|r| r.set) {
                set(self.plugin, CLAP_RENDER_OFFLINE);
            }
        }
    }

    fn activate(&self, sr: f64, max_block: u32) -> Result<(), String> {
        let mut active = self.active.lock().map_err(|_| "gesperrt")?;
        if *active {
            return Ok(());
        }
        // Puffer nach den Ports des Plugins (ohne Ports-Erweiterung: stereo hinein und heraus)
        let ins = if self.audio_ports.is_null() { vec![2] } else { self.ports(true) };
        let outs = if self.audio_ports.is_null() { vec![2] } else { self.ports(false) };
        if outs.is_empty() {
            return Err("Plugin hat keinen Audio-Ausgang".into());
        }
        let a = unsafe { &mut *self.audio.get() };
        a.inputs = ins.iter().map(|&n| Port::new(n)).collect();
        a.outputs = outs.iter().map(|&n| Port::new(n)).collect();
        let buf = |p: &mut Port| clap_audio_buffer {
            data32: p.ptrs.as_mut_ptr(),
            data64: ptr::null_mut(),
            channel_count: p.ptrs.len() as u32,
            latency: 0,
            constant_mask: 0,
        };
        a.in_bufs = a.inputs.iter_mut().map(buf).collect();
        a.out_bufs = a.outputs.iter_mut().map(buf).collect();
        a.processing = false;
        a.events.midi = self.wants_midi();
        let ok = unsafe { self.p().activate.is_some_and(|f| f(self.plugin, sr, 1, max_block)) };
        if !ok {
            return Err("Plugin ließ sich nicht aktivieren".into());
        }
        *active = true;
        Ok(())
    }

    fn deactivate(&self) {
        let Ok(mut active) = self.active.lock() else { return };
        if !*active {
            return;
        }
        let a = unsafe { &mut *self.audio.get() };
        unsafe {
            if a.processing {
                if let Some(f) = self.p().stop_processing {
                    f(self.plugin);
                }
                a.processing = false;
            }
            if let Some(f) = self.p().deactivate {
                f(self.plugin);
            }
        }
        *active = false;
    }

    fn latency(&self) -> u32 {
        unsafe { self.latency.as_ref().and_then(|l| l.get).map_or(0, |g| g(self.plugin)) }
    }

    fn save(&self) -> Option<Vec<u8>> {
        let st = unsafe { self.state.as_ref()? };
        let mut out: Vec<u8> = vec![];
        let stream = clap_ostream {
            ctx: &mut out as *mut Vec<u8> as *mut c_void,
            write: Some(stream_write),
        };
        let ok = unsafe { st.save.is_some_and(|s| s(self.plugin, &stream)) };
        ok.then_some(out)
    }

    fn load(&self, data: &[u8]) -> Result<(), String> {
        let st = unsafe { self.state.as_ref() }.ok_or("Plugin speichert keinen Zustand")?;
        let mut cur = ReadCursor { data, pos: 0 };
        let stream = clap_istream {
            ctx: &mut cur as *mut ReadCursor as *mut c_void,
            read: Some(stream_read),
        };
        if unsafe { st.load.is_some_and(|l| l(self.plugin, &stream)) } {
            Ok(())
        } else {
            Err("Plugin hat den Zustand abgelehnt".into())
        }
    }

    fn open_editor(&self, parent: ParentWindow, scale: f64, host: Arc<EditorHost>) -> Result<(u32, u32), String> {
        let g = self.gui().ok_or("Plugin hat keine Oberfläche")?;
        let api = Self::window_api();
        if let Ok(mut e) = self.host.editor.lock() {
            *e = Some(host);
        }
        unsafe {
            if !g.create.is_some_and(|c| c(self.plugin, api.as_ptr(), false)) {
                return Err("Oberfläche ließ sich nicht erzeugen".into());
            }
            if let Ok(mut o) = self.gui_open.lock() {
                *o = true;
            }
            if let Some(s) = g.set_scale {
                s(self.plugin, scale);
            }
            let specific = match parent {
                ParentWindow::Win32(h) => clap_window_handle { win32: h },
                ParentWindow::X11(x) => clap_window_handle { x11: x as _ },
            };
            let window = clap_window { api: api.as_ptr(), specific };
            if !g.set_parent.is_some_and(|f| f(self.plugin, &window)) {
                self.close_editor();
                return Err("Oberfläche passt nicht ins Fenster".into());
            }
            let (mut w, mut h) = (0u32, 0u32);
            if let Some(gs) = g.get_size {
                gs(self.plugin, &mut w, &mut h);
            }
            if let Some(show) = g.show {
                show(self.plugin);
            }
            Ok((w.max(100), h.max(60)))
        }
    }

    fn editor_resized(&self, w: u32, h: u32) -> Option<(u32, u32)> {
        let g = self.gui()?;
        unsafe {
            if !g.can_resize.is_some_and(|c| c(self.plugin)) {
                return None;
            }
            let (mut w, mut h) = (w, h);
            if let Some(adj) = g.adjust_size {
                adj(self.plugin, &mut w, &mut h);
            }
            g.set_size.is_some_and(|s| s(self.plugin, w, h)).then_some((w, h))
        }
    }

    fn editor_can_resize(&self) -> bool {
        self.gui().is_some_and(|g| unsafe { g.can_resize.is_some_and(|c| c(self.plugin)) })
    }

    fn close_editor(&self) {
        let open = self.gui_open.lock().map(|mut o| std::mem::replace(&mut *o, false)).unwrap_or(false);
        if open {
            if let Some(g) = self.gui() {
                unsafe {
                    if let Some(d) = g.destroy {
                        d(self.plugin);
                    }
                }
            }
        }
        if let Ok(mut e) = self.host.editor.lock() {
            *e = None;
        }
    }

    fn tick(&self) {
        let flags = &self.host.flags;
        if flags.callback.swap(false, Ordering::AcqRel) {
            unsafe {
                if let Some(f) = self.p().on_main_thread {
                    f(self.plugin);
                }
            }
        }
        // Timer
        let now = Instant::now();
        let due: Vec<clap_id> = self
            .host
            .timers
            .lock()
            .map(|mut ts| {
                ts.iter_mut()
                    .filter(|t| t.due <= now)
                    .map(|t| {
                        t.due = now + t.period;
                        t.id
                    })
                    .collect()
            })
            .unwrap_or_default();
        if let Some(ts) = unsafe { self.timer.as_ref() }.and_then(|t| t.on_timer) {
            for id in due {
                unsafe { ts(self.plugin, id) };
            }
        }
        // Dateideskriptoren (Linux: X11-Verbindung des Editors)
        #[cfg(target_os = "linux")]
        if let Some(on_fd) = unsafe { self.posix_fd.as_ref() }.and_then(|f| f.on_fd) {
            let fds: Vec<(i32, u32)> = self.host.fds.lock().map(|f| f.clone()).unwrap_or_default();
            for (fd, want) in fds {
                let got = super::runloop::poll_fd(fd, want & CLAP_POSIX_FD_READ != 0, want & CLAP_POSIX_FD_WRITE != 0);
                if got != 0 {
                    let mut flags = 0;
                    if got & 1 != 0 {
                        flags |= CLAP_POSIX_FD_READ;
                    }
                    if got & 2 != 0 {
                        flags |= CLAP_POSIX_FD_WRITE;
                    }
                    if got & 4 != 0 {
                        flags |= CLAP_POSIX_FD_ERROR;
                    }
                    unsafe { on_fd(self.plugin, fd, flags) };
                }
            }
        }
    }

    unsafe fn process(&self, l: &mut [f32], r: &mut [f32], n: usize, t: &Transport, notes: &[NoteEvent]) {
        let a = &mut *self.audio.get();
        let n = n.min(MAX_BLOCK);
        a.events.fill(notes, n);
        let in_events = clap_input_events {
            ctx: &a.events as *const InEvents as *mut c_void,
            size: Some(in_size),
            get: Some(in_get),
        };
        if !a.processing {
            if !self.p().start_processing.is_some_and(|f| f(self.plugin)) {
                return;
            }
            a.processing = true;
        }
        // Eingang: Haupt-Port bekommt die Spur (mono: Mitte), weitere Ports (Sidechain) Stille
        for (i, port) in a.inputs.iter_mut().enumerate() {
            let ch = port.channels.len();
            for (c, buf) in port.channels.iter_mut().enumerate() {
                let b = &mut buf[..n];
                match (i, ch, c) {
                    (0, 1, _) => {
                        for k in 0..n {
                            b[k] = 0.5 * (l[k] + r[k]);
                        }
                    }
                    (0, _, 0) => b.copy_from_slice(&l[..n]),
                    (0, _, 1) => b.copy_from_slice(&r[..n]),
                    _ => b.fill(0.0),
                }
            }
        }
        let beats = t.pos as f64 / t.sr * t.bpm / 60.0;
        let secs = t.pos as f64 / t.sr;
        let mut flags = CLAP_TRANSPORT_HAS_TEMPO | CLAP_TRANSPORT_HAS_BEATS_TIMELINE | CLAP_TRANSPORT_HAS_SECONDS_TIMELINE;
        if t.playing {
            flags |= CLAP_TRANSPORT_IS_PLAYING;
        }
        let transport = clap_event_transport {
            header: clap_event_header {
                size: std::mem::size_of::<clap_event_transport>() as u32,
                time: 0,
                space_id: CLAP_CORE_EVENT_SPACE_ID,
                type_: CLAP_EVENT_TRANSPORT,
                flags: 0,
            },
            flags,
            song_pos_beats: (beats * CLAP_BEATTIME_FACTOR as f64).round() as i64,
            song_pos_seconds: (secs * CLAP_SECTIME_FACTOR as f64).round() as i64,
            tempo: t.bpm,
            tempo_inc: 0.0,
            loop_start_beats: 0,
            loop_end_beats: 0,
            loop_start_seconds: 0,
            loop_end_seconds: 0,
            bar_start: 0,
            bar_number: 0,
            tsig_num: 4,
            tsig_denom: 4,
        };
        let proc = clap_process {
            steady_time: a.steady,
            frames_count: n as u32,
            transport: &transport,
            audio_inputs: a.in_bufs.as_ptr(),
            audio_outputs: a.out_bufs.as_mut_ptr(),
            audio_inputs_count: a.in_bufs.len() as u32,
            audio_outputs_count: a.out_bufs.len() as u32,
            in_events: &in_events,
            out_events: &self.out_events,
        };
        a.steady += n as i64;
        let Some(process) = self.p().process else { return };
        if process(self.plugin, &proc) == clap_sys::process::CLAP_PROCESS_ERROR {
            return;
        }
        let out = &a.outputs[0];
        match out.channels.len() {
            0 => {}
            1 => {
                l[..n].copy_from_slice(&out.channels[0][..n]);
                r[..n].copy_from_slice(&out.channels[0][..n]);
            }
            _ => {
                l[..n].copy_from_slice(&out.channels[0][..n]);
                r[..n].copy_from_slice(&out.channels[1][..n]);
            }
        }
    }

    fn destroy(&self) {
        self.close_editor();
        self.deactivate();
        unsafe {
            if let Some(d) = self.p().destroy {
                d(self.plugin);
            }
        }
    }
}
