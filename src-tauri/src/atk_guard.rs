//! Linux desktop: makes ATK key-event listener removal safe while GTK3's
//! accessibility key snooper is dispatching (use-after-free fix, see
//! `csrc/atk_key_listener_guard.c`). The AT-SPI bridge stays on; users can
//! still opt out with GTK's own `NO_AT_BRIDGE=1`.

extern "C" {
    fn workfort_atk_guard_install() -> std::os::raw::c_int;
}

/// Installs the guard. Must run on the main thread before the Tauri builder
/// creates the event loop (it initialises GTK itself; tao's later `gtk::init`
/// is then a no-op).
pub fn install() {
    // SAFETY: called once from `run()` on the main thread before GTK's main
    // loop exists; the C side is idempotent and only touches GTK/ATK state.
    let rc = unsafe { workfort_atk_guard_install() };
    match rc {
        1 => log::debug!("ATK key-listener guard installed"),
        0 => log::warn!("ATK key-listener guard disabled by WORKFORT_DISABLE_ATK_GUARD"),
        -1 => log::warn!("ATK key-listener guard skipped: gtk_init_check failed"),
        _ => log::warn!("ATK key-listener guard skipped: GTK did not install AtkUtil vfuncs"),
    }
}
