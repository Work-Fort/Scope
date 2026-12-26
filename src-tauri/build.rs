fn main() {
    // The update checker (src/app_update.rs) reads it with `option_env!`.
    println!("cargo:rerun-if-env-changed=SCOPE_VERSION");
    app_variant();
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

        // WebKitGTK web process extensions (src/webkit_extension.rs): one keeps
        // WorkFort off MPRIS, one leaves a trace when the web process aborts.
        // Shared objects of their own, linked against nothing but libc.
        for (source, lib) in [
            (
                "webkit_no_mpris_extension.c",
                "libworkfort_webkit_no_mpris.so",
            ),
            (
                "webkit_crash_report_extension.c",
                "libworkfort_webkit_crash_report.so",
            ),
        ] {
            println!("cargo:rerun-if-changed=csrc/{source}");
            let out = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join(lib);
            let status = cc::Build::new()
                .get_compiler()
                .to_command()
                .args(["-shared", "-fPIC", "-fvisibility=hidden", "-O2", "-Wall"])
                .arg("-o")
                .arg(&out)
                .arg(format!("csrc/{source}"))
                .status()
                .expect("run the C compiler for the WebKit extensions");
            assert!(status.success(), "building {source} failed");
        }
    }
    if target_os == "android" {
        // Memory pages of 16 KB, which Google Play requires; the default from NDK r28 on.
        // The second flag also ends RELRO on such a page (docs/android-play-store.md).
        println!("cargo:rustc-link-arg=-Wl,-z,max-page-size=16384");
        println!("cargo:rustc-link-arg=-Wl,-z,common-page-size=16384");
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

/// `WORKFORT_VARIANT=<name>` builds the variant of `variants/<name>.json`
/// (docs/android-tester-build.md). Its values reach `src/app_variant.rs` as
/// compile-time variables; without it none are set and the app is the normal one.
fn app_variant() {
    println!("cargo:rerun-if-env-changed=WORKFORT_VARIANT");
    println!("cargo:rerun-if-changed=variants");
    let name = std::env::var("WORKFORT_VARIANT").unwrap_or_default();
    let name = name.trim();
    if name.is_empty() {
        return;
    }
    let path = format!("variants/{name}.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("WORKFORT_VARIANT={name}: can't read {path}: {e}"));
    let variant: serde_json::Value =
        serde_json::from_str(&raw).unwrap_or_else(|e| panic!("{path}: {e}"));
    let fort_url = variant["fort_url"]
        .as_str()
        .filter(|u| u.starts_with("https://"))
        .unwrap_or_else(|| panic!("{path}: fort_url must be an https:// URL"));
    let apps: Vec<&str> = variant["apps"]
        .as_array()
        .map(|apps| apps.iter().filter_map(|a| a.as_str()).collect())
        .unwrap_or_default();
    assert!(!apps.is_empty(), "{path}: apps must name at least one app");
    println!("cargo:rustc-env=WORKFORT_VARIANT_FORT_URL={fort_url}");
    println!("cargo:rustc-env=WORKFORT_VARIANT_APPS={}", apps.join(","));
}
