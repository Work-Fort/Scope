// SPDX-License-Identifier: Apache-2.0
//
// Deterministic test for the ATK key-listener guard. Drives GTK's real
// _gtk_accessibility_key_snooper through gtk_main_do_event() with listeners
// that remove themselves (and each other) mid-dispatch, the pattern the AT-SPI
// bridge hits when its last client disconnects inside send_and_allow_reentry.
//
// Needs a display (run under Xvfb). Usage:
//   atk_guard_test            # guard installed: must pass
//   atk_guard_test --no-guard # GTK unguarded: use-after-free (crashes with
//                             # MALLOC_PERTURB_ / reported by valgrind)

#include <atk/atk.h>
#include <gtk/gtk.h>
#include <string.h>

#include "../atk_key_listener_guard.h"

static guint id_self, id_other, id_victim, id_nested;
static int calls_self, calls_other, calls_victim, calls_nested;
static GtkWidget *window;
static int nested_left;

static void dispatch_key (void);

/* Removes itself while GTK is walking the listener list. */
static gint
listener_self (AtkKeyEventStruct *ev, gpointer data)
{
  (void) ev; (void) data;
  calls_self++;
  atk_remove_key_event_listener (id_self);
  return FALSE;
}

/* Removes the listener that comes after it (must not be called afterwards). */
static gint
listener_other (AtkKeyEventStruct *ev, gpointer data)
{
  (void) ev; (void) data;
  calls_other++;
  atk_remove_key_event_listener (id_victim);
  return FALSE;
}

static gint
listener_victim (AtkKeyEventStruct *ev, gpointer data)
{
  (void) ev; (void) data;
  calls_victim++;
  return FALSE;
}

/* Re-enters the snooper (nested dispatch) and removes itself from inside. */
static gint
listener_nested (AtkKeyEventStruct *ev, gpointer data)
{
  (void) ev; (void) data;
  calls_nested++;
  if (nested_left-- > 0)
    {
      dispatch_key ();
      atk_remove_key_event_listener (id_nested);
    }
  return FALSE;
}

static void
dispatch_key (void)
{
  GdkEvent *ev = gdk_event_new (GDK_KEY_PRESS);
  GdkWindow *win = gtk_widget_get_window (window);
  GdkSeat *seat = gdk_display_get_default_seat (gdk_display_get_default ());

  ev->key.window = g_object_ref (win);
  ev->key.send_event = TRUE;
  ev->key.time = GDK_CURRENT_TIME;
  ev->key.keyval = GDK_KEY_a;
  ev->key.string = g_strdup ("a");
  ev->key.length = 1;
  gdk_event_set_device (ev, gdk_seat_get_keyboard (seat));
  gtk_main_do_event (ev);
  gdk_event_free (ev);
}

static void
drain (void)
{
  while (g_main_context_iteration (NULL, FALSE))
    ;
}

#define CHECK(cond)                                                     \
  do {                                                                  \
    if (!(cond)) {                                                      \
      g_printerr ("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);       \
      return 1;                                                         \
    }                                                                   \
  } while (0)

int
main (int argc, char **argv)
{
  gboolean guard = !(argc > 1 && strcmp (argv[1], "--no-guard") == 0);
  int rounds = 200;

  if (guard)
    CHECK (workfort_atk_guard_install () == WORKFORT_ATK_GUARD_INSTALLED);
  else
    CHECK (gtk_init_check (NULL, NULL));

  window = gtk_window_new (GTK_WINDOW_TOPLEVEL);
  gtk_widget_show_all (window);
  drain ();

  for (int r = 0; r < rounds; r++)
    {
      calls_self = calls_other = calls_victim = calls_nested = 0;
      nested_left = 1;

      id_self = atk_add_key_event_listener (listener_self, NULL);
      id_other = atk_add_key_event_listener (listener_other, NULL);
      id_victim = atk_add_key_event_listener (listener_victim, NULL);
      id_nested = atk_add_key_event_listener (listener_nested, NULL);
      CHECK (id_self && id_other && id_victim && id_nested);

      dispatch_key ();
      if (guard)
        {
          CHECK (workfort_atk_guard_dispatch_depth () == 0);
          CHECK (workfort_atk_guard_pending_removals () == 3);
        }
      drain ();
      if (guard)
        CHECK (workfort_atk_guard_pending_removals () == 0);

      /* Removed listeners are never called after removal. */
      CHECK (calls_self == 1);
      CHECK (calls_victim == 0);
      CHECK (calls_nested == 2);

      dispatch_key ();
      CHECK (calls_self == 1);
      CHECK (calls_victim == 0);
      CHECK (calls_other == 3);

      atk_remove_key_event_listener (id_other);
      dispatch_key ();
      CHECK (calls_other == 3);
    }

  g_print ("ok: %d rounds (%s)\n", rounds, guard ? "guard" : "no guard");
  return 0;
}
