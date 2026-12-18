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

        // WebKitGTK web process extension that keeps WorkFort off MPRIS
        // (csrc/webkit_no_mpris_extension.c, src/webkit_extension.rs). A
        // shared object of its own, linked against nothing but libc.
        println!("cargo:rerun-if-changed=csrc/webkit_no_mpris_extension.c");
        let out = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap())
            .join("libworkfort_webkit_no_mpris.so");
        let status = cc::Build::new()
            .get_compiler()
            .to_command()
            .args(["-shared", "-fPIC", "-fvisibility=hidden", "-O2", "-Wall"])
            .arg("-o")
            .arg(&out)
            .arg("csrc/webkit_no_mpris_extension.c")
            .status()
            .expect("run the C compiler for the WebKit extension");
        assert!(status.success(), "building the WebKit extension failed");
    }
    tauri_build::build()
}
