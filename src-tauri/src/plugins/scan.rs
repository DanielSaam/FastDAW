//! Plugin-Suche: VST3- und CLAP-Dateien in den Standard-Ordnern finden und auslesen.
//!
//! Jede Datei wird in einem eigenen Prozess geöffnet (dieselbe App mit --scan-plugin), damit ein
//! Plugin, das beim Laden abstürzt oder hängt, nicht die App mitnimmt. Ergebnisse landen in
//! plugins.json im Einstellungs-Ordner; beim nächsten Mal werden nur neue oder geänderte Dateien
//! geöffnet.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::Format;

/// Ein gefundener Effekt
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScanEntry {
    pub format: Format,
    pub path: String,
    pub id: String,
    pub name: String,
    pub vendor: String,
    #[serde(default)]
    pub version: String,
    /// Art laut Plugin (z. B. "Dynamics", "EQ", "reverb"; bei Instrumenten "Synth", "Sampler" …)
    #[serde(default)]
    pub category: String,
    /// Instrument (spielt Noten) statt Effekt
    #[serde(default)]
    pub instrument: bool,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ScanFailure {
    pub path: String,
    pub error: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub plugins: Vec<ScanEntry>,
    pub failed: Vec<ScanFailure>,
    /// Durchsuchte Ordner (zur Anzeige)
    pub dirs: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
struct CachedFile {
    format: Format,
    path: String,
    stamp: u64,
    plugins: Vec<ScanEntry>,
    error: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Default)]
struct Cache {
    /// Ältere Stände (ohne Instrumente) werden neu durchsucht
    #[serde(default)]
    version: u32,
    files: Vec<CachedFile>,
}

const CACHE_VERSION: u32 = 2;

/// Standard-Ordner laut VST3- und CLAP-Spezifikation, dazu CLAP_PATH
pub fn default_dirs(format: Format) -> Vec<PathBuf> {
    let mut dirs = vec![];
    let env = |k: &str| std::env::var_os(k).map(PathBuf::from);
    match format {
        Format::Vst3 => {
            if cfg!(target_os = "windows") {
                if let Some(c) = env("CommonProgramFiles") {
                    dirs.push(c.join("VST3"));
                }
                if let Some(l) = env("LOCALAPPDATA") {
                    dirs.push(l.join("Programs").join("Common").join("VST3"));
                }
            } else {
                if let Some(h) = env("HOME") {
                    dirs.push(h.join(".vst3"));
                }
                dirs.push("/usr/lib/vst3".into());
                dirs.push("/usr/local/lib/vst3".into());
            }
        }
        Format::Clap => {
            if let Some(p) = std::env::var_os("CLAP_PATH") {
                dirs.extend(std::env::split_paths(&p));
            }
            if cfg!(target_os = "windows") {
                if let Some(c) = env("CommonProgramFiles") {
                    dirs.push(c.join("CLAP"));
                }
                if let Some(l) = env("LOCALAPPDATA") {
                    dirs.push(l.join("Programs").join("Common").join("CLAP"));
                }
            } else {
                if let Some(h) = env("HOME") {
                    dirs.push(h.join(".clap"));
                }
                dirs.push("/usr/lib/clap".into());
                dirs.push("/usr/local/lib/clap".into());
            }
        }
    }
    dirs
}

/// Plugin-Dateien unter dir (VST3-Bundles werden nicht weiter durchsucht)
pub fn find_files(dir: &Path, format: Format, out: &mut Vec<PathBuf>) {
    fn walk(dir: &Path, ext: &str, depth: usize, out: &mut Vec<PathBuf>) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = rd.filter_map(|e| e.ok()).map(|e| e.path()).collect();
        entries.sort();
        for p in entries {
            let is_plugin = p.extension().is_some_and(|e| e.eq_ignore_ascii_case(ext));
            if is_plugin {
                out.push(p);
            } else if p.is_dir() && depth < 6 {
                walk(&p, ext, depth + 1, out);
            }
        }
    }
    let ext = match format {
        Format::Vst3 => "vst3",
        Format::Clap => "clap",
    };
    walk(dir, ext, 0, out);
}

/// Änderungsstempel einer Plugin-Datei (bei Bundles die Bibliothek darin)
fn stamp(path: &Path, format: Format) -> u64 {
    let p = match format {
        Format::Vst3 => super::vst3::binary_path(path),
        Format::Clap => path.to_path_buf(),
    };
    std::fs::metadata(&p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs() ^ (std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0) << 32))
}

/// Datei im eigenen Prozess auslesen (nur im Scan-Prozess und in Tests)
pub fn scan_in_process(format: Format, path: &Path) -> Result<Vec<ScanEntry>, String> {
    match format {
        Format::Vst3 => super::vst3::scan(path),
        Format::Clap => super::clap::scan(path),
    }
}

/// Wie lange ein Plugin zum Laden brauchen darf
const SCAN_TIMEOUT: Duration = Duration::from_secs(60);

/// Datei in einem eigenen Prozess auslesen
fn scan_child(exe: &Path, format: Format, path: &Path) -> Result<Vec<ScanEntry>, String> {
    let mut cmd = Command::new(exe);
    cmd.arg("--scan-plugin")
        .arg(match format {
            Format::Vst3 => "vst3",
            Format::Clap => "clap",
        })
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Kein Konsolenfenster aufblitzen lassen
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd.spawn().map_err(|e| format!("Suchprozess startet nicht: {e}"))?;
    let mut stdout = child.stdout.take().ok_or("keine Ausgabe")?;
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stdout.read_to_string(&mut s);
        s
    });
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if start.elapsed() > SCAN_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Plugin hängt beim Laden".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(e) => return Err(e.to_string()),
        }
    };
    let out = reader.join().unwrap_or_default();
    // Letzte Zeile ist das Ergebnis (Plugins schreiben manchmal selbst etwas aus)
    let line = out.lines().rev().find(|l| l.starts_with("{\"ok\"") || l.starts_with("{\"error\""));
    #[derive(Deserialize)]
    struct Reply {
        ok: Option<Vec<ScanEntry>>,
        error: Option<String>,
    }
    match line.and_then(|l| serde_json::from_str::<Reply>(l).ok()) {
        Some(Reply { ok: Some(v), .. }) => Ok(v),
        Some(Reply { error: Some(e), .. }) => Err(e),
        _ if !status.success() => Err("Plugin ist beim Laden abgestürzt".into()),
        _ => Err("Plugin hat nichts gemeldet".into()),
    }
}

/// Einstieg des Scan-Prozesses: `--scan-plugin <vst3|clap> <Pfad>`. Schreibt eine Zeile JSON.
pub fn child_main(args: &[String]) -> i32 {
    let format = match args.first().map(String::as_str) {
        Some("vst3") => Format::Vst3,
        Some("clap") => Format::Clap,
        _ => return 2,
    };
    let Some(path) = args.get(1) else { return 2 };
    let reply = match scan_in_process(format, Path::new(path)) {
        Ok(v) => serde_json::json!({ "ok": v }),
        Err(e) => serde_json::json!({ "error": e }),
    };
    println!("\n{reply}");
    // Nicht aufräumen: manche Plugins stürzen beim Entladen ab
    std::process::exit(0);
}

/// Alle Ordner durchsuchen. force = auch unveränderte Dateien neu öffnen.
/// exe = None: im eigenen Prozess (Tests).
pub fn scan_all(cache_file: Option<&Path>, force: bool, exe: Option<&Path>) -> ScanResult {
    let cache: Cache = (!force)
        .then(|| {
            cache_file
                .and_then(|p| std::fs::read_to_string(p).ok())
                .and_then(|s| serde_json::from_str::<Cache>(&s).ok())
        })
        .flatten()
        .filter(|c| c.version == CACHE_VERSION)
        .unwrap_or_default();
    let known: HashMap<(Format, String), CachedFile> = cache.files.into_iter().map(|f| ((f.format, f.path.clone()), f)).collect();
    let mut todo = vec![];
    let mut dirs = vec![];
    for format in [Format::Vst3, Format::Clap] {
        for d in default_dirs(format) {
            if d.is_dir() {
                dirs.push(d.to_string_lossy().into_owned());
            }
            let mut files = vec![];
            find_files(&d, format, &mut files);
            for f in files {
                todo.push((format, f));
            }
        }
    }
    todo.dedup();
    let results = Arc::new(Mutex::new(vec![]));
    let queue = Arc::new(Mutex::new(todo.into_iter().collect::<std::collections::VecDeque<_>>()));
    let known = Arc::new(known);
    // Mehrere Suchprozesse gleichzeitig (große Sammlungen wie UAD haben Hunderte Dateien)
    let workers = if exe.is_some() { 4 } else { 1 };
    std::thread::scope(|s| {
        for _ in 0..workers {
            let (queue, results, known) = (queue.clone(), results.clone(), known.clone());
            s.spawn(move || {
                while let Some((format, path)) = queue.lock().ok().and_then(|mut q| q.pop_front()) {
                    let key = path.to_string_lossy().into_owned();
                    let st = stamp(&path, format);
                    let cached = known.get(&(format, key.clone())).filter(|c| c.stamp == st).cloned();
                    let file = cached.unwrap_or_else(|| {
                        let r = match exe {
                            Some(exe) => scan_child(exe, format, &path),
                            None => scan_in_process(format, &path),
                        };
                        match r {
                            Ok(plugins) => CachedFile {
                                format,
                                path: key,
                                stamp: st,
                                plugins,
                                error: None,
                            },
                            Err(e) => CachedFile {
                                format,
                                path: key,
                                stamp: st,
                                plugins: vec![],
                                error: Some(e),
                            },
                        }
                    });
                    if let Ok(mut r) = results.lock() {
                        r.push(file);
                    }
                }
            });
        }
    });
    let mut files = std::mem::take(&mut *results.lock().unwrap());
    files.sort_by(|a, b| a.path.cmp(&b.path));
    if let Some(p) = cache_file {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(s) = serde_json::to_string_pretty(&Cache {
            version: CACHE_VERSION,
            files: files.clone(),
        }) {
            let _ = std::fs::write(p, s);
        }
    }
    let mut out = ScanResult { dirs, ..Default::default() };
    for f in files {
        if let Some(e) = f.error {
            out.failed.push(ScanFailure { path: f.path, error: e });
        }
        out.plugins.extend(f.plugins);
    }
    sort_plugins(&mut out.plugins);
    out
}

/// Zuletzt gefundene Plugins ohne neue Suche (aus plugins.json)
pub fn cached(cache_file: &Path) -> Option<ScanResult> {
    let cache: Cache = serde_json::from_str(&std::fs::read_to_string(cache_file).ok()?).ok()?;
    if cache.version != CACHE_VERSION {
        return None;
    }
    let mut out = ScanResult::default();
    for f in cache.files {
        if let Some(e) = f.error {
            out.failed.push(ScanFailure { path: f.path, error: e });
        }
        out.plugins.extend(f.plugins);
    }
    sort_plugins(&mut out.plugins);
    Some(out)
}

/// Nach Hersteller, dann Name (ohne Groß/Klein)
fn sort_plugins(v: &mut [ScanEntry]) {
    v.sort_by_key(|p| (p.vendor.to_lowercase(), p.name.to_lowercase()));
}
