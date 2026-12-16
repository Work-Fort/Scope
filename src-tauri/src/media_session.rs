// SPDX-License-Identifier: Apache-2.0
//! Turns on WebKitGTK's Media Session API (`navigator.mediaSession`) in every
//! webview, so pages such as Sharkfin can register Media Session handlers
//! (MPRIS on Linux). WebKitGTK ships the feature off.
//!
//! The feature API (`webkit_settings_get_all_features` and friends) is
//! WebKitGTK 2.42+, newer than the `webkit2gtk` bindings Tauri uses, so it is
//! looked up at run time: on an older WebKitGTK, or one without the feature,
//! we log a warning and carry on. Only this feature is touched.

use std::ffi::{c_char, c_void, CStr};

use webkit2gtk::glib::translate::ToGlibPtr;

/// The feature, as WebKit's preference (`MediaSessionEnabled`) is named.
pub const FEATURE: &str = "MediaSessionEnabled";

/// Identifiers WebKitGTK may list the feature under: its feature API drops
/// the `Enabled` suffix (2.54 lists `MediaSession`); accept the full name too.
const IDENTIFIERS: [&str; 2] = ["MediaSession", FEATURE];

type GetAllFeatures = unsafe extern "C" fn() -> *mut c_void;
type ListLen = unsafe extern "C" fn(*mut c_void) -> usize;
type ListGet = unsafe extern "C" fn(*mut c_void, usize) -> *mut c_void;
type ListUnref = unsafe extern "C" fn(*mut c_void);
type GetIdentifier = unsafe extern "C" fn(*mut c_void) -> *const c_char;
type SetEnabled = unsafe extern "C" fn(*mut c_void, *mut c_void, i32);
type GetEnabled = unsafe extern "C" fn(*mut c_void, *mut c_void) -> i32;

struct FeatureApi {
    get_all_features: GetAllFeatures,
    list_len: ListLen,
    list_get: ListGet,
    list_unref: ListUnref,
    get_identifier: GetIdentifier,
    set_enabled: SetEnabled,
    get_enabled: GetEnabled,
}

/// Why the feature couldn't be enabled.
#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// WebKitGTK older than 2.42: no feature API.
    NoFeatureApi,
    /// The installed WebKitGTK doesn't know the feature.
    UnknownFeature,
    /// The setting didn't stick.
    NotApplied,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::NoFeatureApi => write!(f, "WebKitGTK has no feature API (needs 2.42+)"),
            Error::UnknownFeature => write!(f, "WebKitGTK has no feature {FEATURE}"),
            Error::NotApplied => write!(f, "WebKitGTK did not enable {FEATURE}"),
        }
    }
}

fn sym(name: &CStr) -> Option<*mut c_void> {
    // The app links WebKitGTK (through wry), so the library is normally loaded
    // already and this just returns its handle; otherwise it loads it.
    let lib = unsafe { libc::dlopen(c"libwebkit2gtk-4.1.so.0".as_ptr(), libc::RTLD_LAZY) };
    let handle = if lib.is_null() {
        libc::RTLD_DEFAULT
    } else {
        lib
    };
    let p = unsafe { libc::dlsym(handle, name.as_ptr()) };
    (!p.is_null()).then_some(p)
}

fn feature_api() -> Option<&'static FeatureApi> {
    static API: std::sync::OnceLock<Option<FeatureApi>> = std::sync::OnceLock::new();
    API.get_or_init(load_feature_api).as_ref()
}

fn load_feature_api() -> Option<FeatureApi> {
    // SAFETY: each symbol is cast to the C signature WebKitGTK documents.
    unsafe {
        Some(FeatureApi {
            get_all_features: std::mem::transmute::<*mut c_void, GetAllFeatures>(sym(
                c"webkit_settings_get_all_features",
            )?),
            list_len: std::mem::transmute::<*mut c_void, ListLen>(sym(
                c"webkit_feature_list_get_length",
            )?),
            list_get: std::mem::transmute::<*mut c_void, ListGet>(sym(c"webkit_feature_list_get")?),
            list_unref: std::mem::transmute::<*mut c_void, ListUnref>(sym(
                c"webkit_feature_list_unref",
            )?),
            get_identifier: std::mem::transmute::<*mut c_void, GetIdentifier>(sym(
                c"webkit_feature_get_identifier",
            )?),
            set_enabled: std::mem::transmute::<*mut c_void, SetEnabled>(sym(
                c"webkit_settings_set_feature_enabled",
            )?),
            get_enabled: std::mem::transmute::<*mut c_void, GetEnabled>(sym(
                c"webkit_settings_get_feature_enabled",
            )?),
        })
    }
}

/// Finds [`FEATURE`] in WebKitGTK's feature list and passes it to `f`.
fn with_feature<T>(f: impl FnOnce(&FeatureApi, *mut c_void) -> T) -> Result<T, Error> {
    let api = feature_api().ok_or(Error::NoFeatureApi)?;
    // SAFETY: the list is WebKitGTK's own, released below; features stay
    // valid while it is held.
    unsafe {
        let list = (api.get_all_features)();
        if list.is_null() {
            return Err(Error::UnknownFeature);
        }
        let found = (0..(api.list_len)(list))
            .map(|i| (api.list_get)(list, i))
            .find(|&feature| {
                if feature.is_null() {
                    return false;
                }
                let id = (api.get_identifier)(feature);
                !id.is_null()
                    && IDENTIFIERS
                        .iter()
                        .any(|w| CStr::from_ptr(id).to_bytes() == w.as_bytes())
            });
        let result = found
            .map(|feature| f(api, feature))
            .ok_or(Error::UnknownFeature);
        (api.list_unref)(list);
        result
    }
}

/// Enables [`FEATURE`] on a `WebKitSettings*`.
///
/// # Safety
/// `settings` must be a valid `WebKitSettings*`, used on the GTK main thread.
unsafe fn enable_on_settings(settings: *mut c_void) -> Result<(), Error> {
    let applied = with_feature(|api, feature| {
        (api.set_enabled)(settings, feature, 1);
        (api.get_enabled)(settings, feature) != 0
    })?;
    if applied {
        Ok(())
    } else {
        Err(Error::NotApplied)
    }
}

/// Enables [`FEATURE`] on a WebKitGTK webview. Must run on the GTK main thread.
pub fn enable(webview: &webkit2gtk::WebView) -> Result<(), Error> {
    let view: *mut webkit2gtk::ffi::WebKitWebView = webview.to_glib_none().0;
    // SAFETY: `view` is a live WebKitWebView; its settings are owned by it.
    unsafe {
        let settings = webkit2gtk::ffi::webkit_web_view_get_settings(view);
        if settings.is_null() {
            return Err(Error::NotApplied);
        }
        enable_on_settings(settings.cast())
    }
}

/// Enables the feature on a Tauri webview, logging the outcome. Never fails.
///
/// Called as soon as the webview exists. The first page's window object is
/// only built once its response arrives, after this settings change reaches
/// the web process, so `navigator.mediaSession` is there from the first load.
pub fn install<R: tauri::Runtime>(webview: &tauri::Webview<R>) {
    let label = webview.label().to_string();
    let res = webview.with_webview(move |pw| match enable(&pw.inner()) {
        Ok(()) => log::debug!("WebKit {FEATURE} enabled for webview '{label}'"),
        Err(e) => log::warn!("Media Session API not enabled for webview '{label}': {e}"),
    });
    if let Err(e) = res {
        log::warn!("Media Session API not enabled: {e}");
    }
}

/// A plugin that enables the feature on every webview the app creates.
pub fn plugin<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("media-session")
        .on_webview_ready(|webview| install(&webview))
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// WebKitGTK on the build host knows the feature by this identifier.
    /// (Settings objects need a display, so the toggle itself is checked in
    /// the running app; see the debug log in `install`.)
    #[test]
    fn finds_media_session_feature() {
        match with_feature(|_, feature| !feature.is_null()) {
            Ok(found) => assert!(found),
            // Old WebKitGTK on the build host: the warning path is the contract.
            Err(e @ Error::NoFeatureApi) => eprintln!("skipped: {e}"),
            Err(e) => panic!("{e}"),
        }
    }
}
