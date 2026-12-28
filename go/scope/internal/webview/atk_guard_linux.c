//go:build desktop

// SPDX-License-Identifier: Apache-2.0
//
// Removal-safe ATK key-event listeners for GTK3 (Linux desktop only).
//
// GTK3's _gtk_accessibility_key_snooper() walks its static key_listener_list
// and calls each listener with no protection against the list changing under
// it. The AT-SPI bridge's key listener forwards the event to the registry with
// send_and_allow_reentry(), which spins a nested main loop. If an AT-SPI client
// disconnects during that loop (for example a short-lived Atspi.init() helper),
// the bridge drops its last client and calls atk_remove_key_event_listener()
// for the listener that is running right now. GTK frees that list node, and
// the snooper's `l = l->next` then reads freed memory (SIGSEGV).
//
// This guard wraps the AtkUtilClass add/remove_key_event_listener vfuncs that
// GTK installs:
//
//   * add: registers a trampoline with GTK in place of the caller's listener.
//     The trampoline tracks the dispatch depth (nested loops can re-enter the
//     snooper) around the call to the real listener. The id GTK returns is
//     handed back unchanged, so ids stay compatible with callers.
//   * remove: while any trampoline is running (depth > 0) the id is queued and
//     the listener is muted (the trampoline skips it from then on); otherwise
//     it is removed at once. The queue is drained from an idle source that is
//     only armed when the depth is back to zero, so GTK's list never loses a
//     node while its snooper loop is walking it, nested loops included.
//
// Everything runs on the GTK main thread; calls from other threads are passed
// straight through with a critical warning.
//
// Kill switches: NO_AT_BRIDGE=1 (GTK native, disables the AT-SPI bridge) and
// WORKFORT_DISABLE_ATK_GUARD=1 (skips this guard, for A/B reproduction).

#include <atk/atk.h>
#include <glib.h>
#include <gtk/gtk.h>

#include "atk_key_listener_guard.h"

typedef struct {
  AtkKeySnoopFunc func;
  gpointer data;
  guint id;
  gboolean removed;
} GuardListener;

static guint (*orig_add) (AtkKeySnoopFunc listener, gpointer data);
static void (*orig_remove) (guint listener_id);

static GHashTable *listeners; /* id -> GuardListener* */
static GArray *pending;       /* ids whose removal is deferred */
static guint depth;
static guint drain_source;
static GThread *owner;
static gboolean installed;

static gboolean
on_owner_thread (void)
{
  return g_thread_self () == owner;
}

static void
free_listener (GuardListener *gl)
{
  g_hash_table_remove (listeners, GUINT_TO_POINTER (gl->id));
  g_free (gl);
}

static gboolean
drain_pending (gpointer unused)
{
  (void) unused;

  drain_source = 0;

  /* A nested main loop on the default context may run us while a listener is
   * still being dispatched; the outermost trampoline re-arms us on exit. */
  if (depth > 0)
    return G_SOURCE_REMOVE;

  while (pending->len > 0)
    {
      guint id = g_array_index (pending, guint, pending->len - 1);
      GuardListener *gl;

      g_array_remove_index (pending, pending->len - 1);
      gl = g_hash_table_lookup (listeners, GUINT_TO_POINTER (id));
      orig_remove (id);
      if (gl)
        free_listener (gl);
    }

  return G_SOURCE_REMOVE;
}

static void
schedule_drain (void)
{
  if (drain_source == 0)
    drain_source = g_idle_add_full (G_PRIORITY_HIGH_IDLE, drain_pending, NULL, NULL);
}

static gint
trampoline (AtkKeyEventStruct *event, gpointer user_data)
{
  GuardListener *gl = user_data;
  gint ret;

  if (gl->removed)
    return FALSE;

  depth++;
  ret = gl->func (event, gl->data);
  depth--;

  /* gl stays valid here: it is only freed by drain_pending at depth 0. */
  if (depth == 0 && pending->len > 0)
    schedule_drain ();

  return ret;
}

static guint
guard_add (AtkKeySnoopFunc listener, gpointer data)
{
  GuardListener *gl;
  guint id;

  if (!on_owner_thread ())
    {
      g_critical ("workfort: atk_add_key_event_listener called off the GTK main thread");
      return orig_add (listener, data);
    }

  gl = g_new0 (GuardListener, 1);
  gl->func = listener;
  gl->data = data;

  id = orig_add (trampoline, gl);
  if (id == 0)
    {
      g_free (gl);
      return 0;
    }

  gl->id = id;
  g_hash_table_insert (listeners, GUINT_TO_POINTER (id), gl);
  return id;
}

static void
guard_remove (guint listener_id)
{
  GuardListener *gl;

  if (!on_owner_thread ())
    {
      g_critical ("workfort: atk_remove_key_event_listener called off the GTK main thread");
      orig_remove (listener_id);
      return;
    }

  gl = g_hash_table_lookup (listeners, GUINT_TO_POINTER (listener_id));
  if (gl == NULL)
    {
      /* Not ours (registered before the guard); a dispatching node is always
       * one of ours, so removing another node does not break the walk. */
      orig_remove (listener_id);
      return;
    }

  if (gl->removed)
    return;

  if (depth > 0)
    {
      gl->removed = TRUE;
      g_array_append_val (pending, listener_id);
      return;
    }

  orig_remove (listener_id);
  free_listener (gl);
}

int
workfort_atk_guard_install (void)
{
  AtkUtilClass *klass;
  const char *disable;

  if (installed)
    return WORKFORT_ATK_GUARD_INSTALLED;

  disable = g_getenv ("WORKFORT_DISABLE_ATK_GUARD");
  if (disable && g_strcmp0 (disable, "0") != 0 && disable[0] != '\0')
    return WORKFORT_ATK_GUARD_DISABLED;

  /* gtk_init installs GTK's AtkUtil vfuncs (_gtk_accessibility_init); without
   * a display there is no snooper to guard and the app cannot start anyway. */
  if (!gtk_init_check (NULL, NULL))
    return WORKFORT_ATK_GUARD_NO_GTK;

  /* Keep the class referenced for the life of the process. */
  klass = ATK_UTIL_CLASS (g_type_class_ref (ATK_TYPE_UTIL));
  if (klass->add_key_event_listener == NULL || klass->remove_key_event_listener == NULL)
    return WORKFORT_ATK_GUARD_NO_VFUNCS;

  owner = g_thread_self ();
  listeners = g_hash_table_new (g_direct_hash, g_direct_equal);
  pending = g_array_new (FALSE, FALSE, sizeof (guint));

  orig_add = klass->add_key_event_listener;
  orig_remove = klass->remove_key_event_listener;
  klass->add_key_event_listener = guard_add;
  klass->remove_key_event_listener = guard_remove;

  installed = TRUE;
  return WORKFORT_ATK_GUARD_INSTALLED;
}

guint
workfort_atk_guard_dispatch_depth (void)
{
  return depth;
}

guint
workfort_atk_guard_pending_removals (void)
{
  return pending ? pending->len : 0;
}
