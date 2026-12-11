//! Haupt-Thread der App (der mit der Fensterschleife). VST3 und CLAP verlangen, dass fast alles
//! außer dem Rechnen dort passiert: Laden, Aktivieren, Zustand, Editor-Fenster.
//!
//! Die Engine läuft in einem eigenen Thread; run() schickt eine Aufgabe an den Haupt-Thread und
//! wartet auf das Ergebnis. Ohne Fensterschleife (Unit-Tests, Scan-Prozess) läuft alles direkt.

use std::cell::Cell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, OnceLock};
use std::thread::ThreadId;
use std::time::Duration;

type Task = Box<dyn FnOnce() + Send>;
type Dispatch = Box<dyn Fn(Task) -> bool + Send + Sync>;

static DISPATCH: OnceLock<Dispatch> = OnceLock::new();
static MAIN: OnceLock<ThreadId> = OnceLock::new();
static TICK_PENDING: AtomicBool = AtomicBool::new(false);

thread_local! {
    static AUDIO: Cell<bool> = const { Cell::new(false) };
}

/// Beim Start der App aus dem Haupt-Thread: wie Aufgaben dorthin kommen. tick läuft dann etwa
/// alle 15 ms im Haupt-Thread (Rückrufe der Plugins, Timer, Fenster unter Linux).
pub fn install(dispatch: impl Fn(Task) -> bool + Send + Sync + 'static, tick: fn()) {
    let _ = MAIN.set(std::thread::current().id());
    if DISPATCH.set(Box::new(dispatch)).is_err() {
        return;
    }
    std::thread::Builder::new()
        .name("fastdaw-plugin-tick".into())
        .spawn(move || loop {
            std::thread::sleep(Duration::from_millis(15));
            if super::live_count() == 0 || TICK_PENDING.swap(true, Ordering::AcqRel) {
                continue;
            }
            post(move || {
                tick();
                TICK_PENDING.store(false, Ordering::Release);
            });
        })
        .expect("Plugin-Takt");
}

/// Läuft der Aufrufer im Haupt-Thread? Ohne Fensterschleife gilt jeder Thread außer dem
/// Audio-Thread als Haupt-Thread.
pub fn is_main() -> bool {
    match MAIN.get() {
        Some(id) => *id == std::thread::current().id(),
        None => !is_audio(),
    }
}

pub fn is_audio() -> bool {
    AUDIO.with(|a| a.get())
}

/// Markiert den laufenden Thread als Audio-Thread (für die Thread-Prüfung der Plugins)
pub fn mark_audio(on: bool) {
    AUDIO.with(|a| a.set(on));
}

/// f im Haupt-Thread ausführen und auf das Ergebnis warten
pub fn run<R: Send + 'static>(f: impl FnOnce() -> R + Send + 'static) -> R {
    if is_main() {
        return f();
    }
    let Some(d) = DISPATCH.get() else {
        return f();
    };
    let (tx, rx) = mpsc::sync_channel(1);
    let ok = d(Box::new(move || {
        let _ = tx.send(f());
    }));
    if !ok {
        panic!("Haupt-Thread nicht erreichbar");
    }
    rx.recv().expect("Haupt-Thread hat die Aufgabe fallen lassen")
}

/// f im Haupt-Thread ausführen, ohne zu warten (im Haupt-Thread selbst: sofort)
pub fn post(f: impl FnOnce() + Send + 'static) {
    if is_main() {
        f();
        return;
    }
    match DISPATCH.get() {
        Some(d) => {
            d(Box::new(f));
        }
        None => f(),
    }
}
