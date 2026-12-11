//! MIDI-Eingang der Desktop-App (WebKitGTK hat kein Web MIDI, WebView2 fragt je nach Version nach).
//! Alle Eingänge werden geöffnet; jede Nachricht geht als Bytes über einen Tauri-Kanal an die
//! Oberfläche, die sie wie Web MIDI auswertet (src/midi/input.ts).

use std::sync::Mutex;

use midir::{Ignore, MidiInput, MidiInputConnection};
use tauri::ipc::Channel;

static CONNECTIONS: Mutex<Vec<MidiInputConnection<()>>> = Mutex::new(Vec::new());

fn client() -> Result<MidiInput, String> {
    let mut m = MidiInput::new("FastDAW").map_err(|e| e.to_string())?;
    m.ignore(Ignore::All);
    Ok(m)
}

/// Namen aller MIDI-Eingänge
#[tauri::command]
pub fn midi_ports() -> Result<Vec<String>, String> {
    let m = client()?;
    Ok(m.ports().iter().filter_map(|p| m.port_name(p).ok()).collect())
}

/// Alle Eingänge (neu) öffnen und an `channel` hängen. Liefert die Namen der geöffneten Eingänge.
#[tauri::command]
pub fn midi_open(channel: Channel<Vec<u8>>) -> Result<Vec<String>, String> {
    let mut conns = CONNECTIONS.lock().map_err(|e| e.to_string())?;
    // Alte Verbindungen schließen, bevor dieselben Ports neu geöffnet werden
    for c in conns.drain(..) {
        c.close();
    }
    let probe = client()?;
    let mut names = Vec::new();
    for port in probe.ports() {
        let Ok(name) = probe.port_name(&port) else { continue };
        // Je Port ein eigener Client: midir verbraucht ihn beim Verbinden
        let input = client()?;
        let ch = channel.clone();
        match input.connect(
            &port,
            "fastdaw-in",
            move |_stamp, msg, _| {
                // Nur Noten und Controller (Clock, Active Sensing usw. ignoriert midir schon)
                if msg.len() >= 3 && matches!(msg[0] & 0xf0, 0x80 | 0x90 | 0xb0) {
                    let _ = ch.send(msg[..3].to_vec());
                }
            },
            (),
        ) {
            Ok(c) => {
                conns.push(c);
                names.push(name);
            }
            Err(e) => eprintln!("MIDI-Eingang {name}: {e}"),
        }
    }
    Ok(names)
}
