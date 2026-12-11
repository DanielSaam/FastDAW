//! VST3-Plugins hosten (COM-Schnittstellen über das vst3-Crate).
//!
//! Ablauf wie im VST3-SDK: Komponente erzeugen und initialisieren, Controller (eigene Klasse
//! oder dieselbe), beide über IConnectionPoint verbinden, Busse auf Stereo stellen,
//! setupProcessing, setActive, setProcessing. Regler im Editor kommen über
//! IComponentHandler::performEdit und werden im nächsten Block als Parameteränderung an den
//! Prozessor gereicht; Ausgabe-Parameter (Meter) gehen zurück an den Controller.

use std::cell::{Cell, UnsafeCell};
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use vst3::Steinberg::Vst::*;
use vst3::Steinberg::*;
use vst3::{Class, ComPtr, ComWrapper, Interface};

use super::scan::ScanEntry;
use super::{Backend, EditorHost, Flags, Format, NoteEvent, ParentWindow, Transport, MAX_BLOCK};

/// Größte Zahl gleichzeitig geänderter Parameter je Block (mehr wird verworfen)
const MAX_PARAMS: usize = 128;
const MAX_POINTS: usize = 16;
/// Größte Zahl Noten-Ereignisse je Block (mehr wird verworfen)
const MAX_EVENTS: usize = 512;

// ---------------------------------------------------------------------------------------------
// Modul (Bibliothek)
// ---------------------------------------------------------------------------------------------

struct Module {
    // Bleibt geladen, solange die App läuft
    _lib: libloading::Library,
    factory: ComPtr<IPluginFactory>,
}

unsafe impl Send for Module {}
unsafe impl Sync for Module {}

static MODULES: OnceLock<Mutex<HashMap<PathBuf, Arc<Module>>>> = OnceLock::new();

/// Die eigentliche Bibliothek im Bundle (oder die Datei selbst bei alten Plugins)
pub(super) fn binary_path(bundle: &Path) -> PathBuf {
    if bundle.is_file() {
        return bundle.to_path_buf();
    }
    let (arch, ext) = if cfg!(target_os = "windows") {
        ("x86_64-win", "vst3")
    } else {
        ("x86_64-linux", "so")
    };
    let dir = bundle.join("Contents").join(arch);
    let stem = bundle.file_stem().map(|s| s.to_os_string()).unwrap_or_default();
    let mut want = dir.join(&stem);
    want.set_extension(ext);
    if want.exists() {
        return want;
    }
    // Manche Bundles heißen innen anders: erste passende Datei
    std::fs::read_dir(&dir)
        .ok()
        .and_then(|rd| rd.filter_map(|e| e.ok()).map(|e| e.path()).find(|p| p.extension().is_some_and(|e| e == ext)))
        .unwrap_or(want)
}

fn load_module(bundle: &Path) -> Result<Arc<Module>, String> {
    let modules = MODULES.get_or_init(Default::default);
    let mut modules = modules.lock().map_err(|_| "Module gesperrt")?;
    if let Some(m) = modules.get(bundle) {
        return Ok(m.clone());
    }
    let bin = binary_path(bundle);
    unsafe {
        let lib = open_library(&bin)?;
        #[cfg(target_os = "windows")]
        if let Ok(init) = lib.get::<unsafe extern "system" fn() -> bool>(b"InitDll\0") {
            if !init() {
                return Err("InitDll fehlgeschlagen".into());
            }
        }
        let get = lib
            .get::<unsafe extern "system" fn() -> *mut IPluginFactory>(b"GetPluginFactory\0")
            .map_err(|_| "kein GetPluginFactory: keine VST3-Datei".to_string())?;
        let factory = ComPtr::from_raw(get()).ok_or("Plugin liefert keine Fabrik")?;
        let m = Arc::new(Module { _lib: lib, factory });
        modules.insert(bundle.to_path_buf(), m.clone());
        Ok(m)
    }
}

#[cfg(unix)]
unsafe fn open_library(bin: &Path) -> Result<libloading::Library, String> {
    use libloading::os::unix::{Library, RTLD_LOCAL, RTLD_NOW};
    let lib = Library::open(Some(bin), RTLD_NOW | RTLD_LOCAL).map_err(|e| format!("{}: {e}", bin.display()))?;
    // Linux: ModuleEntry mit dem Handle der Bibliothek (Pflicht laut SDK)
    if let Ok(entry) = lib.get::<unsafe extern "C" fn(*mut c_void) -> bool>(b"ModuleEntry\0") {
        let raw = lib.into_raw();
        if !entry(raw) {
            drop(Library::from_raw(raw));
            return Err("ModuleEntry fehlgeschlagen".into());
        }
        return Ok(Library::from_raw(raw).into());
    }
    Ok(lib.into())
}

#[cfg(windows)]
unsafe fn open_library(bin: &Path) -> Result<libloading::Library, String> {
    libloading::Library::new(bin).map_err(|e| format!("{}: {e}", bin.display()))
}

fn chars(s: &[c_char]) -> String {
    let bytes: Vec<u8> = s.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

fn tuid_hex(t: &TUID) -> String {
    t.iter().map(|b| format!("{:02X}", *b as u8)).collect()
}

fn tuid_from_hex(s: &str) -> Option<TUID> {
    if s.len() != 32 {
        return None;
    }
    let mut t: TUID = [0; 16];
    for (i, c) in t.iter_mut().enumerate() {
        *c = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()? as c_char;
    }
    Some(t)
}

fn guid(t: &TUID) -> [u8; 16] {
    t.map(|c| c as u8)
}

const AUDIO_CLASS: &str = "Audio Module Class";

/// Effekte in einem VST3-Bundle
pub fn scan(bundle: &Path) -> Result<Vec<ScanEntry>, String> {
    let m = load_module(bundle)?;
    let mut out = vec![];
    unsafe {
        let f = &m.factory;
        let mut finfo: PFactoryInfo = std::mem::zeroed();
        let fvendor = if f.getFactoryInfo(&mut finfo) == kResultOk {
            chars(&finfo.vendor)
        } else {
            String::new()
        };
        let f2 = f.cast::<IPluginFactory2>();
        for i in 0..f.countClasses() {
            let mut ci: PClassInfo = std::mem::zeroed();
            if f.getClassInfo(i, &mut ci) != kResultOk || chars(&ci.category) != AUDIO_CLASS {
                continue;
            }
            let mut entry = ScanEntry {
                format: Format::Vst3,
                path: bundle.to_string_lossy().into_owned(),
                id: tuid_hex(&ci.cid),
                name: chars(&ci.name),
                vendor: fvendor.clone(),
                version: String::new(),
                category: String::new(),
                instrument: false,
            };
            if let Some(f2) = &f2 {
                let mut c2: PClassInfo2 = std::mem::zeroed();
                if f2.getClassInfo2(i, &mut c2) == kResultOk {
                    let subs = chars(&c2.subCategories);
                    let parts: Vec<&str> = subs.split('|').collect();
                    // Instrumente für Instrument-Spuren; reine Generatoren (weder Fx noch Instrument) weg
                    entry.instrument = parts.contains(&"Instrument");
                    if !entry.instrument && !parts.contains(&"Fx") && !subs.is_empty() {
                        continue;
                    }
                    let v = chars(&c2.vendor);
                    if !v.is_empty() {
                        entry.vendor = v;
                    }
                    entry.version = chars(&c2.version);
                    entry.category = parts
                        .iter()
                        .find(|p| !matches!(**p, "Fx" | "Instrument"))
                        .map(|s| s.to_string())
                        .unwrap_or_default();
                }
            }
            out.push(entry);
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// Host-Objekte
// ---------------------------------------------------------------------------------------------

fn copy_wstr(src: &str, dst: &mut [TChar]) {
    let mut n = 0;
    for (d, s) in dst.iter_mut().zip(src.encode_utf16()) {
        *d = s as TChar;
        n += 1;
    }
    let n = n.min(dst.len() - 1);
    dst[n] = 0;
}

struct HostApp;

impl Class for HostApp {
    type Interfaces = (IHostApplication,);
}

impl IHostApplicationTrait for HostApp {
    unsafe fn getName(&self, name: *mut String128) -> tresult {
        copy_wstr("FastDAW", &mut *name);
        kResultOk
    }

    unsafe fn createInstance(&self, cid: *mut TUID, iid: *mut TUID, obj: *mut *mut c_void) -> tresult {
        let (cid, iid) = (guid(&*cid), guid(&*iid));
        if cid == IMessage::IID && iid == IMessage::IID {
            *obj = ComWrapper::new(HostMessage::default()).to_com_ptr::<IMessage>().unwrap().into_raw() as *mut c_void;
            return kResultOk;
        }
        if cid == IAttributeList::IID && iid == IAttributeList::IID {
            *obj = ComWrapper::new(AttrList::default()).to_com_ptr::<IAttributeList>().unwrap().into_raw() as *mut c_void;
            return kResultOk;
        }
        *obj = ptr::null_mut();
        kNoInterface
    }
}

#[derive(Default)]
struct HostMessage {
    id: Mutex<Option<CString>>,
    attrs: OnceLock<ComWrapper<AttrList>>,
}

impl Class for HostMessage {
    type Interfaces = (IMessage,);
}

impl IMessageTrait for HostMessage {
    unsafe fn getMessageID(&self) -> FIDString {
        self.id.lock().ok().and_then(|g| g.as_ref().map(|c| c.as_ptr())).unwrap_or(ptr::null())
    }

    unsafe fn setMessageID(&self, id: FIDString) {
        if let Ok(mut g) = self.id.lock() {
            *g = (!id.is_null()).then(|| CStr::from_ptr(id).to_owned());
        }
    }

    unsafe fn getAttributes(&self) -> *mut IAttributeList {
        let a = self.attrs.get_or_init(|| ComWrapper::new(AttrList::default()));
        a.as_com_ref::<IAttributeList>().unwrap().as_ptr()
    }
}

enum Attr {
    Int(i64),
    Float(f64),
    Str(Vec<TChar>),
    Bin(Vec<u8>),
}

#[derive(Default)]
struct AttrList {
    map: Mutex<HashMap<String, Attr>>,
}

impl Class for AttrList {
    type Interfaces = (IAttributeList,);
}

unsafe fn attr_key(id: *const c_char) -> Option<String> {
    (!id.is_null()).then(|| CStr::from_ptr(id).to_string_lossy().into_owned())
}

impl AttrList {
    unsafe fn set(&self, id: *const c_char, v: Attr) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        if let Ok(mut m) = self.map.lock() {
            m.insert(k, v);
        }
        kResultOk
    }
}

impl IAttributeListTrait for AttrList {
    unsafe fn setInt(&self, id: *const c_char, value: int64) -> tresult {
        self.set(id, Attr::Int(value))
    }

    unsafe fn getInt(&self, id: *const c_char, value: *mut int64) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        match self.map.lock().ok().and_then(|m| match m.get(&k) {
            Some(Attr::Int(v)) => Some(*v),
            _ => None,
        }) {
            Some(v) => {
                *value = v;
                kResultOk
            }
            None => kResultFalse,
        }
    }

    unsafe fn setFloat(&self, id: *const c_char, value: f64) -> tresult {
        self.set(id, Attr::Float(value))
    }

    unsafe fn getFloat(&self, id: *const c_char, value: *mut f64) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        match self.map.lock().ok().and_then(|m| match m.get(&k) {
            Some(Attr::Float(v)) => Some(*v),
            _ => None,
        }) {
            Some(v) => {
                *value = v;
                kResultOk
            }
            None => kResultFalse,
        }
    }

    unsafe fn setString(&self, id: *const c_char, s: *const TChar) -> tresult {
        if s.is_null() {
            return kInvalidArgument;
        }
        let mut v = vec![];
        let mut p = s;
        while *p != 0 {
            v.push(*p);
            p = p.add(1);
        }
        self.set(id, Attr::Str(v))
    }

    unsafe fn getString(&self, id: *const c_char, out: *mut TChar, size_bytes: uint32) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        let Ok(m) = self.map.lock() else { return kResultFalse };
        let Some(Attr::Str(v)) = m.get(&k) else { return kResultFalse };
        let cap = size_bytes as usize / std::mem::size_of::<TChar>();
        if cap == 0 {
            return kResultFalse;
        }
        let n = v.len().min(cap - 1);
        ptr::copy_nonoverlapping(v.as_ptr(), out, n);
        *out.add(n) = 0;
        kResultOk
    }

    unsafe fn setBinary(&self, id: *const c_char, data: *const c_void, size: uint32) -> tresult {
        let v = if data.is_null() {
            vec![]
        } else {
            std::slice::from_raw_parts(data as *const u8, size as usize).to_vec()
        };
        self.set(id, Attr::Bin(v))
    }

    unsafe fn getBinary(&self, id: *const c_char, data: *mut *const c_void, size: *mut uint32) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        let Ok(m) = self.map.lock() else { return kResultFalse };
        let Some(Attr::Bin(v)) = m.get(&k) else { return kResultFalse };
        // Zeiger bleibt gültig, solange der Eintrag lebt (wie im SDK)
        *data = v.as_ptr() as *const c_void;
        *size = v.len() as uint32;
        kResultOk
    }
}

/// Speicher-Stream für getState/setState
struct MemStream {
    data: UnsafeCell<Vec<u8>>,
    pos: Cell<usize>,
}

impl MemStream {
    fn new(data: Vec<u8>) -> ComWrapper<MemStream> {
        ComWrapper::new(MemStream {
            data: UnsafeCell::new(data),
            pos: Cell::new(0),
        })
    }

    fn take(&self) -> Vec<u8> {
        unsafe { std::mem::take(&mut *self.data.get()) }
    }
}

impl Class for MemStream {
    type Interfaces = (IBStream,);
}

impl IBStreamTrait for MemStream {
    unsafe fn read(&self, buffer: *mut c_void, n: int32, read: *mut int32) -> tresult {
        let d = &*self.data.get();
        let pos = self.pos.get().min(d.len());
        let k = (n.max(0) as usize).min(d.len() - pos);
        ptr::copy_nonoverlapping(d.as_ptr().add(pos), buffer as *mut u8, k);
        self.pos.set(pos + k);
        if !read.is_null() {
            *read = k as int32;
        }
        kResultOk
    }

    unsafe fn write(&self, buffer: *mut c_void, n: int32, written: *mut int32) -> tresult {
        let d = &mut *self.data.get();
        let n = n.max(0) as usize;
        let pos = self.pos.get();
        if d.len() < pos + n {
            d.resize(pos + n, 0);
        }
        ptr::copy_nonoverlapping(buffer as *const u8, d.as_mut_ptr().add(pos), n);
        self.pos.set(pos + n);
        if !written.is_null() {
            *written = n as int32;
        }
        kResultOk
    }

    unsafe fn seek(&self, pos: int64, mode: int32, result: *mut int64) -> tresult {
        let len = (&*self.data.get()).len() as i64;
        let base = match mode as IBStream_::IStreamSeekMode {
            IBStream_::IStreamSeekMode_::kIBSeekSet => 0,
            IBStream_::IStreamSeekMode_::kIBSeekCur => self.pos.get() as i64,
            IBStream_::IStreamSeekMode_::kIBSeekEnd => len,
            _ => return kInvalidArgument,
        };
        let p = (base + pos).max(0);
        self.pos.set(p as usize);
        if !result.is_null() {
            *result = p;
        }
        kResultOk
    }

    unsafe fn tell(&self, pos: *mut int64) -> tresult {
        if !pos.is_null() {
            *pos = self.pos.get() as int64;
        }
        kResultOk
    }
}

/// Nimmt Regler aus dem Editor entgegen
struct Handler {
    flags: Arc<Flags>,
    to_audio: Mutex<rtrb::Producer<(u32, f64)>>,
}

impl Class for Handler {
    type Interfaces = (IComponentHandler, IComponentHandler2);
}

impl IComponentHandlerTrait for Handler {
    unsafe fn beginEdit(&self, _id: ParamID) -> tresult {
        kResultOk
    }

    unsafe fn performEdit(&self, id: ParamID, value: ParamValue) -> tresult {
        if let Ok(mut q) = self.to_audio.lock() {
            let _ = q.push((id, value));
        }
        self.flags.dirty.store(true, Ordering::Release);
        kResultOk
    }

    unsafe fn endEdit(&self, _id: ParamID) -> tresult {
        self.flags.dirty.store(true, Ordering::Release);
        kResultOk
    }

    unsafe fn restartComponent(&self, flags: int32) -> tresult {
        let f = flags as RestartFlags;
        if f & RestartFlags_::kLatencyChanged != 0 {
            self.flags.latency_changed.store(true, Ordering::Release);
        }
        if f & (RestartFlags_::kReloadComponent | RestartFlags_::kIoChanged) != 0 {
            self.flags.restart.store(true, Ordering::Release);
        }
        if f & RestartFlags_::kParamValuesChanged != 0 {
            self.flags.dirty.store(true, Ordering::Release);
        }
        kResultOk
    }
}

impl IComponentHandler2Trait for Handler {
    unsafe fn setDirty(&self, state: TBool) -> tresult {
        if state != 0 {
            self.flags.dirty.store(true, Ordering::Release);
        }
        kResultOk
    }

    unsafe fn requestOpenEditor(&self, _name: FIDString) -> tresult {
        kNotImplemented
    }

    unsafe fn startGroupEdit(&self) -> tresult {
        kResultOk
    }

    unsafe fn finishGroupEdit(&self) -> tresult {
        kResultOk
    }
}

/// Fenster um den Editor: nimmt Größenwünsche entgegen; unter Linux zusätzlich die Ereignisschleife
struct Frame {
    host: Arc<EditorHost>,
}

#[cfg(not(target_os = "linux"))]
impl Class for Frame {
    type Interfaces = (IPlugFrame,);
}

#[cfg(target_os = "linux")]
impl Class for Frame {
    type Interfaces = (IPlugFrame, Linux::IRunLoop);
}

impl IPlugFrameTrait for Frame {
    unsafe fn resizeView(&self, view: *mut IPlugView, size: *mut ViewRect) -> tresult {
        if size.is_null() {
            return kInvalidArgument;
        }
        let r = *size;
        let (w, h) = ((r.right - r.left).max(1) as u32, (r.bottom - r.top).max(1) as u32);
        if !(self.host.resize)(w, h) {
            return kResultFalse;
        }
        if let Some(v) = vst3::ComRef::from_raw(view) {
            v.onSize(size);
        }
        kResultTrue
    }
}

#[cfg(target_os = "linux")]
impl Linux::IRunLoopTrait for Frame {
    unsafe fn registerEventHandler(&self, handler: *mut Linux::IEventHandler, fd: Linux::FileDescriptor) -> tresult {
        super::runloop::register_fd(handler, fd)
    }

    unsafe fn unregisterEventHandler(&self, handler: *mut Linux::IEventHandler) -> tresult {
        super::runloop::unregister_fd(handler)
    }

    unsafe fn registerTimer(&self, handler: *mut Linux::ITimerHandler, ms: Linux::TimerInterval) -> tresult {
        super::runloop::register_timer(handler, ms)
    }

    unsafe fn unregisterTimer(&self, handler: *mut Linux::ITimerHandler) -> tresult {
        super::runloop::unregister_timer(handler)
    }
}

/// Eine Parameter-Spur für einen Block
struct ParamQueue {
    id: Cell<ParamID>,
    points: UnsafeCell<Vec<(i32, f64)>>,
}

impl Class for ParamQueue {
    type Interfaces = (IParamValueQueue,);
}

impl IParamValueQueueTrait for ParamQueue {
    unsafe fn getParameterId(&self) -> ParamID {
        self.id.get()
    }

    unsafe fn getPointCount(&self) -> int32 {
        (&*self.points.get()).len() as int32
    }

    unsafe fn getPoint(&self, index: int32, offset: *mut int32, value: *mut ParamValue) -> tresult {
        match (&*self.points.get()).get(index as usize) {
            Some(&(o, v)) => {
                *offset = o;
                *value = v;
                kResultOk
            }
            None => kResultFalse,
        }
    }

    unsafe fn addPoint(&self, offset: int32, value: ParamValue, index: *mut int32) -> tresult {
        let p = &mut *self.points.get();
        // Gleicher Zeitpunkt: überschreiben; voll: letzten Punkt ersetzen (keine Speicheranforderung)
        let full = p.len() >= MAX_POINTS;
        if let Some(last) = p.last_mut().filter(|l| l.0 == offset || full) {
            *last = (offset, value);
        } else {
            p.push((offset, value));
        }
        if !index.is_null() {
            *index = p.len() as int32 - 1;
        }
        kResultOk
    }
}

/// Parameteränderungen eines Blocks (fester Vorrat, keine Speicheranforderung im Audio-Thread)
struct ParamChanges {
    queues: Vec<ComWrapper<ParamQueue>>,
    ptrs: Vec<*mut IParamValueQueue>,
    used: Cell<usize>,
}

impl ParamChanges {
    fn new() -> ComWrapper<ParamChanges> {
        let queues: Vec<_> = (0..MAX_PARAMS)
            .map(|_| {
                ComWrapper::new(ParamQueue {
                    id: Cell::new(0),
                    points: UnsafeCell::new(Vec::with_capacity(MAX_POINTS)),
                })
            })
            .collect();
        let ptrs = queues.iter().map(|q| q.as_com_ref::<IParamValueQueue>().unwrap().as_ptr()).collect();
        ComWrapper::new(ParamChanges {
            queues,
            ptrs,
            used: Cell::new(0),
        })
    }

    fn clear(&self) {
        for q in &self.queues[..self.used.get()] {
            unsafe { (*q.points.get()).clear() };
        }
        self.used.set(0);
    }

    fn queue(&self, id: ParamID) -> Option<usize> {
        let n = self.used.get();
        if let Some(i) = self.queues[..n].iter().position(|q| q.id.get() == id) {
            return Some(i);
        }
        if n >= MAX_PARAMS {
            return None;
        }
        self.queues[n].id.set(id);
        unsafe { (*self.queues[n].points.get()).clear() };
        self.used.set(n + 1);
        Some(n)
    }

    fn add(&self, id: ParamID, value: f64) {
        if let Some(i) = self.queue(id) {
            unsafe { self.queues[i].addPoint(0, value, ptr::null_mut()) };
        }
    }
}

impl Class for ParamChanges {
    type Interfaces = (IParameterChanges,);
}

impl IParameterChangesTrait for ParamChanges {
    unsafe fn getParameterCount(&self) -> int32 {
        self.used.get() as int32
    }

    unsafe fn getParameterData(&self, index: int32) -> *mut IParamValueQueue {
        if (index as usize) < self.used.get() {
            self.ptrs[index as usize]
        } else {
            ptr::null_mut()
        }
    }

    unsafe fn addParameterData(&self, id: *const ParamID, index: *mut int32) -> *mut IParamValueQueue {
        if id.is_null() {
            return ptr::null_mut();
        }
        match self.queue(*id) {
            Some(i) => {
                if !index.is_null() {
                    *index = i as int32;
                }
                self.ptrs[i]
            }
            None => ptr::null_mut(),
        }
    }
}

/// Noten eines Blocks für Instrumente (fester Vorrat, keine Speicheranforderung im Audio-Thread)
struct EventList {
    events: UnsafeCell<Vec<Event>>,
}

impl EventList {
    fn new() -> ComWrapper<EventList> {
        ComWrapper::new(EventList {
            events: UnsafeCell::new(Vec::with_capacity(MAX_EVENTS)),
        })
    }

    /// Nur im Audio-Thread
    unsafe fn fill(&self, notes: &[NoteEvent], n: usize) {
        let ev = &mut *self.events.get();
        ev.clear();
        for e in notes.iter().take(MAX_EVENTS) {
            let mut x: Event = std::mem::zeroed();
            x.busIndex = 0;
            x.sampleOffset = (e.offset as usize).min(n.saturating_sub(1)) as int32;
            x.flags = Event_::EventFlags_::kIsLive as uint16;
            if e.on {
                x.r#type = Event_::EventTypes_::kNoteOnEvent as uint16;
                x.__field0.noteOn = NoteOnEvent {
                    channel: 0,
                    pitch: e.pitch as int16,
                    tuning: 0.0,
                    velocity: e.vel,
                    length: 0,
                    noteId: -1,
                };
            } else {
                x.r#type = Event_::EventTypes_::kNoteOffEvent as uint16;
                x.__field0.noteOff = NoteOffEvent {
                    channel: 0,
                    pitch: e.pitch as int16,
                    velocity: e.vel,
                    noteId: -1,
                    tuning: 0.0,
                };
            }
            ev.push(x);
        }
    }
}

impl Class for EventList {
    type Interfaces = (IEventList,);
}

impl IEventListTrait for EventList {
    unsafe fn getEventCount(&self) -> int32 {
        (&*self.events.get()).len() as int32
    }

    unsafe fn getEvent(&self, index: int32, e: *mut Event) -> tresult {
        match (&*self.events.get()).get(index as usize) {
            Some(x) if !e.is_null() => {
                *e = *x;
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn addEvent(&self, e: *mut Event) -> tresult {
        let ev = &mut *self.events.get();
        if e.is_null() || ev.len() >= MAX_EVENTS {
            return kResultFalse;
        }
        ev.push(*e);
        kResultOk
    }
}

// ---------------------------------------------------------------------------------------------
// Instanz
// ---------------------------------------------------------------------------------------------

struct Bus {
    chans: Vec<Vec<f32>>,
    ptrs: Vec<*mut f32>,
}

impl Bus {
    fn new(n: usize) -> Self {
        let mut chans: Vec<Vec<f32>> = (0..n).map(|_| vec![0.0; MAX_BLOCK]).collect();
        let ptrs = chans.iter_mut().map(|c| c.as_mut_ptr()).collect();
        Bus { chans, ptrs }
    }

    fn buffers(&mut self) -> AudioBusBuffers {
        AudioBusBuffers {
            numChannels: self.ptrs.len() as int32,
            silenceFlags: 0,
            __field0: AudioBusBuffers__type0 {
                channelBuffers32: self.ptrs.as_mut_ptr(),
            },
        }
    }
}

struct Audio {
    ins: Vec<Bus>,
    outs: Vec<Bus>,
    in_bufs: Vec<AudioBusBuffers>,
    out_bufs: Vec<AudioBusBuffers>,
    in_changes: ComWrapper<ParamChanges>,
    out_changes: ComWrapper<ParamChanges>,
    from_ui: rtrb::Consumer<(u32, f64)>,
    to_ui: rtrb::Producer<(u32, f64)>,
    continuous: i64,
    /// Noten an den ersten Event-Eingang (Instrumente); nur wenn es einen gibt
    events: ComWrapper<EventList>,
    has_events: bool,
}

struct View {
    view: ComPtr<IPlugView>,
    _frame: ComWrapper<Frame>,
}

pub struct Vst3Plugin {
    _module: Arc<Module>,
    component: ComPtr<IComponent>,
    /// Eigene Referenz auf die Prozessor-Schnittstelle; wird vor terminate() abgegeben
    processor: Mutex<Option<ComPtr<IAudioProcessor>>>,
    proc_raw: *mut IAudioProcessor,
    controller: Option<ComPtr<IEditController>>,
    /// Controller ist eine eigene Klasse (muss eigens beendet werden)
    separate: bool,
    connections: Mutex<Option<(ComPtr<IConnectionPoint>, ComPtr<IConnectionPoint>)>>,
    _handler: ComWrapper<Handler>,
    _host: ComWrapper<HostApp>,
    audio: UnsafeCell<Audio>,
    from_audio: Mutex<rtrb::Consumer<(u32, f64)>>,
    active: Mutex<bool>,
    view: Mutex<Option<View>>,
    /// Rechnet für Export/Bounce (kOffline statt kRealtime)
    offline: AtomicBool,
}

unsafe impl Send for Vst3Plugin {}
unsafe impl Sync for Vst3Plugin {}

impl Vst3Plugin {
    pub fn create(path: &str, id: &str, flags: Arc<Flags>) -> Result<Self, String> {
        let module = load_module(Path::new(path))?;
        let cid = tuid_from_hex(id).ok_or("ungültige Klassen-ID")?;
        let host = ComWrapper::new(HostApp);
        let host_unknown = host.as_com_ref::<IHostApplication>().unwrap().as_ptr() as *mut FUnknown;
        unsafe {
            if let Some(f3) = module.factory.cast::<IPluginFactory3>() {
                f3.setHostContext(host_unknown);
            }
            let mut obj: *mut c_void = ptr::null_mut();
            let iid = IComponent::IID.map(|b| b as c_char);
            if module.factory.createInstance(cid.as_ptr(), iid.as_ptr(), &mut obj) != kResultOk {
                return Err("Plugin ließ sich nicht erzeugen".into());
            }
            let component = ComPtr::<IComponent>::from_raw(obj as *mut IComponent).ok_or("Plugin ließ sich nicht erzeugen")?;
            if component.initialize(host_unknown) != kResultOk {
                return Err("Plugin ließ sich nicht starten".into());
            }
            let processor = match component.cast::<IAudioProcessor>() {
                Some(p) => p,
                None => {
                    component.terminate();
                    return Err("Plugin rechnet kein Audio".into());
                }
            };
            // Controller: dieselbe Klasse oder eine eigene
            let mut separate = false;
            let mut controller = component.cast::<IEditController>();
            if controller.is_none() {
                let mut ccid: TUID = [0; 16];
                if component.getControllerClassId(&mut ccid) == kResultOk && ccid != [0; 16] {
                    let mut obj: *mut c_void = ptr::null_mut();
                    let iid = IEditController::IID.map(|b| b as c_char);
                    if module.factory.createInstance(ccid.as_ptr(), iid.as_ptr(), &mut obj) == kResultOk {
                        if let Some(c) = ComPtr::<IEditController>::from_raw(obj as *mut IEditController) {
                            if c.initialize(host_unknown) == kResultOk {
                                separate = true;
                                controller = Some(c);
                            }
                        }
                    }
                }
            }
            let (to_audio, from_ui) = rtrb::RingBuffer::new(1024);
            let (to_ui, from_audio) = rtrb::RingBuffer::new(1024);
            let handler = ComWrapper::new(Handler {
                flags,
                to_audio: Mutex::new(to_audio),
            });
            let mut connections = None;
            if let Some(c) = &controller {
                c.setComponentHandler(handler.as_com_ref::<IComponentHandler>().unwrap().as_ptr());
                if separate {
                    if let (Some(a), Some(b)) = (component.cast::<IConnectionPoint>(), c.cast::<IConnectionPoint>()) {
                        a.connect(b.as_ptr());
                        b.connect(a.as_ptr());
                        connections = Some((a, b));
                    }
                }
            }
            let plugin = Vst3Plugin {
                _module: module.clone(),
                component,
                proc_raw: processor.as_ptr(),
                processor: Mutex::new(Some(processor)),
                controller,
                separate,
                connections: Mutex::new(connections),
                _handler: handler,
                _host: host,
                audio: UnsafeCell::new(Audio {
                    ins: vec![],
                    outs: vec![],
                    in_bufs: vec![],
                    out_bufs: vec![],
                    in_changes: ParamChanges::new(),
                    out_changes: ParamChanges::new(),
                    from_ui,
                    to_ui,
                    continuous: 0,
                    events: EventList::new(),
                    has_events: false,
                }),
                from_audio: Mutex::new(from_audio),
                active: Mutex::new(false),
                view: Mutex::new(None),
                offline: AtomicBool::new(false),
            };
            // Controller mit dem Anfangszustand der Komponente abgleichen
            plugin.sync_controller();
            Ok(plugin)
        }
    }

    /// Prozessor (lebt bis destroy)
    fn proc(&self) -> vst3::ComRef<'_, IAudioProcessor> {
        unsafe { vst3::ComRef::from_raw(self.proc_raw).expect("Prozessor fehlt") }
    }

    fn sync_controller(&self) {
        let Some(c) = &self.controller else { return };
        if !self.separate {
            return;
        }
        unsafe {
            let s = MemStream::new(vec![]);
            if self.component.getState(s.as_com_ref::<IBStream>().unwrap().as_ptr()) == kResultOk {
                let data = s.take();
                let r = MemStream::new(data);
                c.setComponentState(r.as_com_ref::<IBStream>().unwrap().as_ptr());
            }
        }
    }

    /// Busse einrichten; gibt die Kanalzahlen je Bus zurück und ob es einen Noten-Eingang gibt
    unsafe fn setup_buses(&self) -> (Vec<usize>, Vec<usize>, bool) {
        let audio = MediaTypes_::kAudio as MediaType;
        let (din, dout) = (BusDirections_::kInput as BusDirection, BusDirections_::kOutput as BusDirection);
        let n_in = self.component.getBusCount(audio, din).max(0) as usize;
        let n_out = self.component.getBusCount(audio, dout).max(0) as usize;
        let read = |dir, n: usize| -> Vec<SpeakerArrangement> {
            (0..n)
                .map(|i| {
                    let mut a: SpeakerArrangement = 0;
                    self.proc().getBusArrangement(dir, i as int32, &mut a);
                    a
                })
                .collect()
        };
        let mut ins = read(din, n_in);
        let mut outs = read(dout, n_out);
        if let Some(a) = ins.first_mut() {
            *a = SpeakerArr::kStereo;
        }
        if let Some(a) = outs.first_mut() {
            *a = SpeakerArr::kStereo;
        }
        if self
            .proc()
            .setBusArrangements(ins.as_mut_ptr(), n_in as int32, outs.as_mut_ptr(), n_out as int32)
            != kResultTrue
        {
            // Plugin will etwas anderes (z. B. mono): seine Anordnung nehmen
            ins = read(din, n_in);
            outs = read(dout, n_out);
        }
        // Nur die Haupt-Busse an, Sidechain aus; Noten nur auf den ersten Event-Eingang (Instrumente)
        for i in 0..n_in {
            self.component.activateBus(audio, din, i as int32, (i == 0) as TBool);
        }
        for i in 0..n_out {
            self.component.activateBus(audio, dout, i as int32, (i == 0) as TBool);
        }
        let event = MediaTypes_::kEvent as MediaType;
        let events_in = self.component.getBusCount(event, din).max(0);
        for dir in [din, dout] {
            for i in 0..self.component.getBusCount(event, dir).max(0) {
                self.component.activateBus(event, dir, i, (dir == din && i == 0) as TBool);
            }
        }
        let count = |a: &SpeakerArrangement| (a.count_ones() as usize).min(32);
        (ins.iter().map(count).collect(), outs.iter().map(count).collect(), events_in > 0)
    }
}

impl Vst3Plugin {
    fn process_mode(&self) -> int32 {
        if self.offline.load(Ordering::Relaxed) {
            ProcessModes_::kOffline as int32
        } else {
            ProcessModes_::kRealtime as int32
        }
    }
}

impl Backend for Vst3Plugin {
    fn set_offline(&self) {
        self.offline.store(true, Ordering::Relaxed);
    }

    fn activate(&self, sr: f64, max_block: u32) -> Result<(), String> {
        let mut active = self.active.lock().map_err(|_| "gesperrt")?;
        if *active {
            return Ok(());
        }
        unsafe {
            if self.proc().canProcessSampleSize(SymbolicSampleSizes_::kSample32 as int32) != kResultTrue {
                return Err("Plugin kann kein 32-Bit-Audio".into());
            }
            let (ins, outs, has_events) = self.setup_buses();
            if outs.first().is_none_or(|n| *n == 0) {
                return Err("Plugin hat keinen Audio-Ausgang".into());
            }
            let a = &mut *self.audio.get();
            a.has_events = has_events;
            a.ins = ins.iter().map(|&n| Bus::new(n)).collect();
            a.outs = outs.iter().map(|&n| Bus::new(n)).collect();
            a.in_bufs = a.ins.iter_mut().map(|b| b.buffers()).collect();
            a.out_bufs = a.outs.iter_mut().map(|b| b.buffers()).collect();
            let mut setup = ProcessSetup {
                processMode: self.process_mode(),
                symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
                maxSamplesPerBlock: max_block as int32,
                sampleRate: sr,
            };
            if self.proc().setupProcessing(&mut setup) != kResultOk {
                return Err("Plugin lehnt Samplerate/Blockgröße ab".into());
            }
            if self.component.setActive(1) != kResultOk {
                return Err("Plugin ließ sich nicht aktivieren".into());
            }
            self.proc().setProcessing(1);
        }
        *active = true;
        Ok(())
    }

    fn deactivate(&self) {
        let Ok(mut active) = self.active.lock() else { return };
        if !*active {
            return;
        }
        unsafe {
            self.proc().setProcessing(0);
            self.component.setActive(0);
        }
        *active = false;
    }

    fn latency(&self) -> u32 {
        unsafe { self.proc().getLatencySamples() }
    }

    fn save(&self) -> Option<Vec<u8>> {
        unsafe {
            let s = MemStream::new(vec![]);
            if self.component.getState(s.as_com_ref::<IBStream>().unwrap().as_ptr()) != kResultOk {
                return None;
            }
            let comp = s.take();
            let mut ctrl = vec![];
            if let Some(c) = &self.controller {
                let s = MemStream::new(vec![]);
                if c.getState(s.as_com_ref::<IBStream>().unwrap().as_ptr()) == kResultOk {
                    ctrl = s.take();
                }
            }
            Some(pack_state(&comp, &ctrl))
        }
    }

    fn load(&self, data: &[u8]) -> Result<(), String> {
        let (comp, ctrl) = unpack_state(data).ok_or("Zustand unlesbar")?;
        unsafe {
            let s = MemStream::new(comp.to_vec());
            if self.component.setState(s.as_com_ref::<IBStream>().unwrap().as_ptr()) != kResultOk {
                return Err("Plugin hat den Zustand abgelehnt".into());
            }
            if let Some(c) = &self.controller {
                let s = MemStream::new(comp.to_vec());
                c.setComponentState(s.as_com_ref::<IBStream>().unwrap().as_ptr());
                if !ctrl.is_empty() {
                    let s = MemStream::new(ctrl.to_vec());
                    c.setState(s.as_com_ref::<IBStream>().unwrap().as_ptr());
                }
            }
        }
        Ok(())
    }

    fn open_editor(&self, parent: ParentWindow, scale: f64, host: Arc<EditorHost>) -> Result<(u32, u32), String> {
        let c = self.controller.as_ref().ok_or("Plugin hat keine Oberfläche")?;
        self.close_editor();
        unsafe {
            let view = ComPtr::<IPlugView>::from_raw(c.createView(ViewType::kEditor)).ok_or("Plugin hat keine Oberfläche")?;
            if view.isPlatformTypeSupported(platform_type()) != kResultTrue {
                return Err("Oberfläche passt nicht zu diesem System".into());
            }
            let frame = ComWrapper::new(Frame { host });
            view.setFrame(frame.as_com_ref::<IPlugFrame>().unwrap().as_ptr());
            if let Some(s) = view.cast::<IPlugViewContentScaleSupport>() {
                s.setContentScaleFactor(scale as f32);
            }
            let handle: *mut c_void = match parent {
                ParentWindow::Win32(h) => h,
                ParentWindow::X11(x) => x as usize as *mut c_void,
            };
            if view.attached(handle, platform_type()) != kResultOk {
                view.setFrame(ptr::null_mut());
                return Err("Oberfläche ließ sich nicht öffnen".into());
            }
            let mut r = ViewRect {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            };
            view.getSize(&mut r);
            let size = ((r.right - r.left).max(100) as u32, (r.bottom - r.top).max(60) as u32);
            if let Ok(mut v) = self.view.lock() {
                *v = Some(View { view, _frame: frame });
            }
            Ok(size)
        }
    }

    fn editor_resized(&self, w: u32, h: u32) -> Option<(u32, u32)> {
        let guard = self.view.lock().ok()?;
        let v = guard.as_ref()?;
        unsafe {
            if v.view.canResize() != kResultTrue {
                return None;
            }
            let mut r = ViewRect {
                left: 0,
                top: 0,
                right: w as int32,
                bottom: h as int32,
            };
            v.view.checkSizeConstraint(&mut r);
            v.view.onSize(&mut r);
            Some(((r.right - r.left).max(1) as u32, (r.bottom - r.top).max(1) as u32))
        }
    }

    fn editor_can_resize(&self) -> bool {
        self.view
            .lock()
            .ok()
            .is_some_and(|g| g.as_ref().is_some_and(|v| unsafe { v.view.canResize() == kResultTrue }))
    }

    fn close_editor(&self) {
        let v = self.view.lock().ok().and_then(|mut v| v.take());
        if let Some(v) = v {
            unsafe {
                v.view.removed();
                v.view.setFrame(ptr::null_mut());
            }
        }
    }

    fn tick(&self) {
        // Ausgabe-Parameter (Meter, Pegelreduktion) an den Controller
        let Some(c) = &self.controller else { return };
        let Ok(mut q) = self.from_audio.lock() else { return };
        while let Ok((id, v)) = q.pop() {
            unsafe { c.setParamNormalized(id, v) };
        }
    }

    unsafe fn process(&self, l: &mut [f32], r: &mut [f32], n: usize, t: &Transport, notes: &[NoteEvent]) {
        let a = &mut *self.audio.get();
        let n = n.min(MAX_BLOCK);
        if a.has_events {
            a.events.fill(notes, n);
        }
        a.in_changes.clear();
        a.out_changes.clear();
        while let Ok((id, v)) = a.from_ui.pop() {
            a.in_changes.add(id, v);
        }
        for (i, bus) in a.ins.iter_mut().enumerate() {
            let ch = bus.chans.len();
            for (c, buf) in bus.chans.iter_mut().enumerate() {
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
        let mut ctx: ProcessContext = std::mem::zeroed();
        ctx.state = (ProcessContext_::StatesAndFlags_::kTempoValid
            | ProcessContext_::StatesAndFlags_::kProjectTimeMusicValid
            | ProcessContext_::StatesAndFlags_::kTimeSigValid
            | ProcessContext_::StatesAndFlags_::kContTimeValid
            | if t.playing { ProcessContext_::StatesAndFlags_::kPlaying } else { 0 }) as uint32;
        ctx.sampleRate = t.sr;
        ctx.projectTimeSamples = t.pos;
        ctx.continousTimeSamples = a.continuous;
        ctx.projectTimeMusic = t.pos as f64 / t.sr * t.bpm / 60.0;
        ctx.tempo = t.bpm;
        ctx.timeSigNumerator = 4;
        ctx.timeSigDenominator = 4;
        a.continuous += n as i64;
        let mut data = ProcessData {
            processMode: self.process_mode(),
            symbolicSampleSize: SymbolicSampleSizes_::kSample32 as int32,
            numSamples: n as int32,
            numInputs: a.in_bufs.len() as int32,
            numOutputs: a.out_bufs.len() as int32,
            inputs: if a.in_bufs.is_empty() { ptr::null_mut() } else { a.in_bufs.as_mut_ptr() },
            outputs: a.out_bufs.as_mut_ptr(),
            inputParameterChanges: a.in_changes.as_com_ref::<IParameterChanges>().unwrap().as_ptr(),
            outputParameterChanges: a.out_changes.as_com_ref::<IParameterChanges>().unwrap().as_ptr(),
            inputEvents: if a.has_events {
                a.events.as_com_ref::<IEventList>().unwrap().as_ptr()
            } else {
                ptr::null_mut()
            },
            outputEvents: ptr::null_mut(),
            processContext: &mut ctx,
        };
        if self.proc().process(&mut data) != kResultOk {
            return;
        }
        // Ausgabe-Parameter: letzter Wert je Parameter an den Controller
        for i in 0..a.out_changes.used.get() {
            let q = &a.out_changes.queues[i];
            if let Some(&(_, v)) = (&*q.points.get()).last() {
                let _ = a.to_ui.push((q.id.get(), v));
            }
        }
        let out = &a.outs[0];
        match out.chans.len() {
            1 => {
                l[..n].copy_from_slice(&out.chans[0][..n]);
                r[..n].copy_from_slice(&out.chans[0][..n]);
            }
            _ => {
                l[..n].copy_from_slice(&out.chans[0][..n]);
                r[..n].copy_from_slice(&out.chans[1][..n]);
            }
        }
    }

    fn destroy(&self) {
        self.close_editor();
        self.deactivate();
        unsafe {
            let conn = self.connections.lock().ok().and_then(|mut c| c.take());
            if let Some((a, b)) = conn {
                a.disconnect(b.as_ptr());
                b.disconnect(a.as_ptr());
            }
            // Eigene Referenzen vor terminate() abgeben (manche Plugins prüfen das)
            drop(self.processor.lock().ok().and_then(|mut p| p.take()));
            if let Some(c) = &self.controller {
                c.setComponentHandler(ptr::null_mut());
                if self.separate {
                    c.terminate();
                }
            }
            self.component.terminate();
        }
    }
}

fn platform_type() -> FIDString {
    if cfg!(target_os = "windows") {
        kPlatformTypeHWND
    } else {
        kPlatformTypeX11EmbedWindowID
    }
}

const STATE_MAGIC: &[u8; 4] = b"FDV3";

/// Zustand von Komponente und Controller in einem Block
fn pack_state(comp: &[u8], ctrl: &[u8]) -> Vec<u8> {
    let mut v = Vec::with_capacity(12 + comp.len() + ctrl.len());
    v.extend_from_slice(STATE_MAGIC);
    v.extend_from_slice(&(comp.len() as u32).to_le_bytes());
    v.extend_from_slice(comp);
    v.extend_from_slice(&(ctrl.len() as u32).to_le_bytes());
    v.extend_from_slice(ctrl);
    v
}

fn unpack_state(d: &[u8]) -> Option<(&[u8], &[u8])> {
    if d.len() < 12 || &d[..4] != STATE_MAGIC {
        return None;
    }
    let a = u32::from_le_bytes(d[4..8].try_into().ok()?) as usize;
    let comp = d.get(8..8 + a)?;
    let rest = &d[8 + a..];
    let b = u32::from_le_bytes(rest.get(..4)?.try_into().ok()?) as usize;
    let ctrl = rest.get(4..4 + b)?;
    Some((comp, ctrl))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_roundtrip_and_ids() {
        let p = pack_state(b"abc", b"");
        assert_eq!(unpack_state(&p), Some((&b"abc"[..], &b""[..])));
        assert_eq!(unpack_state(b"nope"), None);
        let t: TUID = std::array::from_fn(|i| (i * 17) as u8 as c_char);
        assert_eq!(tuid_from_hex(&tuid_hex(&t)), Some(t));
    }
}
