// SPDX-License-Identifier: Apache-2.0
#ifndef WORKFORT_ATK_KEY_LISTENER_GUARD_H
#define WORKFORT_ATK_KEY_LISTENER_GUARD_H

#include <glib.h>

#define WORKFORT_ATK_GUARD_INSTALLED 1
#define WORKFORT_ATK_GUARD_DISABLED 0
#define WORKFORT_ATK_GUARD_NO_GTK (-1)
#define WORKFORT_ATK_GUARD_NO_VFUNCS (-2)

/* Call on the main thread before the GTK main loop runs (calls gtk_init_check).
 * Idempotent. Returns one of the WORKFORT_ATK_GUARD_* codes. */
int workfort_atk_guard_install (void);

/* Test hooks. */
guint workfort_atk_guard_dispatch_depth (void);
guint workfort_atk_guard_pending_removals (void);

#endif
