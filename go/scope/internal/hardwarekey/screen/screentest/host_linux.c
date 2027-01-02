// SPDX-License-Identifier: Apache-2.0
//go:build desktop && !android

#include <gtk/gtk.h>

#include "screentest.h"

struct request {
	const char *window, *text;
	int what, number, result, done;
	GMutex mutex;
	GCond cond;
};

// find returns the first widget of this type below w, with this text if there is one.
static GtkWidget *find(GtkWidget *w, GType type, const char *text) {
	if (G_TYPE_CHECK_INSTANCE_TYPE(w, type)) {
		const char *own = GTK_IS_BUTTON(w) ? gtk_button_get_label(GTK_BUTTON(w)) : GTK_IS_LABEL(w) ? gtk_label_get_text(GTK_LABEL(w)) : NULL;
		if (text == NULL || g_strcmp0(own, text) == 0)
			return w;
	}
	if (!GTK_IS_CONTAINER(w))
		return NULL;
	GtkWidget *found = NULL;
	GList *children = gtk_container_get_children(GTK_CONTAINER(w));
	for (GList *c = children; c != NULL && found == NULL; c = c->next)
		found = find(c->data, type, text);
	g_list_free(children);
	return found;
}

static int save(GtkWidget *w, const char *file) {
	GtkAllocation a;
	gtk_widget_get_allocation(w, &a);
	cairo_surface_t *s = cairo_image_surface_create(CAIRO_FORMAT_RGB24, a.width, a.height);
	cairo_t *c = cairo_create(s);
	gtk_widget_draw(w, c);
	cairo_destroy(c);
	int ok = cairo_surface_write_to_png(s, file) == CAIRO_STATUS_SUCCESS;
	cairo_surface_destroy(s);
	return ok;
}

static int use(struct request *r) {
	GtkWidget *w = NULL, *x = NULL;
	GList *all = gtk_window_list_toplevels();
	for (GList *l = all; l != NULL; l = l->next)
		if (gtk_widget_get_visible(l->data) && g_strcmp0(gtk_window_get_title(l->data), r->window) == 0)
			w = l->data;
	g_list_free(all);
	if (w == NULL)
		return 0;
	switch (r->what) {
	case IS_OPEN:
		return 1;
	case SHOWS:
		return find(w, GTK_TYPE_LABEL, r->text) != NULL;
	case IS_ENABLED:
		x = find(w, GTK_TYPE_BUTTON, r->text);
		return x != NULL && gtk_widget_is_sensitive(x);
	case CLICK:
		if ((x = find(w, GTK_TYPE_BUTTON, r->text)) != NULL)
			gtk_button_clicked(GTK_BUTTON(x));
		return x != NULL;
	case TYPE_PIN:
		if ((x = find(w, GTK_TYPE_ENTRY, NULL)) != NULL)
			gtk_entry_set_text(GTK_ENTRY(x), r->text);
		return x != NULL;
	case CHOOSE:
		if ((x = find(w, GTK_TYPE_COMBO_BOX, NULL)) != NULL)
			gtk_combo_box_set_active(GTK_COMBO_BOX(x), r->number);
		return x != NULL;
	case CLOSE_WINDOW:
		gtk_window_close(GTK_WINDOW(w));
		return 1;
	case IS_WORKING:
		return find(w, GTK_TYPE_PROGRESS_BAR, NULL) != NULL;
	case SAVE:
		return save(w, r->text);
	}
	return 0;
}

static gboolean on_main(gpointer data) {
	struct request *r = data;
	int result = use(r);
	g_mutex_lock(&r->mutex);
	r->result = result;
	r->done = 1;
	g_cond_signal(&r->cond);
	g_mutex_unlock(&r->mutex);
	return G_SOURCE_REMOVE;
}

int hkt_do(const char *window, int what, const char *text, int number) {
	struct request r = {.window = window, .text = text, .what = what, .number = number};
	g_mutex_init(&r.mutex);
	g_cond_init(&r.cond);
	// After drawing, so that a picture shows the latest state.
	g_idle_add_full(G_PRIORITY_LOW, on_main, &r, NULL);
	g_mutex_lock(&r.mutex);
	while (!r.done)
		g_cond_wait(&r.cond, &r.mutex);
	g_mutex_unlock(&r.mutex);
	g_mutex_clear(&r.mutex);
	g_cond_clear(&r.cond);
	return r.result;
}

int hkt_run(void) {
	if (!gtk_init_check(NULL, NULL))
		return 0;
	gtk_main();
	return 1;
}

static gboolean quit(gpointer unused) {
	gtk_main_quit();
	return G_SOURCE_REMOVE;
}

void hkt_quit(void) { g_idle_add(quit, NULL); }
