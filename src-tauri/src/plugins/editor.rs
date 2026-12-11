//! Eigene Fenster für die Oberflächen der Plugins (ohne Webview). Das Plugin setzt seinen Editor
//! als Kind in dieses Fenster: unter Windows per HWND, unter Linux per X11-Fenster-ID.

use std::sync::{Arc, Mutex, OnceLock};

use tauri::{AppHandle, PhysicalSize, Window, WindowEvent};

use super::{instances, EditorHost, ParentWindow, Plugin};

static APP: OnceLock<AppHandle> = OnceLock::new();

pub fn set_app(app: AppHandle) {
    let _ = APP.set(app);
}

pub struct EditorWindow {
    window: Window,
    label: String,
    /// Größe, die wir selbst gesetzt haben (das folgende Resized-Ereignis nicht ans Plugin melden)
    expected: Arc<Mutex<Option<(u32, u32)>>>,
    resizable: bool,
}

impl EditorWindow {
    pub fn destroy(self) {
        let _ = self.window.destroy();
    }
}

fn label_for(key: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    key.hash(&mut h);
    format!("plugin-{:016x}", h.finish())
}

#[cfg(target_os = "windows")]
fn parent_of(w: &Window) -> Result<ParentWindow, String> {
    let hwnd = w.hwnd().map_err(|e| e.to_string())?;
    Ok(ParentWindow::Win32(hwnd.0 as *mut std::ffi::c_void))
}

#[cfg(target_os = "linux")]
fn parent_of(w: &Window) -> Result<ParentWindow, String> {
    use gtk::glib::object::ObjectExt;
    use gtk::glib::translate::ToGlibPtr;
    use gtk::prelude::*;
    extern "C" {
        fn gdk_x11_window_get_xid(w: *mut gtk::gdk::ffi::GdkWindow) -> std::ffi::c_ulong;
    }
    let gw = w.gtk_window().map_err(|e| e.to_string())?;
    gw.realize();
    let gdk = gw.window().ok_or("Fenster nicht bereit")?;
    if gdk.display().type_().name() != "GdkX11Display" {
        return Err("Plugin-Oberflächen gehen unter Linux nur mit X11 (nicht Wayland). Start mit GDK_BACKEND=x11 hilft.".into());
    }
    let ptr: *mut gtk::gdk::ffi::GdkWindow = gdk.to_glib_none().0;
    // Eigenes Native-Fenster, damit das Plugin nicht in eine GTK-Zeichenfläche malt
    gdk.ensure_native();
    let xid = unsafe { gdk_x11_window_get_xid(ptr) };
    Ok(ParentWindow::X11(xid as u64))
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn parent_of(_w: &Window) -> Result<ParentWindow, String> {
    Err("Plugin-Oberflächen gibt es auf diesem System noch nicht".into())
}

/// Editor eines Plugins öffnen (oder nach vorne holen). Nur im Haupt-Thread.
pub fn open(plugin: &Arc<Plugin>, title: &str) -> Result<(), String> {
    if let Some(e) = plugin.editor.lock().map_err(|_| "gesperrt")?.as_ref() {
        let _ = e.window.unminimize();
        let _ = e.window.set_focus();
        return Ok(());
    }
    let app = APP.get().ok_or("App läuft nicht")?;
    let label = label_for(&plugin.key);
    let window = tauri::window::WindowBuilder::new(app, &label)
        .title(title)
        .inner_size(480.0, 320.0)
        .resizable(false)
        .build()
        .map_err(|e| format!("Fenster lässt sich nicht öffnen: {e}"))?;
    let parent = match parent_of(&window) {
        Ok(p) => p,
        Err(e) => {
            let _ = window.destroy();
            return Err(e);
        }
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let expected = Arc::new(Mutex::new(None));
    let host = {
        let (w, exp) = (window.clone(), expected.clone());
        let key = plugin.key.clone();
        Arc::new(EditorHost {
            resize: Box::new(move |width, height| {
                if let Ok(mut e) = exp.lock() {
                    *e = Some((width, height));
                }
                w.set_size(PhysicalSize::new(width, height)).is_ok()
            }),
            closed: Box::new(move || close(&key)),
        })
    };
    let (w, h) = match plugin.backend().open_editor(parent, scale, host) {
        Ok(s) => s,
        Err(e) => {
            let _ = window.destroy();
            return Err(e);
        }
    };
    let resizable = plugin.backend().editor_can_resize();
    if let Ok(mut e) = expected.lock() {
        *e = Some((w, h));
    }
    let _ = window.set_size(PhysicalSize::new(w, h));
    let _ = window.set_resizable(resizable);
    let _ = window.set_focus();
    *plugin.editor.lock().map_err(|_| "gesperrt")? = Some(EditorWindow {
        window,
        label,
        expected,
        resizable,
    });
    Ok(())
}

fn find(label: &str) -> Option<Arc<Plugin>> {
    instances()
        .into_iter()
        .find(|p| p.editor.lock().ok().is_some_and(|e| e.as_ref().is_some_and(|e| e.label == label)))
}

/// Editor schließen (Plugin will es selbst, oder die Instanz verschwindet)
pub fn close(key: &str) {
    let Some(p) = instances().into_iter().find(|p| p.key == key) else { return };
    let e = p.editor.lock().ok().and_then(|mut e| e.take());
    if let Some(e) = e {
        p.backend().close_editor();
        e.destroy();
    }
}

/// Fenster-Ereignisse der Plugin-Fenster (aus on_window_event, im Haupt-Thread)
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    let label = window.label();
    if !label.starts_with("plugin-") {
        return;
    }
    match event {
        WindowEvent::CloseRequested { .. } => {
            if let Some(p) = find(label) {
                let e = p.editor.lock().ok().and_then(|mut e| e.take());
                if e.is_some() {
                    p.backend().close_editor();
                }
                // Fenster geht danach von selbst zu
            }
        }
        WindowEvent::Resized(size) => {
            let Some(p) = find(label) else { return };
            let (exp, resizable, win) = {
                let Ok(g) = p.editor.lock() else { return };
                let Some(e) = g.as_ref() else { return };
                (e.expected.clone(), e.resizable, e.window.clone())
            };
            let want = (size.width, size.height);
            if let Ok(mut x) = exp.lock() {
                if *x == Some(want) {
                    *x = None;
                    return;
                }
            }
            if !resizable || want.0 == 0 || want.1 == 0 {
                return;
            }
            if let Some(got) = p.backend().editor_resized(want.0, want.1) {
                if got != want {
                    if let Ok(mut x) = exp.lock() {
                        *x = Some(got);
                    }
                    let _ = win.set_size(PhysicalSize::new(got.0, got.1));
                }
            }
        }
        _ => {}
    }
}
