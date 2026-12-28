// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import "strings"

type KeyKind int

const (
	KeyRequest KeyKind = iota
	KeySummary
	KeyMessage
)

// Key names a toast: ID is a request's or a message's.
type Key struct {
	Kind KeyKind
	ID   string
}

type Action struct{ Name, Label string }

type Toast struct {
	Key   Key
	Title string
	// Body is plain text; the notifier escapes it if its server reads markup.
	Body string
	// Actions: "default" is a click on the notification.
	Actions []Action
	// Critical: it stays until it is answered.
	Critical bool
	// Silent: the notification server makes no sound for it.
	Silent bool
}

// ToastEvent is what became of a toast.
type ToastEvent struct {
	Key Key
	// Action is the one that the user chose. "": the toast is shown without buttons, or
	// not at all.
	Action string
}

// Notifier shows toasts. Neither method may block, and their order counts. It must
// report an action only for the very toast that it showed with that key, and only once.
// Closing a toast is no action: it only puts the request off.
type Notifier interface {
	// Show replaces the one with the same key.
	Show(Toast)
	Close(Key)
}

var markup = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
