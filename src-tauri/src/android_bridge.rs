//! Calls into `MainActivity` (Kotlin) from Rust on Android.
//!
//! Only methods that take `String` arguments and return nothing are called, on
//! the WebView's thread. Failures are logged without the arguments: they may
//! hold addresses or file paths.

use jni::objects::{JObject, JValue};
use tauri::{AppHandle, Manager, Runtime};

/// Calls `MainActivity.<method>(String, ...)` with `args`. Returns once the call
/// is queued; the activity reports its own results (toasts).
pub fn call_activity<R: Runtime>(
    app: &AppHandle<R>,
    method: &'static str,
    args: Vec<String>,
) -> Result<(), String> {
    let window = app
        .webview_windows()
        .into_values()
        .next()
        .ok_or("no window")?;
    window
        .with_webview(move |webview| {
            webview.jni_handle().exec(move |env, activity, _| {
                let signature = format!("({})V", "Ljava/lang/String;".repeat(args.len()));
                let result = args
                    .iter()
                    .map(|arg| env.new_string(arg).map(JObject::from))
                    .collect::<Result<Vec<_>, _>>()
                    .and_then(|strings| {
                        let values: Vec<JValue> = strings.iter().map(JValue::Object).collect();
                        env.call_method(activity, method, &signature, &values)
                    });
                if result.is_err() {
                    if env.exception_check().unwrap_or(false) {
                        let _ = env.exception_clear();
                    }
                    log::warn!("MainActivity.{method} failed");
                }
            })
        })
        .map_err(|e| e.to_string())
}
