#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    scada_shell::run(scada_shell::Product::Runtime, || tauri::generate_context!());
}
