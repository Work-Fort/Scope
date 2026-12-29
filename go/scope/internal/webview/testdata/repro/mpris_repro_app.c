// SPDX-License-Identifier: Apache-2.0
// MPRIS repro (#scope#937): a WebKitGTK window whose page shows an <audio>
// player, registers navigator.mediaSession handlers, plays and pauses it,
// swaps the player out (a channel switch) and shows a <video>. All the while
// it lists the session bus names the UI process can see and reports any
// org.mpris.MediaPlayer2.* name.
//
//   mpris_repro_app <clip.ogg> [extension-dir]
//
// With extension-dir, WebKit loads the web process extensions there (what
// WorkFort Desktop does). WORKFORT_REPRO_MEDIA_SESSION=1 turns on WebKit's
// MediaSession feature, as Scope did before the fix.
// Prints "MPRIS <name>" for each MPRIS name seen, "UI-BUS ok <n> names" when
// the UI process reached the session bus, "PAGE <title>" for each step the
// page reports, and "DONE <n> mpris-names" at the end (run-mpris-repro.sh).
#include <gtk/gtk.h>
#include <webkit2/webkit2.h>
#include <stdio.h>
#include <string.h>

static GHashTable *seen;
static int ticks;
static int ui_bus_ok;

static void
list_names (void)
{
  GError *error = NULL;
  GDBusConnection *bus = g_bus_get_sync (G_BUS_TYPE_SESSION, NULL, &error);
  if (!bus) {
    printf ("UI-BUS error %s\n", error->message);
    g_clear_error (&error);
    return;
  }
  GVariant *r = g_dbus_connection_call_sync (bus, "org.freedesktop.DBus", "/org/freedesktop/DBus",
      "org.freedesktop.DBus", "ListNames", NULL, G_VARIANT_TYPE ("(as)"), G_DBUS_CALL_FLAGS_NONE, 2000, NULL, &error);
  if (!r) {
    printf ("UI-BUS error %s\n", error->message);
    g_clear_error (&error);
    return;
  }
  GVariantIter *it;
  const char *name;
  int n = 0;
  g_variant_get (r, "(as)", &it);
  while (g_variant_iter_next (it, "&s", &name)) {
    n++;
    if (g_str_has_prefix (name, "org.mpris.MediaPlayer2.") && !g_hash_table_contains (seen, name)) {
      g_hash_table_add (seen, g_strdup (name));
      printf ("MPRIS %s\n", name);
    }
  }
  g_variant_iter_free (it);
  g_variant_unref (r);
  if (!ui_bus_ok)
    printf ("UI-BUS ok %d names\n", n);
  ui_bus_ok = 1;
  fflush (stdout);
}

static void
run_js (WebKitWebView *view, const char *js)
{
  webkit_web_view_evaluate_javascript (view, js, -1, NULL, NULL, NULL, NULL, NULL);
}

static void
on_title (WebKitWebView *view, GParamSpec *p, gpointer d)
{
  (void) p; (void) d;
  const char *t = webkit_web_view_get_title (view);
  if (t && *t) {
    printf ("PAGE %s\n", t);
    fflush (stdout);
  }
}

static gboolean
tick (gpointer d)
{
  WebKitWebView *view = d;
  ticks++;
  list_names ();
  // Every 500 ms: 2 s idle with an unplayed player, play, pause, swap the
  // player out (channel switch), show a <video>, stop, then quit.
  switch (ticks) {
  case 4: run_js (view, "document.title='play:'+document.querySelector('audio').paused;document.querySelector('audio').play().then(()=>document.title='playing',e=>document.title='play-error '+e)"); break;
  case 8: run_js (view, "document.querySelector('audio').pause();document.title='paused'"); break;
  case 10: run_js (view, "swapPlayer()"); break;
  case 14: run_js (view, "showVideo()"); break;
  case 18: run_js (view, "document.querySelectorAll('audio,video').forEach(m=>m.pause());document.title='stopped'"); break;
  case 22: gtk_main_quit (); return G_SOURCE_REMOVE;
  }
  return G_SOURCE_CONTINUE;
}

int
main (int argc, char **argv)
{
  if (argc < 2) {
    fprintf (stderr, "usage: %s <clip.ogg> [extension-dir]\n", argv[0]);
    return 2;
  }
  setvbuf (stdout, NULL, _IOLBF, 0);
  gtk_init (&argc, &argv);
  seen = g_hash_table_new_full (g_str_hash, g_str_equal, g_free, NULL);

  WebKitWebContext *ctx = webkit_web_context_new ();
  if (argc > 2)
    webkit_web_context_set_web_extensions_directory (ctx, argv[2]);
  WebKitWebView *view = WEBKIT_WEB_VIEW (g_object_new (WEBKIT_TYPE_WEB_VIEW, "web-context", ctx, NULL));

  const char *ms = g_getenv ("WORKFORT_REPRO_MEDIA_SESSION");
  if (ms && ms[0] == '1') {
    WebKitSettings *s = webkit_web_view_get_settings (view);
    WebKitFeatureList *all = webkit_settings_get_all_features ();
    for (gsize i = 0; i < webkit_feature_list_get_length (all); i++) {
      WebKitFeature *f = webkit_feature_list_get (all, i);
      if (!strcmp (webkit_feature_get_identifier (f), "MediaSession"))
        webkit_settings_set_feature_enabled (s, f, TRUE);
    }
    webkit_feature_list_unref (all);
  }

  GtkWidget *win = gtk_window_new (GTK_WINDOW_TOPLEVEL);
  gtk_window_set_default_size (GTK_WINDOW (win), 640, 480);
  gtk_container_add (GTK_CONTAINER (win), GTK_WIDGET (view));
  gtk_widget_show_all (win);
  g_signal_connect (view, "notify::title", G_CALLBACK (on_title), NULL);

  char *uri = g_filename_to_uri (argv[1], NULL, NULL);
  char *html = g_strdup_printf (
      "<!doctype html><title>loaded</title><body>"
      "<audio controls src='%s'></audio><div id=v></div><script>"
      "if (navigator.mediaSession) { for (const a of ['play','pause','stop'])"
      "  try { navigator.mediaSession.setActionHandler(a, () => {}); } catch (e) {}"
      "  navigator.mediaSession.playbackState = 'paused'; }"
      "function swapPlayer(){const a=document.querySelector('audio');const b=a.cloneNode();a.remove();"
      "  document.body.prepend(b);document.title='swapped';}"
      "function showVideo(){const v=document.createElement('video');v.controls=true;v.src='%s';"
      "  document.getElementById('v').append(v);v.play().then(()=>document.title='video-playing',"
      "  e=>document.title='video-error '+e);}"
      "document.title='mediaSession:'+!!navigator.mediaSession;"
      "</script>", uri, uri);
  webkit_web_view_load_html (view, html, "file:///");
  g_timeout_add (500, tick, view);
  gtk_main ();
  printf ("DONE %u mpris-names\n", g_hash_table_size (seen));
  g_free (html);
  g_free (uri);
  return 0;
}
