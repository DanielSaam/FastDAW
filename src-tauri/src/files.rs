// Dateibrowser der Desktop-App: Orte anbieten, Ordner auflisten, Audiodateien lesen.
// Die Oberfläche (src/browser/) zeigt dasselbe wie im Browser, nur mit echtem Dateisystem.

use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::ipc::Response;

/// Endungen, die die Oberfläche dekodieren kann (Web Audio decodeAudioData)
pub const AUDIO_EXT: &[&str] = &["wav", "wave", "aif", "aiff", "mp3", "ogg", "oga", "opus", "flac", "m4a", "aac", "webm"];

/// Größte Datei, die files_read liefert (Samples und Loops, keine ganzen Alben)
const MAX_READ: u64 = 1024 * 1024 * 1024;

#[derive(Serialize, Debug, PartialEq)]
pub struct Place {
    pub name: String,
    pub path: String,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Entry {
    pub name: String,
    pub dir: bool,
    pub size: u64,
}

pub fn is_audio(name: &str) -> bool {
    Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXT.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn home() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

/// Startpunkte: Benutzerordner, Musik, Desktop, Downloads und (Windows) alle Laufwerke
#[tauri::command]
pub fn files_places() -> Vec<Place> {
    let mut out = Vec::new();
    let mut push = |name: &str, p: PathBuf| {
        if p.is_dir() {
            out.push(Place {
                name: name.into(),
                path: p.to_string_lossy().into_owned(),
            });
        }
    };
    if let Some(h) = home() {
        push("Benutzer", h.clone());
        for (name, sub) in [
            ("Musik", "Music"),
            ("Musik", "Musik"),
            ("Downloads", "Downloads"),
            ("Desktop", "Desktop"),
            ("Dokumente", "Documents"),
        ] {
            push(name, h.join(sub));
        }
    }
    #[cfg(windows)]
    for c in b'A'..=b'Z' {
        let d = format!("{}:\\", c as char);
        push(&format!("Laufwerk {}:", c as char), PathBuf::from(&d));
    }
    #[cfg(not(windows))]
    {
        push("Volumes", PathBuf::from("/Volumes"));
        push("Medien", PathBuf::from("/media"));
        push("Wechselmedien", PathBuf::from("/run/media"));
        push("System", PathBuf::from("/"));
    }
    out
}

/// Inhalt eines Ordners: Unterordner und Audiodateien, versteckte Dateien weggelassen
pub fn list(dir: &Path) -> Result<Vec<Entry>, String> {
    let rd = std::fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let mut out = Vec::new();
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        // Symlinks folgen (metadata statt symlink_metadata), kaputte überspringen
        let Ok(meta) = std::fs::metadata(ent.path()) else { continue };
        if meta.is_dir() {
            out.push(Entry { name, dir: true, size: 0 });
        } else if meta.is_file() && is_audio(&name) {
            out.push(Entry {
                name,
                dir: false,
                size: meta.len(),
            });
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn files_list(path: String) -> Result<Vec<Entry>, String> {
    tauri::async_runtime::spawn_blocking(move || list(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())?
}

/// Datei als rohe Bytes (ArrayBuffer in JS). Nur Audiodateien, damit die Oberfläche nichts anderes lesen kann.
pub fn read(path: &Path) -> Result<Vec<u8>, String> {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if !is_audio(name) {
        return Err(format!("{name}: keine Audiodatei"));
    }
    let len = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if len > MAX_READ {
        return Err(format!("{name}: zu groß ({} MB)", len / 1_000_000));
    }
    std::fs::read(path).map_err(|e| format!("{name}: {e}"))
}

#[tauri::command]
pub async fn files_read(path: String) -> Result<Response, String> {
    let data = tauri::async_runtime::spawn_blocking(move || read(Path::new(&path)))
        .await
        .map_err(|e| e.to_string())??;
    Ok(Response::new(data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_only_folders_and_audio() {
        let dir = std::env::temp_dir().join(format!("fastdaw-files-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Drums")).unwrap();
        std::fs::create_dir_all(dir.join(".cache")).unwrap();
        std::fs::write(dir.join("Kick.WAV"), [0u8; 10]).unwrap();
        std::fs::write(dir.join("notes.txt"), b"x").unwrap();
        std::fs::write(dir.join(".hidden.wav"), b"x").unwrap();
        let mut e = list(&dir).unwrap();
        e.sort_by(|a, b| a.name.cmp(&b.name));
        assert_eq!(
            e,
            vec![
                Entry {
                    name: "Drums".into(),
                    dir: true,
                    size: 0
                },
                Entry {
                    name: "Kick.WAV".into(),
                    dir: false,
                    size: 10
                }
            ]
        );
        assert_eq!(read(&dir.join("Kick.WAV")).unwrap().len(), 10);
        assert!(read(&dir.join("notes.txt")).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
