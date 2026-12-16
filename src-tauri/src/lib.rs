//! FastDAW Desktop: Tauri-Hülle um die Web-Oberfläche plus native Audio-Engine.
//! Die Oberfläche spricht die Engine über die Befehle unten an (src/audio/native/ im Web-Code).

mod audio;
mod files;
mod midi;
mod plugins;

use std::path::PathBuf;

use audio::engine::{AudioConfig, AudioStatus, EngineHandle, HostInfo, MasterSpec, MixSpec, ParamSpec, Poll, StripUpdate};
use audio::rack::FxUnitSpec;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{Manager, State};

struct App {
    engine: EngineHandle,
    config_file: Option<PathBuf>,
    /// Ergebnis der letzten Plugin-Suche (plugins.json)
    plugin_cache: Option<PathBuf>,
}

fn load_config(path: &Option<PathBuf>) -> AudioConfig {
    path.as_ref()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

#[tauri::command(async)]
fn audio_hosts(app: State<'_, App>) -> Result<Vec<HostInfo>, String> {
    app.engine.call(|e| e.list_hosts())
}

#[tauri::command(async)]
fn audio_status(app: State<'_, App>) -> Result<AudioStatus, String> {
    app.engine.call(|e| e.status())
}

#[tauri::command(async)]
fn audio_configure(app: State<'_, App>, config: AudioConfig) -> Result<AudioStatus, String> {
    if let Some(p) = &app.config_file {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        std::fs::write(p, serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    }
    app.engine.call(move |e| e.configure(config))
}

/// Aufnahme hochladen: Rohdaten f32 little endian, Kanäle hintereinander; Kopfzeilen x-id, x-channels
#[tauri::command(async)]
fn engine_upload(app: State<'_, App>, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Rohdaten erwartet".into());
    };
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).map(str::to_string);
    let id = header("x-id").ok_or("x-id fehlt")?;
    let channels: usize = header("x-channels").and_then(|c| c.parse().ok()).unwrap_or(1);
    let data = data.clone();
    app.engine.call(move |e| e.upload(id, channels, &data))?
}

#[tauri::command(async)]
fn engine_preview_load(app: State<'_, App>, request: Request<'_>) -> Result<(), String> {
    let InvokeBody::Raw(data) = request.body() else {
        return Err("Rohdaten erwartet".into());
    };
    let channels: usize = request
        .headers()
        .get("x-channels")
        .and_then(|v| v.to_str().ok())
        .and_then(|c| c.parse().ok())
        .unwrap_or(1);
    let data = data.clone();
    app.engine.call(move |e| e.preview_load(channels, &data))?
}

#[tauri::command(async)]
fn engine_preview_play(app: State<'_, App>, gain: f32, loop_len: f64, sync: bool, from: f64, bpm: f64) -> Result<(), String> {
    app.engine.call(move |e| e.preview_play(gain, loop_len, sync, from, bpm))?
}

#[tauri::command(async)]
fn engine_preview_stop(app: State<'_, App>) -> Result<(), String> {
    app.engine.call(|e| e.preview_stop())
}

#[tauri::command(async)]
fn engine_preview_gain(app: State<'_, App>, gain: f32) -> Result<(), String> {
    app.engine.call(move |e| e.preview_gain(gain))
}

#[tauri::command(async)]
fn engine_buffers(app: State<'_, App>) -> Result<Vec<String>, String> {
    app.engine.call(|e| e.buffer_ids())
}

#[tauri::command(async)]
fn engine_drop_buffers(app: State<'_, App>, keep: Vec<String>) -> Result<(), String> {
    app.engine.call(move |e| e.drop_buffers(keep))
}

#[tauri::command(async)]
fn engine_mix(app: State<'_, App>, spec: MixSpec) -> Result<(), String> {
    app.engine.call(move |e| e.set_mix(spec))
}

#[tauri::command(async)]
fn engine_strips(app: State<'_, App>, strips: Vec<StripUpdate>) -> Result<(), String> {
    app.engine.call(move |e| e.set_strips(strips))
}

#[tauri::command(async)]
fn engine_fx(app: State<'_, App>, id: String, units: Vec<FxUnitSpec>) -> Result<(), String> {
    app.engine.call(move |e| e.set_fx(id, units))
}

#[tauri::command(async)]
fn engine_master(app: State<'_, App>, master: MasterSpec) -> Result<(), String> {
    app.engine.call(move |e| e.set_master(master))
}

#[tauri::command(async)]
fn engine_params(app: State<'_, App>, params: Vec<ParamSpec>, master_gain: f32) -> Result<(), String> {
    app.engine.call(move |e| e.set_params(params, master_gain))
}

#[tauri::command(async)]
fn engine_play(app: State<'_, App>, from: f64, loop_start: Option<f64>, loop_end: Option<f64>) -> Result<(), String> {
    app.engine.call(move |e| e.play(from, loop_start.zip(loop_end)))
}

#[tauri::command(async)]
fn engine_stop(app: State<'_, App>) -> Result<(), String> {
    app.engine.call(|e| e.stop())
}

#[tauri::command(async)]
fn engine_metronome(app: State<'_, App>, on: bool, bpm: f64, beats: u32, count_in_until: Option<f64>) -> Result<(), String> {
    app.engine.call(move |e| e.metronome(on, bpm, beats, count_in_until))
}

#[tauri::command(async)]
fn engine_scope(app: State<'_, App>, on: bool) -> Result<(), String> {
    app.engine.call(move |e| e.set_scope(on))
}

#[tauri::command(async)]
fn engine_poll(app: State<'_, App>) -> Result<Poll, String> {
    app.engine.call(|e| e.poll())
}

#[tauri::command(async)]
fn engine_open_mic(app: State<'_, App>, channels: u16) -> Result<u16, String> {
    app.engine.call(move |e| e.open_mic(channels))?
}

#[tauri::command(async)]
fn engine_close_mic(app: State<'_, App>) -> Result<(), String> {
    app.engine.call(|e| e.close_mic())
}

#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
fn engine_rec_start(
    app: State<'_, App>,
    from: f64,
    loop_start: Option<f64>,
    loop_end: Option<f64>,
    punch_start: Option<f64>,
    punch_end: Option<f64>,
) -> Result<(), String> {
    // Ohne Ende (normale Aufnahme): Auto Input bis zum Stopp
    let punch = punch_start.map(|a| (a, punch_end.unwrap_or(f64::INFINITY)));
    app.engine.call(move |e| e.start_recording(from, loop_start.zip(loop_end), punch))?
}

#[tauri::command(async)]
fn engine_rec_position(app: State<'_, App>) -> Result<Option<f64>, String> {
    app.engine.call(|e| e.recording_start())
}

#[tauri::command(async)]
fn engine_rec_stop(app: State<'_, App>) -> Result<Response, String> {
    Ok(Response::new(app.engine.call(|e| e.stop_recording())?))
}

/// Gefundene Plugins. rescan = false: aus dem Zwischenspeicher, falls vorhanden (sonst suchen);
/// rescan = true: alle Ordner neu durchsuchen (geänderte Dateien werden neu geöffnet, force = alle)
#[tauri::command(async)]
async fn plugins_list(app: State<'_, App>, rescan: bool, force: bool) -> Result<plugins::scan::ScanResult, String> {
    let cache = app.plugin_cache.clone();
    if !rescan {
        if let Some(r) = cache.as_deref().and_then(plugins::scan::cached) {
            return Ok(r);
        }
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let result = tauri::async_runtime::spawn_blocking(move || plugins::scan::scan_all(cache.as_deref(), force, Some(&exe)))
        .await
        .map_err(|e| e.to_string())?;
    // Module, deren Plugin vorher fehlte, jetzt noch einmal laden
    app.engine.call(|e| e.plugins_retry())?;
    Ok(result)
}

/// Zustände der Plugins (Base64), Schlüssel "Spur-ID/Modul-ID"; all = false: nur verstellte
#[tauri::command(async)]
fn engine_plugin_states(app: State<'_, App>, all: bool) -> Result<std::collections::HashMap<String, String>, String> {
    app.engine.call(move |e| e.plugin_states(all))
}

/// Neue Einstellungen des eingebauten KOLOSS einer Spur (Regler gedreht, Preset, Tempo)
#[tauri::command]
fn engine_koloss(app: State<'_, App>, id: String, koloss: audio::koloss::KolossSpec) -> Result<(), String> {
    app.engine.post(move |e| e.set_koloss(id, koloss))
}

/// Live gespielte Taste an das Instrument-Plugin oder den KOLOSS einer Spur (vel 0 = loslassen)
#[tauri::command]
fn engine_note(app: State<'_, App>, id: String, pitch: u8, vel: u8) -> Result<(), String> {
    app.engine.post(move |e| e.note(&id, pitch, vel))
}

/// Oberfläche eines Plugins in eigenem Fenster öffnen
#[tauri::command(async)]
fn engine_plugin_editor(app: State<'_, App>, key: String, title: String) -> Result<(), String> {
    let k = key.clone();
    let p = app.engine.call(move |e| e.plugin(&k))?.ok_or("Plugin ist nicht geladen")?;
    plugins::editor_open(&p, title)
}

/// Export / Bounce in Place: Mix offline rendern (eigener Thread, die Wiedergabe läuft weiter).
/// Antwort: Samplerate (f64), dann links und rechts als f32, little endian
#[tauri::command(async)]
async fn engine_render(app: State<'_, App>, spec: audio::offline::RenderSpec) -> Result<Response, String> {
    let job = app.engine.call(move |e| e.prepare_render(spec))??;
    let data = tauri::async_runtime::spawn_blocking(move || job.run()).await.map_err(|e| e.to_string())?;
    Ok(Response::new(data))
}

/// Fortschritt des laufenden Renderns (0 … 1), None = keins
#[tauri::command(async)]
fn engine_render_progress() -> Option<f32> {
    audio::offline::progress()
}

pub fn run() {
    // Plugin-Suche: die App startet sich selbst mit --scan-plugin, je Plugin-Datei ein Prozess
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--scan-plugin") {
        std::process::exit(plugins::scan::child_main(&args[2..]));
    }

    tauri::Builder::default()
        .setup(|app| {
            // Plugins verlangen den Haupt-Thread für fast alles außer dem Rechnen
            let handle = app.handle().clone();
            plugins::mainthread::install(move |task| handle.run_on_main_thread(task).is_ok(), plugins::tick_all);
            plugins::editor::set_app(app.handle().clone());
            let dir = app.path().app_config_dir().ok();
            let config_file = dir.as_ref().map(|d| d.join("audio.json"));
            let plugin_cache = dir.as_ref().map(|d| d.join("plugins.json"));
            let engine = EngineHandle::start(load_config(&config_file));
            app.manage(App {
                engine,
                config_file,
                plugin_cache,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            audio_hosts,
            audio_status,
            audio_configure,
            engine_upload,
            engine_buffers,
            engine_preview_load,
            engine_preview_play,
            engine_preview_stop,
            engine_preview_gain,
            engine_drop_buffers,
            engine_mix,
            engine_params,
            engine_strips,
            engine_fx,
            engine_master,
            engine_play,
            engine_stop,
            engine_metronome,
            engine_poll,
            engine_scope,
            engine_open_mic,
            engine_close_mic,
            engine_rec_start,
            engine_rec_position,
            engine_rec_stop,
            plugins_list,
            engine_plugin_states,
            engine_plugin_editor,
            engine_note,
            engine_koloss,
            engine_render,
            engine_render_progress,
            midi::midi_ports,
            midi::midi_open,
            files::files_places,
            files::files_list,
            files::files_read,
        ])
        // Hauptfenster zu: auch das Mastering-Fenster schließen und die App beenden
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.app_handle().exit(0);
            }
            plugins::editor::on_window_event(window, event);
        })
        .run(tauri::generate_context!())
        .expect("FastDAW konnte nicht starten");
}
