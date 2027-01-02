// SPDX-License-Identifier: Apache-2.0
//go:build desktop && !android

#include <gtk/gtk.h>
#include <string.h>

#include "_cgo_export.h"

enum {
	OTHER_KEY = 1, // a response: another key was chosen in the list
	PAUSE = 1000,  // ms. A click or key press meant for something else can't agree this soon.
	WIDTH = 560,
	APART = 16,
	MAX_DETAILS = 480, // so that the whole window fits on a screen with 768 lines
	BRIEF_DETAILS = 260,
};

struct hk_review {
	uintptr_t id;
	char *title, *agree, *intro, *key_label, *pin_label, *pin_hint;
	int brief;
	GPtrArray *names, *values, *keys;
	GArray *codes, *aparts; // of each line: whether its value is monospaced, and whether it has more space above
	int key, asks_pin, front;
	// Once it is shown.
	GtkWidget *dialog, *list, *pin;
	gboolean ready, answered;
	guint timer;
};

hk_review *hk_review_new(const char *title, const char *agree, int brief, const char *intro, const char *key_label, const char *pin_label, const char *pin_hint) {
	hk_review *r = g_new0(hk_review, 1);
	r->title = g_strdup(title);
	r->agree = g_strdup(agree);
	r->brief = brief;
	r->intro = g_strdup(intro);
	r->key_label = g_strdup(key_label);
	r->pin_label = g_strdup(pin_label);
	r->pin_hint = g_strdup(pin_hint);
	r->names = g_ptr_array_new_with_free_func(g_free);
	r->values = g_ptr_array_new_with_free_func(g_free);
	r->keys = g_ptr_array_new_with_free_func(g_free);
	r->codes = g_array_new(FALSE, FALSE, sizeof(int));
	r->aparts = g_array_new(FALSE, FALSE, sizeof(int));
	return r;
}

void hk_review_line(hk_review *r, const char *name, const char *value, int code, int apart) {
	g_ptr_array_add(r->names, g_strdup(name));
	g_ptr_array_add(r->values, g_strdup(value));
	g_array_append_val(r->codes, code);
	g_array_append_val(r->aparts, apart);
}

void hk_review_key(hk_review *r, const char *label) { g_ptr_array_add(r->keys, g_strdup(label)); }

static gboolean end_review(gpointer data) {
	hk_review *r = data;
	if (r->timer != 0)
		g_source_remove(r->timer);
	gtk_widget_destroy(r->dialog);
	g_ptr_array_unref(r->names);
	g_ptr_array_unref(r->values);
	g_ptr_array_unref(r->keys);
	g_array_unref(r->codes);
	g_array_unref(r->aparts);
	g_free(r->title);
	g_free(r->agree);
	g_free(r->intro);
	g_free(r->key_label);
	g_free(r->pin_label);
	g_free(r->pin_hint);
	g_free(r);
	return G_SOURCE_REMOVE;
}

static GtkWidget *label(const char *text) {
	// gtk_label_new takes plain text: markup in a request stays visible as such.
	GtkWidget *l = gtk_label_new(text);
	gtk_widget_set_halign(l, GTK_ALIGN_START);
	gtk_label_set_xalign(GTK_LABEL(l), 0);
	gtk_label_set_line_wrap(GTK_LABEL(l), TRUE);
	gtk_label_set_line_wrap_mode(GTK_LABEL(l), PANGO_WRAP_WORD_CHAR);
	gtk_label_set_max_width_chars(GTK_LABEL(l), 60);
	// A hyphen at a line's end would look like a part of the fingerprint.
	PangoAttrList *attributes = pango_attr_list_new();
	pango_attr_list_insert(attributes, pango_attr_insert_hyphens_new(FALSE));
	gtk_label_set_attributes(GTK_LABEL(l), attributes);
	pango_attr_list_unref(attributes);
	return l;
}

static GtkWidget *grid(void) {
	GtkWidget *g = gtk_grid_new();
	gtk_grid_set_row_spacing(GTK_GRID(g), 8);
	gtk_grid_set_column_spacing(GTK_GRID(g), 16);
	g_object_set(g, "margin", 16, NULL);
	return g;
}

// attach adds a row. names keeps the first columns of both grids equally wide.
static void attach(GtkWidget *grid, GtkSizeGroup *names, int row, const char *name, GtkWidget *value) {
	GtkWidget *l = label(name);
	gtk_widget_set_valign(l, GTK_IS_LABEL(value) ? GTK_ALIGN_START : GTK_ALIGN_CENTER);
	gtk_style_context_add_class(gtk_widget_get_style_context(l), "dim-label");
	gtk_size_group_add_widget(names, l);
	gtk_grid_attach(GTK_GRID(grid), l, 0, row, 1, 1);
	gtk_grid_attach(GTK_GRID(grid), value, 1, row, 1, 1);
}

static gboolean agreeable(hk_review *r) {
	return r->ready && (r->pin == NULL || gtk_entry_get_text_length(GTK_ENTRY(r->pin)) > 0);
}

static void update(GtkWidget *entry, gpointer data) {
	hk_review *r = data;
	gtk_dialog_set_response_sensitive(GTK_DIALOG(r->dialog), GTK_RESPONSE_ACCEPT, agreeable(r));
}

static gboolean pause_is_over(gpointer data) {
	hk_review *r = data;
	r->timer = 0;
	r->ready = TRUE;
	update(NULL, r);
	return G_SOURCE_REMOVE;
}

static void other_key(GtkComboBox *list, gpointer data) { gtk_dialog_response(GTK_DIALOG(((hk_review *)data)->dialog), OTHER_KEY); }

static void on_review(GtkDialog *dialog, int response, gpointer data) {
	hk_review *r = data;
	if (r->answered || (response == GTK_RESPONSE_ACCEPT && !agreeable(r)))
		return;
	r->answered = TRUE;
	int key = r->list == NULL ? -1 : gtk_combo_box_get_active(GTK_COMBO_BOX(r->list));
	const char *pin = r->pin == NULL ? "" : gtk_entry_get_text(GTK_ENTRY(r->pin));
	if (response == GTK_RESPONSE_ACCEPT)
		hkAnswered(r->id, HK_AGREED, r->key, (char *)pin, strlen(pin));
	else if (response == OTHER_KEY && key >= 0)
		hkAnswered(r->id, HK_OTHER_KEY, key, NULL, 0);
	else
		hkAnswered(r->id, HK_CLOSED, 0, NULL, 0);
	// GTK overwrites the text that it removes from an entry.
	if (r->pin != NULL)
		gtk_entry_set_text(GTK_ENTRY(r->pin), "");
	gtk_widget_hide(r->dialog);
	g_idle_add(end_review, r); // not from inside one of its own signals
}

static GtkWidget *new_dialog(const char *title, gboolean front) {
	GtkWidget *d = gtk_dialog_new();
	char *full = g_strdup_printf("%s - WorkFort", title);
	gtk_window_set_title(GTK_WINDOW(d), full);
	g_free(full);
	// Someone may be typing elsewhere.
	gtk_window_set_focus_on_map(GTK_WINDOW(d), front);
	// Closing it is an answer (GTK_RESPONSE_DELETE_EVENT); we destroy it ourselves.
	g_signal_connect(d, "delete-event", G_CALLBACK(gtk_true), NULL);
	return d;
}

// add_button gives the row of buttons the same distance from the edges as the rest.
static void add_button(GtkDialog *dialog, const char *title, int response) {
	GtkWidget *row = gtk_widget_get_parent(gtk_dialog_add_button(dialog, title, response));
	gtk_widget_set_margin_start(row, 16);
	gtk_widget_set_margin_end(row, 16);
	gtk_widget_set_margin_bottom(row, 16);
}

static gboolean ask(gpointer data) {
	hk_review *r = data;
	r->dialog = new_dialog(r->title, r->front);
	GtkDialog *dialog = GTK_DIALOG(r->dialog);
	add_button(dialog, "Cancel", GTK_RESPONSE_CANCEL);
	add_button(dialog, r->agree, GTK_RESPONSE_ACCEPT);
	gtk_dialog_set_default_response(dialog, GTK_RESPONSE_ACCEPT);
	gtk_dialog_set_response_sensitive(dialog, GTK_RESPONSE_ACCEPT, FALSE);

	// Only the details scroll. With the fields among them, GTK would scroll to the first
	// field and hide what has to be read.
	GtkSizeGroup *names = gtk_size_group_new(GTK_SIZE_GROUP_HORIZONTAL);
	GtkWidget *details = grid();
	for (guint i = 0; i < r->names->len; i++) {
		GtkWidget *value = label(r->values->pdata[i]);
		if (g_array_index(r->codes, int, i))
			gtk_style_context_add_class(gtk_widget_get_style_context(value), "monospace");
		attach(details, names, i, r->names->pdata[i], value);
		if (g_array_index(r->aparts, int, i)) {
			gtk_widget_set_margin_top(gtk_grid_get_child_at(GTK_GRID(details), 0, i), APART);
			gtk_widget_set_margin_top(value, APART);
		}
	}
	GtkWidget *fields = grid();
	if (r->keys->len > 0) {
		r->list = gtk_combo_box_text_new();
		for (guint i = 0; i < r->keys->len; i++)
			gtk_combo_box_text_append_text(GTK_COMBO_BOX_TEXT(r->list), r->keys->pdata[i]);
		gtk_combo_box_set_active(GTK_COMBO_BOX(r->list), r->key);
		gtk_widget_set_hexpand(r->list, TRUE);
		attach(fields, names, 0, r->key_label, r->list);
	}
	if (r->asks_pin) {
		r->pin = gtk_entry_new();
		gtk_entry_set_visibility(GTK_ENTRY(r->pin), FALSE);
		gtk_entry_set_input_purpose(GTK_ENTRY(r->pin), GTK_INPUT_PURPOSE_PASSWORD);
		gtk_entry_set_activates_default(GTK_ENTRY(r->pin), TRUE);
		gtk_entry_set_max_length(GTK_ENTRY(r->pin), 64); // no key has a longer PIN
		attach(fields, names, 1, r->pin_label, r->pin);
		GtkWidget *hint = label(r->pin_hint);
		gtk_style_context_add_class(gtk_widget_get_style_context(hint), "dim-label");
		gtk_grid_attach(GTK_GRID(fields), hint, 1, 2, 1, 1);
		g_signal_connect(r->pin, "changed", G_CALLBACK(update), r);
	}
	g_object_unref(names);

	GtkWidget *scroll = gtk_scrolled_window_new(NULL, NULL);
	gtk_scrolled_window_set_policy(GTK_SCROLLED_WINDOW(scroll), GTK_POLICY_NEVER, GTK_POLICY_AUTOMATIC);
	gtk_scrolled_window_set_overlay_scrolling(GTK_SCROLLED_WINDOW(scroll), FALSE);
	gtk_container_add(GTK_CONTAINER(scroll), details);
	GtkBox *content = GTK_BOX(gtk_dialog_get_content_area(dialog));
	// Not only the window's default width: GTK would choose the height for a narrower one.
	gtk_widget_set_size_request(scroll, WIDTH, -1);
	if (r->intro[0] != '\0') {
		GtkWidget *intro = label(r->intro);
		g_object_set(intro, "margin", 16, "margin-bottom", 0, NULL);
		gtk_box_pack_start(content, intro, FALSE, FALSE, 0);
	}
	gtk_box_pack_start(content, scroll, TRUE, TRUE, 0);
	gtk_box_pack_start(content, fields, FALSE, FALSE, 0);
	if (r->keys->len == 0 && !r->asks_pin)
		gtk_widget_destroy(fields); // its margins would be a gap
	gtk_widget_show_all(GTK_WIDGET(content));
	// GTK may open the window at its minimum height, so that has to be enough.
	int height = 0;
	gtk_widget_get_preferred_height_for_width(details, WIDTH, &height, NULL);
	gtk_scrolled_window_set_min_content_height(GTK_SCROLLED_WINDOW(scroll), MIN(height, r->brief ? BRIEF_DETAILS : MAX_DETAILS));

	if (r->list != NULL)
		g_signal_connect(r->list, "changed", G_CALLBACK(other_key), r);
	g_signal_connect(dialog, "response", G_CALLBACK(on_review), r);
	r->timer = g_timeout_add(PAUSE, pause_is_over, r);
	if (r->pin != NULL)
		gtk_widget_grab_focus(r->pin);
	gtk_widget_show_all(r->dialog);
	return G_SOURCE_REMOVE;
}

void hk_ask(uintptr_t id, hk_review *r, int key, int asks_pin, int front) {
	r->id = id;
	r->key = key;
	r->asks_pin = asks_pin;
	r->front = front;
	g_idle_add(ask, r);
}

struct message {
	uintptr_t id;
	char *title, *text, *note, *button;
	int working, failed, front;
};

static GHashTable *messages; // dialogs by ID, on the main thread

static void on_message(GtkDialog *dialog, int response, gpointer id) {
	gtk_dialog_set_response_sensitive(dialog, GTK_RESPONSE_CLOSE, FALSE);
	hkAnswered((uintptr_t)id, HK_CLOSED, 0, NULL, 0);
}

static gboolean pulse(gpointer bar) {
	gtk_progress_bar_pulse(GTK_PROGRESS_BAR(bar));
	return G_SOURCE_CONTINUE;
}

static void stop_pulse(GtkWidget *bar, gpointer timer) { g_source_remove(GPOINTER_TO_UINT(timer)); }

// moving_bar says that something goes on, not how far it is. It stands still for people
// who switched off animations.
static GtkWidget *moving_bar(void) {
	GtkWidget *bar = gtk_progress_bar_new();
	gboolean moves = TRUE;
	g_object_get(gtk_widget_get_settings(bar), "gtk-enable-animations", &moves, NULL);
	pulse(bar);
	if (moves)
		g_signal_connect(bar, "destroy", G_CALLBACK(stop_pulse), GUINT_TO_POINTER(g_timeout_add(100, pulse, bar)));
	return bar;
}

static gboolean show_message(gpointer data) {
	struct message *m = data;
	GtkWidget *dialog = new_dialog(m->title, m->front);
	gtk_window_set_resizable(GTK_WINDOW(dialog), FALSE); // only as large as its text
	add_button(GTK_DIALOG(dialog), m->button, GTK_RESPONSE_CLOSE);
	GtkWidget *row = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 16);
	g_object_set(row, "margin", 16, NULL);
	if (m->failed) {
		GtkWidget *icon = gtk_image_new_from_icon_name("dialog-error", GTK_ICON_SIZE_DIALOG);
		gtk_widget_set_valign(icon, GTK_ALIGN_START);
		gtk_container_add(GTK_CONTAINER(row), icon);
	}
	GtkWidget *text = label(m->text);
	// A window that can't be resized may open at its minimum width.
	int width = 0;
	gtk_widget_get_preferred_width(text, NULL, &width);
	gtk_widget_set_size_request(text, MAX(width, 280), -1);
	GtkWidget *column = gtk_box_new(GTK_ORIENTATION_VERTICAL, 16);
	gtk_container_add(GTK_CONTAINER(column), text);
	if (m->working)
		gtk_container_add(GTK_CONTAINER(column), moving_bar());
	if (m->note[0] != '\0')
		gtk_container_add(GTK_CONTAINER(column), label(m->note));
	gtk_container_add(GTK_CONTAINER(row), column);
	gtk_container_add(GTK_CONTAINER(gtk_dialog_get_content_area(GTK_DIALOG(dialog))), row);
	g_signal_connect(dialog, "response", G_CALLBACK(on_message), (gpointer)m->id);
	if (messages == NULL)
		messages = g_hash_table_new(NULL, NULL);
	g_hash_table_insert(messages, (gpointer)m->id, dialog);
	gtk_widget_show_all(dialog);
	g_free(m->title);
	g_free(m->text);
	g_free(m->note);
	g_free(m->button);
	g_free(m);
	return G_SOURCE_REMOVE;
}

void hk_message(uintptr_t id, const char *title, const char *text, const char *note, const char *button, int working, int failed, int front) {
	struct message *m = g_new0(struct message, 1);
	*m = (struct message){id, g_strdup(title), g_strdup(text), g_strdup(note), g_strdup(button), working, failed, front};
	g_idle_add(show_message, m);
}

static gboolean close_message(gpointer id) {
	gpointer dialog = g_hash_table_lookup(messages, id);
	g_hash_table_remove(messages, id);
	if (dialog != NULL)
		gtk_widget_destroy(dialog);
	return G_SOURCE_REMOVE;
}

void hk_close(uintptr_t id) { g_idle_add(close_message, (gpointer)id); }
