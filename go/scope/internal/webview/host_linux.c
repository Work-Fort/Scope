// SPDX-License-Identifier: Apache-2.0
//go:build desktop

#include "host_linux.h"
#include "_cgo_export.h"
#include "atk_key_listener_guard.h"

// wf_init starts GTK. guard is what the ATK guard says: see atk_key_listener_guard.h.
int wf_init(int *guard) {
	*guard = workfort_atk_guard_install(); // before any main loop; it starts GTK too
	return gtk_init_check(NULL, NULL);
}

static gboolean run(gpointer id) {
	wfRun((uintptr_t)id);
	return G_SOURCE_REMOVE;
}

// Not with an idle source's own priority: a page that always draws would starve it.
void wf_post(uintptr_t id) { g_idle_add_full(G_PRIORITY_DEFAULT, run, (gpointer)id, NULL); }

static gboolean quit(gpointer unused) {
	guint loops = gtk_main_level();
	if (loops > 0)
		gtk_main_quit(); // the innermost
	return loops > 1 ? G_SOURCE_CONTINUE : G_SOURCE_REMOVE;
}

void wf_quit(void) { g_idle_add_full(G_PRIORITY_DEFAULT, quit, NULL, NULL); }

static gboolean decide(WebKitWebView *view, WebKitPolicyDecision *decision, WebKitPolicyDecisionType type, gpointer id) {
	if (type == WEBKIT_POLICY_DECISION_TYPE_RESPONSE) {
		// What WebKit can't show would become a download.
		if (!webkit_response_policy_decision_is_mime_type_supported(WEBKIT_RESPONSE_POLICY_DECISION(decision))) {
			webkit_policy_decision_ignore(decision);
			return TRUE;
		}
		return FALSE;
	}
	WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(WEBKIT_NAVIGATION_POLICY_DECISION(decision));
	const char *uri = webkit_uri_request_get_uri(webkit_navigation_action_get_request(action));
	int allow = wfNavigate((uintptr_t)id, (char *)uri);
	if (allow && type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION)
		webkit_policy_decision_use(decision);
	else
		webkit_policy_decision_ignore(decision);
	return TRUE;
}

static GtkWidget *no_window(WebKitWebView *view, WebKitNavigationAction *action, gpointer id) { return NULL; }

static GSList *camera_waiting; // requests that wait for the user's answer
static GtkWidget *camera_dialog; // NULL: nothing is asked

static void camera_settle(gboolean allow) {
	GSList *requests = camera_waiting;
	camera_waiting = NULL;
	for (GSList *r = requests; r; r = r->next) {
		if (allow)
			webkit_permission_request_allow(r->data);
		else
			webkit_permission_request_deny(r->data);
	}
	g_slist_free_full(requests, g_object_unref);
}

static void camera_answered(GtkDialog *dialog, int response, gpointer unused) {
	wfCameraAnswered(response == GTK_RESPONSE_ACCEPT);
	camera_settle(response == GTK_RESPONSE_ACCEPT);
	gtk_widget_destroy(GTK_WIDGET(dialog));
}

// camera_closed: with its window too, and then without an answer.
static void camera_closed(GtkWidget *dialog, gpointer unused) {
	camera_dialog = NULL;
	camera_settle(FALSE);
}

// camera_ask asks the user, once for all requests that come meanwhile.
static void camera_ask(WebKitWebView *view, WebKitPermissionRequest *request) {
	camera_waiting = g_slist_prepend(camera_waiting, g_object_ref(request));
	if (camera_dialog)
		return;
	GtkWidget *dialog = camera_dialog = gtk_message_dialog_new(GTK_WINDOW(gtk_widget_get_toplevel(GTK_WIDGET(view))), GTK_DIALOG_DESTROY_WITH_PARENT,
		GTK_MESSAGE_QUESTION, GTK_BUTTONS_NONE, "Allow WorkFort to use your camera?");
	gtk_dialog_add_buttons(GTK_DIALOG(dialog), "Deny", GTK_RESPONSE_REJECT, "Allow", GTK_RESPONSE_ACCEPT, NULL);
	gtk_dialog_set_default_response(GTK_DIALOG(dialog), GTK_RESPONSE_REJECT);
	g_signal_connect(dialog, "response", G_CALLBACK(camera_answered), NULL);
	g_signal_connect(dialog, "destroy", G_CALLBACK(camera_closed), NULL);
	gtk_window_present(GTK_WINDOW(dialog));
}

// wf_settle takes back what the page asked the user. Its process is gone, so nobody
// waits for the answer, and the next page must be able to ask.
void wf_settle(WebKitWebView *view) {
	if (camera_dialog && gtk_window_get_transient_for(GTK_WINDOW(camera_dialog)) == GTK_WINDOW(gtk_widget_get_toplevel(GTK_WIDGET(view))))
		gtk_widget_destroy(camera_dialog);
}

// for_camera: the camera and nothing else, no microphone and no screen.
static gboolean for_camera(WebKitPermissionRequest *request) {
	if (!WEBKIT_IS_USER_MEDIA_PERMISSION_REQUEST(request))
		return FALSE;
	WebKitUserMediaPermissionRequest *media = WEBKIT_USER_MEDIA_PERMISSION_REQUEST(request);
	return webkit_user_media_permission_is_for_video_device(media) && !webkit_user_media_permission_is_for_audio_device(media) &&
		!webkit_user_media_permission_is_for_display_device(media);
}

// permission: WebKit names the page that the window shows, and not the frame that asks.
// It refuses a frame of another origin itself, unless the page's markup lets it, and
// loopback.PreviewScript takes the camera from the previews in any case.
static gboolean permission(WebKitWebView *view, WebKitPermissionRequest *request, gpointer id) {
	int answer = for_camera(request) ? wfCamera((uintptr_t)id, (char *)webkit_web_view_get_uri(view)) : WF_CAMERA_DENY;
	if (answer == WF_CAMERA_ASK)
		camera_ask(view, request);
	else if (answer == WF_CAMERA_ALLOW)
		webkit_permission_request_allow(request);
	else
		webkit_permission_request_deny(request);
	return TRUE;
}

// sign_in lets the page's own previews in, without which their server answers nobody:
// see loopback.Previews. Only that server's address gets the key, once for each answer.
static gboolean sign_in(WebKitWebView *view, WebKitAuthenticationRequest *request, gpointer unused) {
	const char *preview = g_object_get_data(G_OBJECT(view), "wf-preview");
	if (!preview || webkit_authentication_request_is_for_proxy(request))
		return FALSE;
	char *host = g_strdup_printf("%s:%u", webkit_authentication_request_get_host(request), webkit_authentication_request_get_port(request));
	gboolean ours = g_str_equal(host, preview);
	g_free(host);
	if (!ours)
		return FALSE;
	if (webkit_authentication_request_is_retry(request)) {
		webkit_authentication_request_cancel(request);
		return TRUE;
	}
	WebKitCredential *key = webkit_credential_new("preview", g_object_get_data(G_OBJECT(view), "wf-preview-key"), WEBKIT_CREDENTIAL_PERSISTENCE_FOR_SESSION);
	webkit_authentication_request_authenticate(request, key);
	webkit_credential_free(key);
	return TRUE;
}

static void no_download(WebKitWebContext *context, WebKitDownload *download, gpointer id) { webkit_download_cancel(download); }

static gboolean closing(GtkWidget *window, GdkEvent *event, gpointer id) {
	if (!wfClosing((uintptr_t)id))
		return FALSE;
	gtk_widget_hide(window);
	return TRUE;
}

static gboolean focus(GtkWidget *window, GdkEvent *event, gpointer id) {
	wfFocused((uintptr_t)id);
	return FALSE;
}

static void report(GtkWidget *window, gpointer id) {
	int x, y, w, h;
	gtk_window_get_position(GTK_WINDOW(window), &x, &y);
	gtk_window_get_size(GTK_WINDOW(window), &w, &h);
	wfMoved((uintptr_t)id, x, y, w, h, gtk_window_is_maximized(GTK_WINDOW(window)));
}

static gboolean configured(GtkWidget *window, GdkEvent *event, gpointer id) {
	report(window, id);
	return FALSE;
}

// on_screen: a monitor may be gone since.
static gboolean on_screen(int x, int y) {
	GdkRectangle r;
	GdkMonitor *monitor = gdk_display_get_monitor_at_point(gdk_display_get_default(), x, y);
	if (!monitor)
		return FALSE;
	gdk_monitor_get_geometry(monitor, &r);
	return x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height;
}

static void process_ended(WebKitWebView *view, WebKitWebProcessTerminationReason reason, gpointer id) { wfEnded((uintptr_t)id, reason); }

static void responsive(WebKitWebView *view, GParamSpec *property, gpointer id) {
	wfResponsive(webkit_web_view_get_is_web_process_responsive(view));
}

static void load_changed(WebKitWebView *view, WebKitLoadEvent event, gpointer id) {
	WebKitWebResource *page = event == WEBKIT_LOAD_FINISHED ? webkit_web_view_get_main_resource(view) : NULL;
	WebKitURIResponse *response = page ? webkit_web_resource_get_response(page) : NULL;
	wfLoad((uintptr_t)id, event, response ? webkit_uri_response_get_status_code(response) : 0);
}

static gboolean load_failed(WebKitWebView *view, WebKitLoadEvent event, char *uri, GError *error, gpointer id) {
	wfLoadFailed((uintptr_t)id, (char *)g_quark_to_string(error->domain), error->code);
	return FALSE;
}

static void keep_uri(WebKitWebView *view, GParamSpec *property, gpointer id);

// claim keeps a pinch from ending in a tap or a drag, as WebKit's own handler does.
static void claim(GtkGesture *zoom, gdouble scale, gpointer unused) { gtk_gesture_set_state(zoom, GTK_EVENT_SEQUENCE_CLAIMED); }

// lock_zoom keeps a pinch, on a touchscreen or a touchpad, from magnifying the page.
// WebKitGTK ignores the page's viewport settings, and starts to magnify before it knows
// whether the page takes the touches itself. No setting turns that off, so the handler of
// its gesture goes. The page still gets every touch, for its own zoom.
static void lock_zoom(WebKitWebView *view) {
	gpointer zoom = g_object_get_data(G_OBJECT(view), "wk-view-zoom-gesture");
	guint changed = g_signal_lookup("scale-changed", GTK_TYPE_GESTURE_ZOOM);
	if (!GTK_IS_GESTURE_ZOOM(zoom) ||
		!g_signal_handlers_disconnect_matched(zoom, G_SIGNAL_MATCH_ID | G_SIGNAL_MATCH_DATA, changed, 0, NULL, NULL, view)) {
		g_warning("WebKit's zoom gesture was not found: a pinch can magnify the page");
		return;
	}
	g_signal_connect(zoom, "scale-changed", G_CALLBACK(claim), NULL);
}

static void closed(GtkWidget *window, gpointer id) { wfClosed((uintptr_t)id); }

wf_window wf_open(uintptr_t id, const char *title, wf_look look, const char *origin, const char *boot_header, const char *boot, const char *script, const char *https_proxy, const char *extensions, const char *preview, const char *preview_key, const char *preview_script) {
	gpointer data = (gpointer)id;
	// A context of its own: other cookies, other processes.
	WebKitWebContext *context = webkit_web_context_new_ephemeral();
	webkit_web_context_set_sandbox_enabled(context, TRUE); // before any process starts
	g_signal_connect(context, "download-started", G_CALLBACK(no_download), data);
	if (extensions) {
		webkit_web_context_set_web_extensions_directory(context, extensions);
		webkit_web_context_add_path_to_sandbox(context, extensions, TRUE);
	}

	// A proxy of the desktop would get the page's secrets: GNOME's list of exceptions
	// has localhost, but not the names under it. So http, which is our own server
	// only, never uses one.
	WebKitNetworkProxySettings *proxy = webkit_network_proxy_settings_new(NULL, NULL);
	if (https_proxy)
		webkit_network_proxy_settings_add_proxy_for_scheme(proxy, "https", https_proxy);
	webkit_website_data_manager_set_network_proxy_settings(webkit_web_context_get_website_data_manager(context),
		https_proxy ? WEBKIT_NETWORK_PROXY_MODE_CUSTOM : WEBKIT_NETWORK_PROXY_MODE_NO_PROXY, https_proxy ? proxy : NULL);
	webkit_network_proxy_settings_free(proxy);

	WebKitUserContentManager *content = webkit_user_content_manager_new();
	WebKitUserScript *start = webkit_user_script_new(script, WEBKIT_USER_CONTENT_INJECT_TOP_FRAME, WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL);
	webkit_user_content_manager_add_script(content, start);
	webkit_user_script_unref(start);
	if (preview_script) {
		start = webkit_user_script_new(preview_script, WEBKIT_USER_CONTENT_INJECT_ALL_FRAMES, WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL);
		webkit_user_content_manager_add_script(content, start);
		webkit_user_script_unref(start);
	}

	WebKitSettings *settings = webkit_settings_new_with_settings(
		"enable-developer-extras", FALSE,
		"javascript-can-access-clipboard", FALSE,
		"javascript-can-open-windows-automatically", FALSE,
		"allow-file-access-from-file-urls", FALSE,
		"allow-universal-access-from-file-urls", FALSE,
		"disable-web-security", FALSE,
		"enable-media-stream", TRUE, // the camera: see permission
		NULL);

	wf_window out;
	out.view = WEBKIT_WEB_VIEW(g_object_new(WEBKIT_TYPE_WEB_VIEW, "web-context", context, "user-content-manager", content, "settings", settings, NULL));
	g_object_unref(settings);
	g_object_unref(content);
	g_object_unref(context);
	if (preview) {
		g_object_set_data_full(G_OBJECT(out.view), "wf-preview", g_strdup(preview), g_free);
		g_object_set_data_full(G_OBJECT(out.view), "wf-preview-key", g_strdup(preview_key), g_free);
		g_signal_connect(out.view, "authenticate", G_CALLBACK(sign_in), NULL);
	}
	g_signal_connect(out.view, "decide-policy", G_CALLBACK(decide), data);
	g_signal_connect(out.view, "create", G_CALLBACK(no_window), data);
	g_signal_connect(out.view, "notify::uri", G_CALLBACK(keep_uri), data);
	g_signal_connect(out.view, "load-changed", G_CALLBACK(load_changed), data);
	g_signal_connect(out.view, "load-failed", G_CALLBACK(load_failed), data);
	g_signal_connect(out.view, "web-process-terminated", G_CALLBACK(process_ended), data);
	g_signal_connect(out.view, "notify::is-web-process-responsive", G_CALLBACK(responsive), data);
	g_signal_connect(out.view, "permission-request", G_CALLBACK(permission), data);
	lock_zoom(out.view);

	out.window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
	gtk_window_set_title(GTK_WINDOW(out.window), title);
	gtk_window_set_default_size(GTK_WINDOW(out.window), look.w, look.h);
	if (look.min_w > 0 && look.min_h > 0)
		gtk_widget_set_size_request(GTK_WIDGET(out.view), look.min_w, look.min_h);
	if (look.placed && on_screen(look.x, look.y))
		gtk_window_move(GTK_WINDOW(out.window), look.x, look.y);
	if (look.maximized)
		gtk_window_maximize(GTK_WINDOW(out.window));
	gtk_window_set_focus_on_map(GTK_WINDOW(out.window), !look.background);
	gtk_container_add(GTK_CONTAINER(out.window), GTK_WIDGET(out.view));
	g_signal_connect(out.window, "destroy", G_CALLBACK(closed), data);
	g_signal_connect(out.window, "delete-event", G_CALLBACK(closing), data);
	g_signal_connect(out.window, "focus-in-event", G_CALLBACK(focus), data);
	g_signal_connect_after(out.window, "configure-event", G_CALLBACK(configured), data);
	g_signal_connect_after(out.window, "window-state-event", G_CALLBACK(configured), data);
	gtk_widget_show(GTK_WIDGET(out.view));
	if (!look.hidden)
		gtk_widget_show(out.window);

	WebKitURIRequest *request = webkit_uri_request_new(origin);
	soup_message_headers_replace(webkit_uri_request_get_http_headers(request), boot_header, boot);
	webkit_web_view_load_request(out.view, request);
	g_object_unref(request);
	return out;
}

void wf_eval(WebKitWebView *view, const char *script) {
	webkit_web_view_evaluate_javascript(view, script, -1, NULL, NULL, NULL, NULL, NULL);
}

static void ping_answered(GObject *view, GAsyncResult *result, gpointer id) {
	JSCValue *value = webkit_web_view_evaluate_javascript_finish(WEBKIT_WEB_VIEW(view), result, NULL);
	if (value)
		g_object_unref(value);
	wfRun((uintptr_t)id);
}

// wf_ping has wfRun called when the page ran a script, or failed to as its process is gone.
void wf_ping(WebKitWebView *view, uintptr_t id) {
	webkit_web_view_evaluate_javascript(view, "0", -1, NULL, NULL, NULL, ping_answered, (gpointer)id);
}

// wf_load loads the page again, in a new web process if there is none. Not with WebKit's
// reload: that repeats the first request with its header, whose value works only once.
// The cookie is what lets the page in now.
void wf_load(WebKitWebView *view) {
	const char *uri = g_object_get_data(G_OBJECT(view), "wf-uri");
	if (uri)
		webkit_web_view_load_uri(view, uri);
}

// keep_uri remembers where the page is: after a crash WebKit has forgotten.
static void keep_uri(WebKitWebView *view, GParamSpec *property, gpointer id) {
	const char *uri = webkit_web_view_get_uri(view);
	if (uri && *uri) {
		g_object_set_data_full(G_OBJECT(view), "wf-uri", g_strdup(uri), g_free);
		wfMovedTo((uintptr_t)id, (char *)uri);
	}
}

// wf_reload starts a new web process: the old one may hang.
void wf_reload(WebKitWebView *view) {
	webkit_web_view_terminate_web_process(view);
	wf_load(view);
}

void wf_close(GtkWidget *window) { gtk_widget_destroy(window); }

void wf_show(GtkWidget *window) {
	gtk_window_set_focus_on_map(GTK_WINDOW(window), TRUE);
	gtk_window_deiconify(GTK_WINDOW(window));
	gtk_widget_show(window);
	gtk_window_present_with_time(GTK_WINDOW(window), GDK_CURRENT_TIME);
}

static void path_picked(gpointer path, gpointer data) {
	wfPicked(path);
}

static GtkNativeDialog *picker; // NULL: nothing is chosen

static void picker_closed(GtkNativeDialog *dialog, int response, gpointer data) {
	picker = NULL;
	GSList *paths = response == GTK_RESPONSE_ACCEPT ? gtk_file_chooser_get_filenames(GTK_FILE_CHOOSER(dialog)) : NULL;
	g_slist_foreach(paths, path_picked, NULL);
	g_slist_free_full(paths, g_free);
	wfPicked(NULL);
	g_object_unref(dialog);
}

// wf_pick asks for one folder, or for any number of files.
void wf_pick(const char *title, int folder) {
	GtkFileChooserNative *dialog = gtk_file_chooser_native_new(title, NULL,
		folder ? GTK_FILE_CHOOSER_ACTION_SELECT_FOLDER : GTK_FILE_CHOOSER_ACTION_OPEN, NULL, NULL);
	gtk_file_chooser_set_select_multiple(GTK_FILE_CHOOSER(dialog), !folder);
	g_signal_connect(dialog, "response", G_CALLBACK(picker_closed), NULL);
	picker = GTK_NATIVE_DIALOG(dialog);
	gtk_native_dialog_show(picker);
}

// wf_unpick closes the dialog as if the user had chosen nothing.
void wf_unpick(void) {
	if (!picker)
		return;
	gtk_native_dialog_hide(picker);
	picker_closed(picker, GTK_RESPONSE_CANCEL, NULL);
}

// wf_status: 1 visible, 2 minimised, 4 with the keyboard.
int wf_status(GtkWidget *window) {
	GdkWindow *surface = gtk_widget_get_window(window);
	int minimised = surface && (gdk_window_get_state(surface) & GDK_WINDOW_STATE_ICONIFIED);
	return (gtk_widget_get_visible(window) ? 1 : 0) | (minimised ? 2 : 0) | (gtk_window_is_active(GTK_WINDOW(window)) ? 4 : 0);
}
