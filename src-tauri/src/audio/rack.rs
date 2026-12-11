//! FX-Rack einer Spur in der nativen Engine (wie src/audio/fxrack.ts): Module hintereinander,
//! hinter EQ/Kompressor und vor dem Fader.
//!
//! Jeder Platz blendet bei IN klickfrei zwischen Effekt und trockenem Signal um (Zeitkonstante
//! 15 ms wie setTargetAtTime im Browser). Ist ein Modul ganz aus, rechnet es nicht mehr und
//! vergisst seinen Zustand (wie der Worklet ohne Eingang). Neue Reihenfolge, neue oder entfernte
//! Module: Ausgang kurz zu (5 ms), umstecken, wieder auf.
//!
//! Module, die die native Engine noch nicht rechnen kann, lassen das Signal unverändert durch.
//!
//! Echtzeit: Racks werden im Steuer-Thread gebaut und fertig herübergereicht; der Audio-Thread
//! übernimmt nur die Zustände der Module, die es schon gab (std::mem::swap), und gibt das alte Rack
//! zum Freigeben zurück.

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;

use serde::Deserialize;

use super::color::Delay;
use super::conv::Convolver;
use super::denoise::{profile_of, DN_BANDS};
use super::fxdsp::{FxDsp, FxKind, FxParams};
use super::mix::MAX_BLOCK;
use crate::plugins::{Plugin, PluginRef};

/// Zeitkonstante der IN-Umschaltung (s), wie in fxrack.ts
const SLOT_TAU: f64 = 0.015;
/// Zeitkonstante beim Umstecken (s)
const REWIRE_TAU: f64 = 0.005;
/// Unter diesem Anteil gilt ein Weg als zu
const SILENT: f64 = 1e-4;

/// Ein Modul, wie es aus der Oberfläche kommt (FxUnit in src/fx/types.ts)
#[derive(Deserialize, Debug, Clone)]
pub struct FxUnitSpec {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub on: bool,
    #[serde(default)]
    pub params: HashMap<String, f64>,
    /// Fremdes Plugin (type "plugin"): welches, und sein gespeicherter Zustand
    #[serde(default)]
    pub plugin: Option<PluginRef>,
    /// Laufende Instanz, von der Engine angehängt (PluginHost::attach)
    #[serde(skip)]
    pub plug: Option<Arc<Plugin>>,
}

impl FxUnitSpec {
    /// Fester Schlüssel des Moduls für den Audio-Thread
    pub fn key(&self) -> u64 {
        unit_key(&self.id)
    }

    pub fn params(&self) -> Option<FxParams> {
        FxKind::parse(&self.kind).map(|k| FxParams::from_map(k, &self.params))
    }

    /// Gleiche Werte außerhalb von FxParams (gelerntes Rauschbild des DENOISER)? Sonst muss das
    /// Rack neu gebaut werden, Cmd::Unit trägt sie nicht.
    pub fn same_extra(&self, o: &FxUnitSpec) -> bool {
        self.kind != "denoise" || profile_of(&self.params) == profile_of(&o.params)
    }

    /// Laufzeit in Samples, auch wenn das Modul aus ist (der trockene Weg wartet genauso lange)
    pub fn latency(&self) -> usize {
        if let Some(p) = &self.plug {
            return p.latency();
        }
        FxKind::parse(&self.kind).map_or(0, |k| k.latency())
    }
}

/// Laufzeit eines ganzen Racks (Samples), wie rackLatency in fxrack.ts
pub fn rack_latency(units: &[FxUnitSpec]) -> usize {
    units.iter().map(|u| u.latency()).sum()
}

pub fn unit_key(id: &str) -> u64 {
    let mut h = std::collections::hash_map::DefaultHasher::new();
    id.hash(&mut h);
    h.finish()
}

/// Pegelreduktion eines Moduls für das Meter auf der Frontplatte (dB als f32-Bits, größter Wert seit
/// dem letzten Auslesen)
pub struct SlotMeter {
    bits: AtomicU32,
    /// Letzten Wert zeigen statt des größten (Notenanzeige von PITCH TUNE)
    last: bool,
    /// DENOISER: frisch gelerntes Rauschbild (dB je Band als f32-Bits), gültig wenn learned_new
    learned: [AtomicU32; DN_BANDS],
    learned_new: AtomicBool,
}

impl Default for SlotMeter {
    fn default() -> Self {
        Self {
            bits: AtomicU32::new(0),
            last: false,
            learned: std::array::from_fn(|_| AtomicU32::new(0)),
            learned_new: AtomicBool::new(false),
        }
    }
}

impl SlotMeter {
    pub fn take(&self) -> f32 {
        if self.last {
            return f32::from_bits(self.bits.load(Ordering::Relaxed));
        }
        f32::from_bits(self.bits.swap(0, Ordering::Relaxed))
    }

    fn report(&self, gr: f64) {
        let v = (gr.max(0.0) as f32).to_bits();
        if self.last {
            self.bits.store(v, Ordering::Relaxed);
        } else {
            self.bits.fetch_max(v, Ordering::Relaxed);
        }
    }

    /// Gelerntes Rauschbild melden (Audio-Thread, ohne Allokation)
    fn publish(&self, db: &[f64; DN_BANDS]) {
        for (a, v) in self.learned.iter().zip(db) {
            a.store((*v as f32).to_bits(), Ordering::Relaxed);
        }
        self.learned_new.store(true, Ordering::Release);
    }

    /// Gelerntes Rauschbild abholen (Steuer-Thread), einmal
    pub fn take_learned(&self) -> Option<Vec<f32>> {
        if !self.learned_new.swap(false, Ordering::Acquire) {
            return None;
        }
        Some(self.learned.iter().map(|a| f32::from_bits(a.load(Ordering::Relaxed))).collect())
    }

    /// Ganz aus: Anzeige leeren
    fn clear(&self) {
        self.bits.store(0, Ordering::Relaxed);
    }
}

/// Rechnendes Teil eines Platzes: eigene DSP oder fremdes Plugin
enum Unit<'a> {
    Fx(&'a mut FxDsp),
    Plug(&'a Plugin),
}

impl Unit<'_> {
    /// Macht aus Mono Stereo (Plugins rechnen immer stereo)
    fn widens(&self) -> bool {
        match self {
            Unit::Fx(d) => d.kind().widens(),
            Unit::Plug(_) => true,
        }
    }

    fn process(&mut self, l: &mut [f32], r: Option<&mut [f32]>, n: usize) -> f64 {
        match self {
            Unit::Fx(d) => d.process(l, r, n),
            Unit::Plug(p) => {
                if let Some(r) = r {
                    p.process(l, r, n);
                }
                0.0
            }
        }
    }

    fn reset(&mut self) {
        if let Unit::Fx(d) = self {
            d.reset();
        }
    }

    /// Überbrücktes Plugin rechnet weiter auf Stille
    fn idle(&self, n: usize) {
        if let Unit::Plug(p) = self {
            p.idle(n);
        }
    }
}

struct Slot {
    key: u64,
    dsp: Option<Box<FxDsp>>,
    /// Fremdes Plugin statt eigener DSP
    plug: Option<Arc<Plugin>>,
    params: Option<FxParams>,
    /// Trockener Weg eines Moduls mit Laufzeit: wartet genauso lange wie der Effekt
    align: Option<Box<Delay>>,
    on: bool,
    /// Anteil des Effekts (0 = trocken, 1 = nur Effekt)
    wet: f64,
    /// Rechnet das Modul gerade?
    active: bool,
    meter: Arc<SlotMeter>,
}

pub struct Rack {
    slots: Vec<Slot>,
    /// Laufzeit (Samples), wie rack_latency
    pub latency: usize,
    sr: f64,
    /// Ausgangspegel beim Umstecken
    gain: f64,
    /// Neues Rack, das nach dem Ausblenden übernommen wird
    pending: Option<Box<Rack>>,
    /// Abgelöstes Rack, wartet darauf, dass der Steuer-Thread es freigibt
    retired: Option<Box<Rack>>,
    dry: Box<[[f32; MAX_BLOCK]; 2]>,
}

impl Rack {
    /// meters: je Modul-Schlüssel das Meter, das die Engine ausliest
    pub fn new(units: &[FxUnitSpec], sr: f64, meters: &mut HashMap<u64, Arc<SlotMeter>>) -> Self {
        let slots = units
            .iter()
            .map(|u| {
                let key = u.key();
                let params = u.params();
                let dsp = params.map(|p| {
                    let mut d = Box::new(FxDsp::new(p.kind, sr));
                    d.set(&p);
                    d.set_extra(&u.params);
                    d.prepare();
                    d.reset();
                    d
                });
                let plug = if dsp.is_none() { u.plug.clone() } else { None };
                Slot {
                    key,
                    on: u.on,
                    wet: if u.on { 1.0 } else { 0.0 },
                    active: u.on && (dsp.is_some() || plug.is_some()),
                    dsp,
                    plug,
                    params,
                    align: Some(u.latency()).filter(|&l| l > 0).map(|l| Box::new(Delay::new(l))),
                    meter: meters
                        .entry(key)
                        .or_insert_with(|| {
                            Arc::new(SlotMeter {
                                bits: AtomicU32::new(0),
                                last: FxKind::parse(&u.kind).is_some_and(|k| k.meter_last()),
                                ..Default::default()
                            })
                        })
                        .clone(),
                }
            })
            .collect();
        Self {
            slots,
            latency: rack_latency(units),
            sr,
            gain: 1.0,
            pending: None,
            retired: None,
            dry: Box::new([[0.0; MAX_BLOCK]; 2]),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.slots.is_empty() && self.pending.is_none()
    }

    /// Reihenfolge der Module
    fn order(&self) -> impl Iterator<Item = u64> + '_ {
        self.slots.iter().map(|s| s.key)
    }

    /// Zustände aus dem alten Rack übernehmen (gleiches Modul = gleicher Schlüssel und Typ)
    pub fn inherit(&mut self, old: &mut Rack) {
        for s in &mut self.slots {
            let Some(o) = old.slots.iter_mut().find(|o| o.key == s.key) else {
                continue;
            };
            let same = match (&s.dsp, &o.dsp) {
                (Some(a), Some(b)) => a.kind() == b.kind(),
                (None, None) => match (&s.plug, &o.plug) {
                    (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                    (None, None) => true,
                    _ => false,
                },
                _ => false,
            };
            if !same {
                continue;
            }
            s.wet = o.wet;
            s.active = o.active;
            std::mem::swap(&mut s.align, &mut o.align);
            if let (Some(a), Some(b)) = (&mut s.dsp, &mut o.dsp) {
                // Laufenden Zustand übernehmen, dann die neuen Werte darauf
                std::mem::swap(a, b);
                if let Some(p) = &s.params {
                    a.set(p);
                }
                a.adopt(b);
            }
        }
    }

    /// Neues Rack (andere Module, Reihenfolge, Werte): bei gleicher Reihenfolge sofort, sonst erst
    /// ausblenden, dann umstecken
    pub fn replace(&mut self, mut next: Box<Rack>) {
        if let Some(p) = self.pending.take() {
            // Noch nicht übernommenes Rack ist überholt (seine Module sind frisch, die Zustände stecken hier)
            self.retire(p);
        }
        if self.order().eq(next.order()) {
            next.inherit(self);
            next.gain = self.gain;
            next.retired = self.retired.take();
            let old = std::mem::replace(self, *next);
            self.retire(Box::new(old));
            return;
        }
        self.pending = Some(next);
    }

    fn retire(&mut self, r: Box<Rack>) {
        match &mut self.retired {
            None => self.retired = Some(r),
            // Ältestes zuerst behalten; das neue hängt sich an dessen Kette
            Some(x) => x.retire(r),
        }
    }

    /// Abgelöstes Rack für den Steuer-Thread
    pub fn take_retired(&mut self) -> Option<Box<Rack>> {
        self.retired.take()
    }

    /// Reglerwerte und IN eines Moduls (ohne Umstecken)
    pub fn set_unit(&mut self, key: u64, on: bool, params: Option<FxParams>) {
        let targets = self.slots.iter_mut().chain(self.pending.iter_mut().flat_map(|p| p.slots.iter_mut()));
        for s in targets.filter(|s| s.key == key) {
            s.on = on;
            if let (Some(d), Some(p)) = (&mut s.dsp, &params) {
                d.set(p);
                s.params = Some(*p);
                // LEARN beendet: Rauschbild gleich melden (das Rack rechnet nach dem Stoppen evtl. nicht mehr)
                if let Some(db) = d.take_learned() {
                    s.meter.publish(&db);
                }
            }
        }
    }

    /// Neue Faltung (Hall) für ein Modul; gibt zurück, was freizugeben ist
    pub fn load_ir(&mut self, key: u64, conv: Box<Convolver>) -> Option<Box<Convolver>> {
        let targets = self.slots.iter_mut().chain(self.pending.iter_mut().flat_map(|p| p.slots.iter_mut()));
        match targets.filter(|s| s.key == key).find_map(|s| s.dsp.as_mut()) {
            Some(d) => d.load_ir(conv),
            None => Some(conv),
        }
    }

    /// Ausgeblendete Faltung eines Moduls zum Freigeben
    pub fn take_spent(&mut self) -> Option<Box<Convolver>> {
        self.slots.iter_mut().find_map(|s| s.dsp.as_mut().and_then(|d| d.take_spent()))
    }

    /// Rechnet den Block an Ort und Stelle. stereo = false: Mono-Spur, nur l zählt; macht ein
    /// Modul daraus Stereo (CHORUS, Hall), kopiert das Rack l nach r. Gibt zurück, ob r gilt.
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], stereo: bool, n: usize) -> bool {
        let k_slot = (-1.0 / (SLOT_TAU * self.sr)).exp();
        let mut wide = stereo;
        for s in &mut self.slots {
            let mut dsp = match (&mut s.dsp, &s.plug) {
                (Some(d), _) => Unit::Fx(d),
                (None, Some(p)) => Unit::Plug(p),
                _ => continue,
            };
            if !wide && dsp.widens() && (s.on || s.active) {
                r[..n].copy_from_slice(&l[..n]);
                wide = true;
            }
            let mut r = if wide { Some(&mut r[..]) } else { None };
            let target = if s.on { 1.0 } else { 0.0 };
            if let Some(align) = &mut s.align {
                // Laufzeit: trockener Weg immer verzögert, auch wenn das Modul aus ist
                let [dl, dr] = &mut *self.dry;
                for i in 0..n {
                    let x = [l[i] as f64, r.as_ref().map_or(0.0, |r| r[i] as f64)];
                    let y = align.tick(x);
                    dl[i] = y[0] as f32;
                    dr[i] = y[1] as f32;
                }
                if !s.active && !s.on {
                    l[..n].copy_from_slice(&dl[..n]);
                    if let Some(r) = &mut r {
                        r[..n].copy_from_slice(&dr[..n]);
                    }
                    dsp.idle(n);
                    continue;
                }
            }
            if !s.active {
                if !s.on {
                    dsp.idle(n);
                    continue;
                }
                s.active = true;
            }
            if s.wet == target && target == 1.0 {
                let gr = dsp.process(l, r.as_deref_mut(), n);
                s.meter.report(gr);
                continue;
            }
            // Überblenden: trockenes Signal merken (bei Laufzeit schon verzögert), Effekt rechnen, mischen
            let [dl, dr] = &mut *self.dry;
            if s.align.is_none() {
                dl[..n].copy_from_slice(&l[..n]);
                if let Some(r) = &r {
                    dr[..n].copy_from_slice(&r[..n]);
                }
            }
            let gr = dsp.process(l, r.as_deref_mut(), n);
            s.meter.report(gr);
            let mut w = s.wet;
            for i in 0..n {
                w = target + (w - target) * k_slot;
                l[i] = (dl[i] as f64 * (1.0 - w) + l[i] as f64 * w) as f32;
                if let Some(r) = &mut r {
                    r[i] = (dr[i] as f64 * (1.0 - w) + r[i] as f64 * w) as f32;
                }
            }
            if (w - target).abs() < SILENT {
                w = target;
            }
            s.wet = w;
            if w == 0.0 {
                // Ganz aus: nicht mehr rechnen, Zustand vergessen (wie der Worklet ohne Eingang)
                s.active = false;
                dsp.reset();
                s.meter.clear();
            }
        }
        self.rewire(l, if wide { Some(r) } else { None }, n);
        wide
    }

    /// Spur ruht: Plugins bekommen trotzdem Stille (sie übernehmen so Regler aus ihrem Editor)
    pub fn idle(&mut self, n: usize) {
        for s in &self.slots {
            if let Some(p) = &s.plug {
                p.idle(n);
            }
        }
    }

    /// Ausgeklungen: alle Module vergessen ihren Zustand (keine alte Fahne beim nächsten Start)
    pub fn clear(&mut self) {
        self.settle();
        for s in &mut self.slots {
            if let Some(d) = &mut s.dsp {
                d.reset();
            }
            if let Some(a) = &mut s.align {
                a.reset();
            }
        }
    }

    /// Ohne Wiedergabe: Umschaltungen sofort fertig machen (es klingt ja nichts)
    pub fn settle(&mut self) {
        if let Some(mut next) = self.pending.take() {
            next.inherit(self);
            next.retired = self.retired.take();
            let old = std::mem::replace(self, *next);
            self.retire(Box::new(old));
        }
        self.gain = 1.0;
        for s in &mut self.slots {
            s.wet = if s.on { 1.0 } else { 0.0 };
            if !s.on && s.active {
                s.active = false;
                if let Some(d) = &mut s.dsp {
                    d.reset();
                }
            }
        }
    }

    /// Umstecken: ausblenden, neues Rack übernehmen, einblenden
    fn rewire(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>, n: usize) {
        let target = if self.pending.is_some() { 0.0 } else { 1.0 };
        if self.gain == target && target == 1.0 {
            return;
        }
        let k = (-1.0 / (REWIRE_TAU * self.sr)).exp();
        let mut g = self.gain;
        for i in 0..n {
            g = target + (g - target) * k;
            l[i] = (l[i] as f64 * g) as f32;
            if let Some(r) = &mut r {
                r[i] = (r[i] as f64 * g) as f32;
            }
        }
        if (g - target).abs() < SILENT * 10.0 {
            g = target;
        }
        self.gain = g;
        if g == 0.0 {
            if let Some(mut next) = self.pending.take() {
                next.inherit(self);
                next.gain = 0.0;
                let retired = self.retired.take();
                let old = std::mem::replace(self, *next);
                self.retired = retired;
                self.retire(Box::new(old));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit(id: &str, kind: &str, on: bool, params: &[(&str, f64)]) -> FxUnitSpec {
        FxUnitSpec {
            id: id.into(),
            kind: kind.into(),
            on,
            params: params.iter().map(|(k, v)| (k.to_string(), *v)).collect(),
            plugin: None,
            plug: None,
        }
    }

    fn signal(b: usize) -> Vec<f32> {
        (0..128).map(|i| (((b * 128 + i) as f32) * 0.05).sin() * 0.9).collect()
    }

    /// DENOISER: LEARN über das Rack, Rauschbild kommt über das Meter heraus; ein neues Rack mit
    /// dem Bild in den Reglern übernimmt den laufenden Zustand samt Bild
    #[test]
    fn denoiser_learns_and_reports_profile() {
        let sr = 48_000.0;
        let mut on = unit("d", "denoise", true, &[("learn", 1.0)]);
        let mut meters = HashMap::new();
        let mut rack = Rack::new(std::slice::from_ref(&on), sr, &mut meters);
        let mut seed = 7u32;
        let mut hiss = || {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            ((seed >> 8) as f32 / (1u32 << 24) as f32 - 0.5) * 0.01
        };
        for _ in 0..100 {
            let mut x: Vec<f32> = (0..128).map(|_| hiss()).collect();
            rack.process(&mut x, &mut [0.0; 128], false, 128);
        }
        let meter = meters[&unit_key("d")].clone();
        assert!(meter.take_learned().is_none());
        on.params.insert("learn".into(), 0.0);
        on.params.insert("mode".into(), 1.0);
        rack.set_unit(unit_key("d"), true, on.params());
        let db = meter.take_learned().expect("Rauschbild gemeldet");
        assert_eq!(db.len(), DN_BANDS);
        // Gleichverteiltes Rauschen ±0,005: Leistung je Sample ≈ 8,3e-6 → ≈ -51 dB
        assert!(db.iter().all(|v| (*v + 51.0).abs() < 4.0), "{db:?}");
        assert!(meter.take_learned().is_none());
        // Bild in die Regler (wie die Oberfläche es zurückschreibt): andere Werte → neues Rack nötig
        let mut stored = on.clone();
        stored.params.insert("prof".into(), 1.0);
        for (k, v) in db.iter().enumerate() {
            stored.params.insert(format!("n{k}"), *v as f64);
        }
        assert!(!stored.same_extra(&on));
        let mut next = Rack::new(std::slice::from_ref(&stored), sr, &mut meters);
        next.inherit(&mut rack);
        let mut x: Vec<f32> = (0..128).map(|_| hiss()).collect();
        next.process(&mut x, &mut [0.0; 128], false, 128);
    }

    #[test]
    fn module_sounds_like_its_dsp_and_bypass_is_clean() {
        let sr = 48_000.0;
        let opto = unit("a", "opto", true, &[("peak", 70.0), ("gain", 3.0)]);
        let mut meters = HashMap::new();
        let mut rack = Rack::new(std::slice::from_ref(&opto), sr, &mut meters);
        let mut dsp = FxDsp::new(FxKind::Opto, sr);
        dsp.set(&opto.params().unwrap());
        dsp.reset();
        for b in 0..20 {
            let mut x = signal(b);
            let mut y = x.clone();
            rack.process(&mut x, &mut [0.0; 128], false, 128);
            dsp.process(&mut y, None, 128);
            assert_eq!(x, y, "Block {b}");
        }
        assert!(meters[&unit_key("a")].take() > 1.0);
        // IN aus: überblenden, danach unverändert durch
        rack.set_unit(unit_key("a"), false, None);
        for b in 20..80 {
            let mut x = signal(b);
            rack.process(&mut x, &mut [0.0; 128], false, 128);
        }
        let mut x = signal(80);
        let want = x.clone();
        rack.process(&mut x, &mut [0.0; 128], false, 128);
        assert_eq!(x, want);
        assert!(!rack.slots[0].active);
    }

    #[test]
    fn reorder_fades_and_keeps_state() {
        let sr = 48_000.0;
        let a = unit("a", "gate", true, &[("thresh", -20.0)]);
        let b = unit("b", "fet", true, &[]);
        let mut meters = HashMap::new();
        let mut rack = Rack::new(&[a.clone(), b.clone()], sr, &mut meters);
        for blk in 0..10 {
            let mut x = signal(blk);
            rack.process(&mut x, &mut [0.0; 128], false, 128);
        }
        let next = Box::new(Rack::new(&[b, a], sr, &mut meters));
        rack.replace(next);
        assert!(rack.pending.is_some());
        let mut min = f32::MAX;
        for blk in 10..40 {
            let mut x = signal(blk);
            rack.process(&mut x, &mut [0.0; 128], false, 128);
            min = min.min(x.iter().fold(0f32, |m, v| m.max(v.abs())));
        }
        // Kurz ganz zu, dann umgesteckt und wieder offen
        assert!(min < 1e-3, "nicht ausgeblendet: {min}");
        assert!(rack.pending.is_none());
        assert_eq!(rack.order().collect::<Vec<_>>(), vec![unit_key("b"), unit_key("a")]);
        assert_eq!(rack.gain, 1.0);
        assert!(rack.take_retired().is_some());
        // Gate hatte schon geöffnet: Zustand mitgenommen
        let GateState { open } = gate_state(&rack, "a");
        assert!(open);
    }

    struct GateState {
        open: bool,
    }

    fn gate_state(rack: &Rack, id: &str) -> GateState {
        let s = rack.slots.iter().find(|s| s.key == unit_key(id)).unwrap();
        match s.dsp.as_deref() {
            Some(FxDsp::Gate(g)) => GateState { open: g.is_open() },
            _ => panic!("kein Gate"),
        }
    }

    /// Mono-Spur: vor dem CHORUS mono, dahinter stereo; ohne Chorus bleibt sie mono
    #[test]
    fn chorus_widens_mono_track() {
        let sr = 48_000.0;
        let mut meters = HashMap::new();
        let mut rack = Rack::new(&[unit("t", "tube", true, &[]), unit("c", "chorus", true, &[("mix", 100.0)])], sr, &mut meters);
        let mut wide_diff = 0f32;
        for b in 0..40 {
            let mut l = signal(b);
            let mut r = vec![0.0; 128];
            assert!(rack.process(&mut l, &mut r, false, 128));
            wide_diff = wide_diff.max(l.iter().zip(&r).map(|(a, b)| (a - b).abs()).fold(0.0, f32::max));
        }
        assert!(wide_diff > 0.01, "links und rechts gleich: {wide_diff}");
        let mut plain = Rack::new(&[unit("t", "tube", true, &[])], sr, &mut meters);
        assert!(!plain.process(&mut signal(0), &mut [0.0; 128], false, 128));
        // Hall: eine Spur mit einem einzelnen Impuls klingt danach auf beiden Seiten nach
        let mut verb = Rack::new(&[unit("v", "reverb", true, &[("decay", 0.5), ("predelay", 0.0)])], sr, &mut meters);
        let mut energy = [0.0f64; 2];
        for b in 0..60 {
            let mut l = vec![0.0f32; 128];
            if b == 0 {
                l[0] = 1.0;
            }
            let mut r = vec![0.0; 128];
            assert!(verb.process(&mut l, &mut r, false, 128));
            for i in 0..128 {
                energy[0] += (l[i] as f64).powi(2);
                energy[1] += (r[i] as f64).powi(2);
            }
        }
        assert!(energy[0] > 1e-6 && energy[1] > 1e-6, "{energy:?}");
    }

    #[test]
    fn unknown_modules_pass_through() {
        let mut rack = Rack::new(&[unit("t", "future", true, &[])], 48_000.0, &mut HashMap::new());
        let mut x = signal(0);
        let want = x.clone();
        rack.process(&mut x, &mut [0.0; 128], false, 128);
        assert_eq!(x, want);
    }
}
