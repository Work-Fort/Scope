fn main() {
    // The update checker (src/app_update.rs) reads it with `option_env!`.
    println!("cargo:rerun-if-env-changed=SCOPE_VERSION");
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
    if target_os == "windows" {
        windows_build();
    } else {
        tauri_build::build()
    }
}

/// Windows: embed the app manifest (Common Controls v6) with the linker instead
/// of tauri-build's resource file. tauri-build links its resource with
/// `cargo:rustc-link-arg-bins`, so `--lib` unit test executables get no
/// manifest, load comctl32.dll v5 and exit with `0xc0000139`
/// (STATUS_ENTRYPOINT_NOT_FOUND, `TaskDialogIndirect`; tauri-apps/tauri#13419).
/// `cargo:rustc-link-arg` reaches the app and the test executables alike, and
/// leaving the manifest out of the resource file avoids a duplicate manifest
/// resource (CVT1100) in `tauri build`.
fn windows_build() {
    let manifest_dir = std::path::PathBuf::from(
        std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is not set"),
    );
    let manifest = manifest_dir.join("windows-app-manifest.xml");
    println!("cargo:rerun-if-changed=windows-app-manifest.xml");
    println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());

    let attributes = tauri_build::Attributes::new()
        .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
