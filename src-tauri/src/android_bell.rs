//! Fills the bell from Android's foreground service.
//!
//! `SharkfinNotificationService` (Kotlin) owns the notification sockets, so
//! they survive Doze and run without the activity (after a reboot, or once the
//! app was swiped away). It passes each notification and dismiss frame to
//! [`apply`], which stores it like the desktop feed does and tells the bell
//! when the shell runs. A shell started later loads the list from the store.

use std::sync::{Arc, Mutex};

use scope_core::domain::{NotificationsRead, Store};
use scope_core::infra::discovery::notifications::{NotificationSubscriber, SubscriberEvent};
use tauri::{AppHandle, Runtime};
use tokio::sync::OnceCell;

use crate::bell_events::{self, BellEvent};
use crate::proxy::AppState;

/// Tells the running shell's bell about a change.
type Sink = Arc<dyn Fn(BellEvent) + Send + Sync>;

/// The process's bell: one store, shared by the app and the service, so they
/// never open (and migrate) the database at the same time.
pub struct Bell {
    store: OnceCell<Arc<dyn Store>>,
    sink: Mutex<Option<Sink>>,
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub static BELL: Bell = Bell::new();

impl Bell {
    const fn new() -> Self {
        Self {
            store: OnceCell::const_new(),
            sink: Mutex::new(None),
        }
    }

    /// The store at `db`, opened by whichever of the app and the service asks
    /// first. A failed open is tried again by the next call.
    pub async fn store(&self, db: &str) -> Result<Arc<dyn Store>, scope_core::Error> {
        self.store
            .get_or_try_init(|| scope_core::open_store(db))
            .await
            .cloned()
    }

    /// Sends later changes to `app`'s webview.
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub fn attach<R: Runtime>(&self, app: AppHandle<R>, state: AppState) {
        self.set_sink(Arc::new(move |event| {
            bell_events::emit(&app, &state, event);
        }));
    }

    fn set_sink(&self, sink: Sink) {
        *self.sink.lock().unwrap() = Some(sink);
    }

    /// Stores a frame of `service`'s stream, then tells the bell. Returns
    /// `false` when the store can't be opened.
    pub async fn apply(&self, db: &str, service: &str, frame: &str) -> bool {
        let store = match self.store(db).await {
            Ok(store) => store,
            Err(e) => {
                log::warn!("bell: cannot open the store: {e}");
                return false;
            }
        };
        let event = NotificationSubscriber::new(store)
            .apply_frame(service, frame)
            .await;
        // Launcher badges on Android aren't fed by the service.
        let Some(event) = event.filter(|e| !matches!(e, SubscriberEvent::Badge { .. })) else {
            return true;
        };
        let sink = self.sink.lock().unwrap().clone();
        if let Some(sink) = sink {
            sink(event.into());
        }
        true
    }

    /// Marks one upstream message of `service` read: its critical tray
    /// notification was opened or swiped away. `false` when it can't be stored.
    pub async fn mark_read(&self, db: &str, service: &str, source_id: i64) -> bool {
        let read_ids = match self.store(db).await {
            Ok(store) => store.mark_source_read(service, source_id).await,
            Err(e) => {
                log::warn!("bell: cannot open the store: {e}");
                return false;
            }
        };
        match read_ids {
            Ok(read_ids) => {
                let sink = self.sink.lock().unwrap().clone();
                if let Some(sink) = sink.filter(|_| !read_ids.is_empty()) {
                    sink(BellEvent::Read(NotificationsRead { read_ids }));
                }
                true
            }
            Err(e) => {
                log::warn!("bell: cannot mark a notification read: {e}");
                false
            }
        }
    }
}

#[cfg(target_os = "android")]
mod android {
    use jni::objects::{JClass, JString};
    use jni::sys::{jboolean, jlong, JNI_FALSE, JNI_TRUE};
    use jni::JNIEnv;

    /// `BellNative.applyFrame(db, service, frame)`. Blocks until the frame is
    /// stored, so a stream's frames keep their order. Called on a socket's
    /// reader thread, never on the main thread or inside the async runtime.
    #[no_mangle]
    pub extern "system" fn Java_com_workfort_app_BellNative_applyFrame(
        mut env: JNIEnv,
        _class: JClass,
        db: JString,
        service: JString,
        frame: JString,
    ) -> jboolean {
        let mut arg = |s: &JString| env.get_string(s).ok().map(String::from);
        let (Some(db), Some(service), Some(frame)) = (arg(&db), arg(&service), arg(&frame)) else {
            return JNI_FALSE;
        };
        if tauri::async_runtime::block_on(super::BELL.apply(&db, &service, &frame)) {
            JNI_TRUE
        } else {
            JNI_FALSE
        }
    }

    /// `BellNative.markRead(db, service, sourceId)`. Blocks on the store, so
    /// it is not called on the main thread either.
    #[no_mangle]
    pub extern "system" fn Java_com_workfort_app_BellNative_markRead(
        mut env: JNIEnv,
        _class: JClass,
        db: JString,
        service: JString,
        source_id: jlong,
    ) -> jboolean {
        let mut arg = |s: &JString| env.get_string(s).ok().map(String::from);
        let (Some(db), Some(service)) = (arg(&db), arg(&service)) else {
            return JNI_FALSE;
        };
        if tauri::async_runtime::block_on(super::BELL.mark_read(&db, &service, source_id)) {
            JNI_TRUE
        } else {
            JNI_FALSE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: i64, channel: &str) -> String {
        serde_json::json!({
            "id": id.to_string(), "channel": channel, "channel_uuid": format!("u-{channel}"),
            "title": format!("#{channel}: alice"), "sent_at": "2026-12-15T10:00:00Z",
        })
        .to_string()
    }

    fn dismiss(channel: &str, up_to_id: i64) -> String {
        serde_json::json!({
            "type": "dismiss", "channel": channel,
            "channel_uuid": format!("u-{channel}"), "up_to_id": up_to_id.to_string(),
        })
        .to_string()
    }

    async fn bell_list(store: &Arc<dyn Store>) -> serde_json::Value {
        let (status, _, body) =
            crate::bell_routes::handle(store.as_ref(), "GET", "/api/notifications", None, None)
                .await
                .unwrap();
        assert_eq!(status, 200);
        serde_json::from_str(&body).unwrap()
    }

    #[tokio::test]
    async fn frames_reach_the_store_without_a_shell_and_the_bell_with_one() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("scope.db");
        let db = db.to_str().unwrap();
        let bell = Bell::new();

        // After a reboot: only the service runs.
        for id in [700, 701] {
            assert!(bell.apply(db, "sharkfin", &message(id, "ops")).await);
        }
        assert!(bell.apply(db, "sharkfin", &message(702, "general")).await);
        assert!(bell.apply(db, "sharkfin", &dismiss("ops", 700)).await);

        // The app starts in the same process and lists what came before it.
        let store = bell.store(db).await.unwrap();
        let list = bell_list(&store).await;
        assert_eq!(list["unread"], 2);
        assert_eq!(list["notifications"].as_array().unwrap().len(), 3);

        let (tx, rx) = std::sync::mpsc::channel();
        bell.set_sink(Arc::new(move |event| {
            tx.send(match event {
                BellEvent::Notification(n) => ("new", vec![n.id.unwrap()]),
                BellEvent::Read(r) => ("read", r.read_ids),
                BellEvent::Badge { .. } => ("badge", vec![]),
            })
            .unwrap();
        }));
        for frame in [
            message(703, "ops"),
            // A replay, and frames that aren't notifications.
            message(703, "ops"),
            r#"{"type":"badge","count":4}"#.into(),
            "not json".into(),
            dismiss("ops", 703),
            dismiss("ops", 703),
        ] {
            assert!(bell.apply(db, "sharkfin", &frame).await);
        }
        assert_eq!(
            rx.try_iter().collect::<Vec<_>>(),
            vec![("new", vec![4]), ("read", vec![2, 4])]
        );
        assert_eq!(bell_list(&store).await["unread"], 1);
    }

    #[tokio::test]
    async fn a_critical_tray_notification_is_marked_read_by_its_message_id() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("scope.db");
        let db = db.to_str().unwrap();
        let bell = Bell::new();
        let critical = serde_json::json!({
            "id": "800", "channel": "ops", "title": "#ops: alice", "urgency": "critical",
        })
        .to_string();
        assert!(bell.apply(db, "sharkfin", &critical).await);
        assert!(bell.apply(db, "sharkfin", &message(801, "ops")).await);
        let store = bell.store(db).await.unwrap();
        assert_eq!(bell_list(&store).await["critical"][0]["source_id"], 800);

        let (tx, rx) = std::sync::mpsc::channel();
        bell.set_sink(Arc::new(move |event| {
            if let BellEvent::Read(r) = event {
                tx.send(r.read_ids).unwrap();
            }
        }));
        assert!(bell.mark_read(db, "sharkfin", 800).await);
        // Again, and under another service: nothing to change, no event.
        assert!(bell.mark_read(db, "sharkfin", 800).await);
        assert!(bell.mark_read(db, "flow", 801).await);
        assert_eq!(rx.try_iter().collect::<Vec<_>>(), vec![vec![1]]);
        let list = bell_list(&store).await;
        assert_eq!(list["unread"], 1);
        assert!(list["critical"].as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn an_unopenable_store_is_reported_and_retried() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("later");
        let db = folder.join("scope.db");
        let db = db.to_str().unwrap();
        let bell = Bell::new();
        assert!(!bell.apply(db, "sharkfin", &message(1, "ops")).await);
        std::fs::create_dir(&folder).unwrap();
        assert!(bell.apply(db, "sharkfin", &message(1, "ops")).await);
    }
}
