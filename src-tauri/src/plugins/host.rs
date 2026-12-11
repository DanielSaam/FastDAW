//! Instanzen der Plugins in der Engine (Steuer-Thread): je Rack-Modul eine, Schlüssel
//! "Spur-ID/Modul-ID". Die Engine hängt sie an die Modul-Beschreibungen (FxUnitSpec.plug), bevor
//! sie Racks baut oder Laufzeiten plant.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::Ordering;
use std::sync::Arc;

use base64::Engine as _;

use super::Plugin;
use crate::audio::rack::FxUnitSpec;

/// So viele Zustände entfernter Plugins merken (Rückgängig holt sie mit ihrem letzten Stand zurück)
const GRAVEYARD: usize = 32;

#[derive(Default)]
pub struct PluginHost {
    live: HashMap<String, Arc<Plugin>>,
    /// Module, deren Plugin nicht lädt (Datei fehlt auf diesem Rechner, Absturz beim Start ...)
    errors: HashMap<String, String>,
    graveyard: VecDeque<(String, Vec<u8>)>,
    /// Eigene Instanzen für Export/Bounce (Offline-Modus), unabhängig von der Wiedergabe
    offline: bool,
}

pub fn key(owner: &str, unit: &str) -> String {
    format!("{owner}/{unit}")
}

pub fn b64(data: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(data)
}

impl PluginHost {
    /// Für Export/Bounce: lädt jedes Plugin neu, mit dem Zustand aus dem Projekt
    pub fn offline() -> Self {
        Self {
            offline: true,
            ..Self::default()
        }
    }

    /// Instanzen an die Module eines Racks hängen (fehlende laden)
    pub fn attach(&mut self, owner: &str, units: &mut [FxUnitSpec], sr: f64) {
        for u in units.iter_mut() {
            let Some(r) = u.plugin.clone() else { continue };
            let k = key(owner, &u.id);
            if let Some(p) = self.live.get(&k).filter(|p| p.reference.same_plugin(&r)) {
                u.plug = Some(p.clone());
                continue;
            }
            if self.errors.contains_key(&k) {
                continue;
            }
            // Zustand: zuletzt entfernte Instanz (neuer als das Projekt) oder aus dem Projekt
            let state = match self.graveyard.iter().position(|(g, _)| *g == k) {
                Some(i) => self.graveyard.remove(i).map(|(_, s)| s),
                None => r.state.as_deref().and_then(|s| base64::engine::general_purpose::STANDARD.decode(s).ok()),
            };
            match Plugin::create(k.clone(), r.clone(), state, sr, self.offline) {
                Ok(p) => {
                    u.plug = Some(p.clone());
                    self.live.insert(k, p);
                }
                Err(e) => {
                    eprintln!("Plugin {} ({}): {e}", r.name, r.path);
                    self.errors.insert(k, e);
                }
            }
        }
    }

    /// Instanzen freigeben, die kein Rack mehr braucht (Zustand vorher merken)
    pub fn prune(&mut self, keep: &HashSet<String>) {
        let gone: Vec<String> = self.live.keys().filter(|k| !keep.contains(*k)).cloned().collect();
        for k in gone {
            if let Some(p) = self.live.remove(&k) {
                super::editor_close(&p);
                if let Some(s) = p.save() {
                    self.graveyard.push_back((k, s));
                    while self.graveyard.len() > GRAVEYARD {
                        self.graveyard.pop_front();
                    }
                }
            }
        }
        self.errors.retain(|k, _| keep.contains(k));
    }

    pub fn get(&self, key: &str) -> Option<Arc<Plugin>> {
        self.live.get(key).cloned()
    }

    /// Neue Samplerate: alle neu aktivieren (ohne laufenden Stream)
    pub fn set_rate(&mut self, sr: f64) {
        for p in self.live.values() {
            p.set_rate(sr);
        }
    }

    /// Hat ein Plugin seine Laufzeit geändert? (dann muss der Ausgleich neu geplant werden)
    pub fn latency_changed(&mut self) -> bool {
        let mut any = false;
        for p in self.live.values() {
            if p.flags.latency_changed.swap(false, Ordering::AcqRel) && p.refresh_latency() {
                any = true;
            }
        }
        any
    }

    /// Wurde seit dem letzten Abholen etwas verstellt?
    pub fn any_dirty(&self) -> bool {
        self.live.values().any(|p| p.flags.dirty.load(Ordering::Acquire))
    }

    /// Zustände der verstellten Plugins (Base64), Schlüssel wie key()
    pub fn take_states(&mut self, all: bool) -> HashMap<String, String> {
        let mut out = HashMap::new();
        for (k, p) in &self.live {
            if p.flags.dirty.swap(false, Ordering::AcqRel) || all {
                if let Some(s) = p.save() {
                    out.insert(k.clone(), b64(&s));
                }
            }
        }
        out
    }

    pub fn errors(&self) -> HashMap<String, String> {
        self.errors.clone()
    }

    /// Nach einer neuen Suche: fehlgeschlagene Module noch einmal versuchen
    pub fn retry(&mut self) {
        self.errors.clear();
    }
}
