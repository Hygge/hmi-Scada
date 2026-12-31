pub fn run() {
    scada_shell::run(scada_shell::Product::Studio, || tauri::generate_context!());
}
