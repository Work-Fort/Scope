// SPDX-License-Identifier: Apache-2.0
//! Linux desktop: keeps WorkFort off the desktop's media controls (MPRIS,
//! #scope#937).
//!
//! WebKitGTK's web process owns an `org.mpris.MediaPlayer2.*` name on the
//! session bus for every `<audio>`/`<video>` a page shows, played or not, and
//! keeps it: `playerctld` and the Play/Pause keys then latch onto WorkFort,
//! and a Play from outside starts clips nobody played (#sharkfin#1099).
//! WebKitGTK has no setting for this.
//!
//! The fix is a WebKitGTK web process extension
//! (`csrc/webkit_no_mpris_extension.c`), built by `build.rs` and embedded
//! here. WebKit loads it into each web process before any page exists; it
//! points that process's `DBUS_SESSION_BUS_ADDRESS` at an address nothing
//! listens on, so WebKit's MPRIS code can't connect. The web process uses
//! the session bus for nothing else; the UI process keeps the real one for
//! notifications, portals, file dialogs and `xdg-open`.
//!
//! WebKit loads every shared object in the extensions directory, so the
//! extension gets a directory of its own, written on start.

use std::io::Write;
use std::path::{Path, PathBuf};

/// The extension, as `build.rs` built it.
pub const EXTENSION: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/libworkfort_webkit_no_mpris.so"));

/// File name of the extension in its directory.
pub const FILE_NAME: &str = "libworkfort_webkit_no_mpris.so";

/// Session bus address the extension gives the web process (kept in step
/// with `WORKFORT_NO_SESSION_BUS` in the C file; a test checks).
#[cfg(test)]
const NO_SESSION_BUS: &str = "unix:path=/nonexistent/workfort-web-process-has-no-session-bus";

/// Writes the extension to `dir` (created owner-only), unless an identical
/// copy is there, and returns `dir`. The write goes through a temporary file
/// and a rename, so another WorkFort starting at the same time never loads a
/// half-written file.
pub fn write_to(dir: &Path) -> std::io::Result<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    let target = dir.join(FILE_NAME);
    if std::fs::read(&target).is_ok_and(|current| current == EXTENSION) {
        return Ok(dir.to_path_buf());
    }
    // The temporary name must not end in `.so`: WebKit would load it too.
    let tmp = dir.join(format!(".{FILE_NAME}.{}.tmp", std::process::id()));
    let res = (|| {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        f.write_all(EXTENSION)?;
        f.sync_all()?;
        std::fs::rename(&tmp, &target)
    })();
    if res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    res.map(|()| dir.to_path_buf())
}

/// Directory for the extension: under the app's cache directory.
fn dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> tauri::Result<PathBuf> {
    use tauri::Manager;
    Ok(app
        .path()
        .app_cache_dir()?
        .join("webkit-web-process-extensions"))
}

/// Sets up the extension for a webview that isn't built yet. Without it the
/// webview still works, only on the desktop's media controls; that is logged.
pub fn install<'a, R: tauri::Runtime, M: tauri::Manager<R>>(
    builder: tauri::WebviewWindowBuilder<'a, R, M>,
    app: &tauri::AppHandle<R>,
) -> tauri::WebviewWindowBuilder<'a, R, M> {
    match dir(app).and_then(|d| write_to(&d).map_err(Into::into)) {
        Ok(d) => {
            log::debug!("WebKit web process extension in {}", d.display());
            builder.extensions_path(d)
        }
        Err(e) => {
            log::warn!("WebKit web process extension not set up, WorkFort may show up on the media controls: {e}");
            builder
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::{c_char, c_void, CStr};

    /// Loads the extension and returns a symbol from it.
    fn symbol(path: &Path, name: &CStr) -> *mut c_void {
        let p = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: our own extension; its constructor-free code only defines
        // the two symbols looked up here.
        unsafe {
            let lib = libc::dlopen(p.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
            assert!(!lib.is_null(), "dlopen {}", path.display());
            let sym = libc::dlsym(lib, name.as_ptr());
            assert!(!sym.is_null(), "{name:?} missing");
            sym
        }
    }

    #[test]
    fn writes_extension_alone_into_private_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("ext");
        assert_eq!(write_to(&dir).unwrap(), dir);
        // Rewriting an identical copy is a no-op; a stale one is replaced.
        write_to(&dir).unwrap();
        std::fs::write(dir.join(FILE_NAME), b"stale").unwrap();
        write_to(&dir).unwrap();

        let entries: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(entries, [FILE_NAME]);
        assert_eq!(std::fs::read(dir.join(FILE_NAME)).unwrap(), EXTENSION);
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&dir).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
    }

    /// The extension exports WebKitGTK's entry point and the address the
    /// Rust side expects, and that address can't reach any bus.
    #[test]
    fn extension_exports_entry_point_and_dead_address() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_to(tmp.path()).unwrap();
        let path = dir.join(FILE_NAME);
        symbol(&path, c"webkit_web_extension_initialize");
        let addr = symbol(&path, c"workfort_no_session_bus_address") as *const c_char;
        // SAFETY: a NUL-terminated `const char[]` in the extension.
        let addr = unsafe { CStr::from_ptr(addr) }.to_str().unwrap();
        assert_eq!(addr, NO_SESSION_BUS);
        let socket = addr.strip_prefix("unix:path=").unwrap();
        assert!(!Path::new(socket).exists());
        assert!(!Path::new(socket).parent().unwrap().exists());
    }

    /// WebKit's entry point gives the process the dead session bus address.
    /// It changes the environment, so it runs in a child process: this test
    /// re-runs itself with `WORKFORT_TEST_EXTENSION_CHILD` set.
    #[test]
    fn entry_point_replaces_session_bus_address() {
        const CHILD: &str = "WORKFORT_TEST_EXTENSION_CHILD";
        if let Some(path) = std::env::var_os(CHILD) {
            let init = symbol(Path::new(&path), c"webkit_web_extension_initialize");
            // SAFETY: WebKitGTK's `void (*)(WebKitWebExtension*)`; the
            // extension ignores the argument. Single-threaded child.
            unsafe {
                let init: unsafe extern "C" fn(*mut c_void) = std::mem::transmute(init);
                init(std::ptr::null_mut());
            }
            let got = std::env::var("DBUS_SESSION_BUS_ADDRESS").unwrap();
            println!("CHILD-ADDRESS={got}");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let dir = write_to(tmp.path()).unwrap();
        let out = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "webkit_extension::tests::entry_point_replaces_session_bus_address",
                "--exact",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(CHILD, dir.join(FILE_NAME))
            .env("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success(), "{stdout}");
        assert!(
            stdout.contains(&format!("CHILD-ADDRESS={NO_SESSION_BUS}\n")),
            "{stdout}"
        );
    }
}
