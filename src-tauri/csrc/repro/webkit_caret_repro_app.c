// SPDX-License-Identifier: Apache-2.0
// WebKitGTK AT-SPI caret crash repro (#scope#1648): loads each case below in a
// new webview, runs its steps and prints "CRASH <case>" when the web process
// ends or "ok <case>" when the page finishes. Only crashes while an AT-SPI
// client listens for caret events (atspi_caret_listener.c); see
// run-webkit-caret-repro.sh.
//
//   webkit_caret_repro_app [extension-dir]
#include <gtk/gtk.h>
#include <webkit2/webkit2.h>
#include <stdio.h>

typedef struct { const char *name, *body, *steps; } Case;

// Steps run in an async function: e is #e (focused), wait(ms), edit(command,
// text) is execCommand (what typing does), select(node) selects its contents.
// \u2019 is a right single quote: any character outside Latin-1 will do.
static const Case cases[] = {
  // A user edit, the app writes a draft ending in a newline, then Control+Z.
  { "textarea-draft-undo", "<textarea id=e></textarea>",
    "for (const c of 'a\\u2019') edit('insertText', c); edit('insertLineBreak'); edit('insertText', 'b');"
    "e.value = '\\u2019\\n'; await wait(60); for (let i = 0; i < 6; i++) { edit('undo'); await wait(45); }" },
  { "textarea-draft-undo-latin1", "<textarea id=e></textarea>",
    "for (const c of 'ab') edit('insertText', c); edit('insertLineBreak'); edit('insertText', 'b');"
    "e.value = 'c\\n'; await wait(60); for (let i = 0; i < 6; i++) { edit('undo'); await wait(45); }" },
  { "textarea-native-draft-undo", "<textarea id=e></textarea>",
    "for (const c of 'a\\u2019') edit('insertText', c); edit('insertLineBreak'); edit('insertText', 'b');"
    "e.select(); edit('insertText', '\\u2019\\n'); await wait(60);"
    "for (let i = 0; i < 6; i++) { edit('undo'); await wait(45); }" },
  { "textarea-clear", "<textarea id=e></textarea>",
    "edit('insertText', 'hello \\u2019 you'); await wait(60); e.value = ''; await wait(60); e.value = '\\u2019'" },
  // Selecting an element with role=img whose own text isn't Latin-1.
  { "select-role-img", "<div id=e tabindex=0></div><p><span role=img aria-label=Starred>\xe2\x98\x85</span></p>",
    "select(document.querySelector('p'))" },
  { "select-hidden-star", "<div id=e tabindex=0></div><p><span aria-hidden=true>\xe2\x98\x85</span></p>",
    "select(document.querySelector('p'))" },
  // The caret after an image in an editable element.
  { "editable-img", "<div id=e contenteditable>a\xe2\x80\x99<img width=9 height=9></div>",
    "select(e); getSelection().collapseToEnd()" },
  { "editable-img-latin1", "<div id=e contenteditable>ab<img width=9 height=9></div>",
    "select(e); getSelection().collapseToEnd()" },
};

static int current = -1;
static guint timeout;
static GtkWidget *window, *view;
static const char *extensions;
static void next (void);

static gboolean next_idle (gpointer d) { (void) d; next (); return G_SOURCE_REMOVE; }

static void
finish (const char *result)
{
  printf ("%s %s\n", result, cases[current].name);
  g_signal_handlers_disconnect_matched (view, G_SIGNAL_MATCH_DATA, 0, 0, NULL, NULL, &current);
  g_idle_add (next_idle, NULL);
}

static gboolean on_timeout (gpointer d) { (void) d; timeout = 0; finish ("TIMEOUT"); return G_SOURCE_REMOVE; }

static void
on_title (WebKitWebView *v, GParamSpec *p, gpointer d)
{
  (void) p; (void) d;
  if (g_strcmp0 (webkit_web_view_get_title (v), "done") == 0)
    finish ("ok");
}

static void
on_terminated (WebKitWebView *v, WebKitWebProcessTerminationReason r, gpointer d)
{
  (void) v; (void) r; (void) d;
  finish ("CRASH");
}

static void
next (void)
{
  if (timeout)
    g_source_remove (timeout);
  timeout = 0;
  if (view)
    gtk_widget_destroy (view);
  view = NULL;
  if (++current >= (int) G_N_ELEMENTS (cases)) {
    gtk_main_quit ();
    return;
  }
  // A context, and so a web process, of its own for each case.
  WebKitWebContext *context = webkit_web_context_new ();
  if (extensions)
    webkit_web_context_set_web_extensions_directory (context, extensions);
  view = GTK_WIDGET (g_object_new (WEBKIT_TYPE_WEB_VIEW, "web-context", context, NULL));
  g_object_unref (context);
  gtk_container_add (GTK_CONTAINER (window), view);
  gtk_widget_show (view);
  gtk_widget_grab_focus (view);
  g_signal_connect (view, "notify::title", G_CALLBACK (on_title), &current);
  g_signal_connect (view, "web-process-terminated", G_CALLBACK (on_terminated), &current);
  // Two rounds, 600 ms after load: WebKit only sends events once it knows
  // that a client listens.
  char *html = g_strdup_printf (
      "<!doctype html><meta charset=utf-8><title>run</title><body>%s<script>"
      "const e = document.querySelector('#e'), wait = ms => new Promise(r => setTimeout(r, ms)),"
      "edit = (c, v) => document.execCommand(c, false, v),"
      "select = n => getSelection().selectAllChildren(n);"
      "(async () => { await wait(600); e.focus(); await wait(60);"
      "for (let round = 0; round < 2; round++) { e.blur(); await wait(90); e.focus(); await wait(90);"
      "%s; await wait(120); } document.title = 'done'; })()</script>",
      cases[current].body, cases[current].steps);
  webkit_web_view_load_html (WEBKIT_WEB_VIEW (view), html, "http://localhost/");
  g_free (html);
  timeout = g_timeout_add_seconds (8, on_timeout, NULL);
}

int
main (int argc, char **argv)
{
  setvbuf (stdout, NULL, _IOLBF, 0);
  gtk_init (&argc, &argv);
  if (argc > 1)
    extensions = argv[1];
  window = gtk_window_new (GTK_WINDOW_TOPLEVEL);
  gtk_window_set_default_size (GTK_WINDOW (window), 640, 480);
  gtk_widget_show (window);
  next ();
  gtk_main ();
  return 0;
}
