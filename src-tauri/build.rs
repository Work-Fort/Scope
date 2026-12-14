fn main() {
    // Linux desktop: removal-safe ATK key listeners (see csrc/atk_key_listener_guard.c).
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os == "linux" {
        println!("cargo:rerun-if-changed=csrc/atk_key_listener_guard.c");
        println!("cargo:rerun-if-changed=csrc/atk_key_listener_guard.h");
        let mut build = cc::Build::new();
        build.file("csrc/atk_key_listener_guard.c");
        for lib in ["gtk+-3.0", "atk", "glib-2.0"] {
            let probed = pkg_config::Config::new()
                .cargo_metadata(true)
                .probe(lib)
                .unwrap_or_else(|e| panic!("pkg-config {lib}: {e}"));
            for inc in probed.include_paths {
                build.include(inc);
            }
        }
        build.compile("workfort_atk_guard");
    }
    tauri_build::build()
}
