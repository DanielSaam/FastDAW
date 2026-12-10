// Unter Windows kein Konsolenfenster neben der App (nur im Release-Build)
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    fastdaw_desktop_lib::run()
}
