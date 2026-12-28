// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

// How requests read on a notification. What an agent wrote goes in with its hidden
// characters made visible (the window does the same in web/shell/src/sudo/reveal.ts),
// and the desktop's notifier escapes markup.

const (
	actionDefault = "default" // a click on the notification itself
	actionApprove = "approve"
	actionDeny    = "deny"
	actionReview  = "review"

	// previewLength is in characters, of a command on a notification that doesn't offer
	// Approve. One that does shows all of it.
	previewLength = 100
	// What the smallest of the common notifications shows, mako's with its default
	// settings, title included. It cuts off the rest without a sign.
	toastLines   = 4
	toastColumns = 34
)

// hidden characters don't show, or change how the text around them shows.
func hidden(c rune) bool {
	switch {
	case unicode.IsControl(c):
		return true
	case c == 0xad, c == 0x34f, c == 0x61c, c == 0x115f, c == 0x1160, c == 0x17b4, c == 0x17b5, c == 0x3164, c == 0xfeff, c == 0xffa0:
		return true
	}
	for _, r := range [][2]rune{{0x180b, 0x180f}, {0x200b, 0x200f}, {0x2028, 0x202e}, {0x2060, 0x206f}, {0xfe00, 0xfe0f},
		{0xfff0, 0xfffb}, {0xe0000, 0xe0fff}} {
		if c >= r[0] && c <= r[1] {
			return true
		}
	}
	return false
}

func reveal(text string) string {
	var b strings.Builder
	for _, c := range text {
		if hidden(c) {
			fmt.Fprintf(&b, "\u27e8U+%04X\u27e9", c)
		} else {
			b.WriteRune(c)
		}
	}
	return b.String()
}

func preview(text string) string {
	n := 0
	for at := range text {
		if n == previewLength {
			return reveal(text[:at]) + "…"
		}
		n++
	}
	return reveal(text)
}

// oneLine is the command quoted for a shell. Only to measure and show it.
func oneLine(argv []string) string {
	unsafe := func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("_-./:=@%+,", c))
	}
	quoted := make([]string, len(argv))
	for i, a := range argv {
		if a == "" || strings.ContainsFunc(a, unsafe) {
			a = "'" + strings.ReplaceAll(a, "'", `'\''`) + "'"
		}
		quoted[i] = a
	}
	return strings.Join(quoted, " ")
}

// lines is how many a text takes at most, broken at spaces and within long words.
func lines(text string) int {
	total := 0
	for line := range strings.SplitSeq(strings.TrimSuffix(text, "\n"), "\n") {
		n, used := 1, 0
		for word := range strings.SplitSeq(line, " ") {
			length := utf8.RuneCountInString(word)
			if used > 0 && used+1+length <= toastColumns {
				used += 1 + length
				continue
			}
			if used > 0 {
				n++
			}
			n += max(length-1, 0) / toastColumns
			used = max(length-1, 0)%toastColumns + 1
		}
		total += n
	}
	return total
}

// title names the other machine, if it is a request of one: by its name for people
// and, if that differs, its ID.
func title(r *requestFrame, m *remote) string {
	if m == nil {
		return "Run as root for " + preview(r.Requester) + "?"
	}
	machine := preview(m.request.MachineID)
	if r.Host != m.request.MachineID {
		machine = preview(r.Host) + " (" + machine + ")"
	}
	return "Run as root on " + machine + " for " + preview(r.Requester) + "?"
}

// inFull is everything there is to know about a request without a script or warnings.
func inFull(r *requestFrame) string {
	text := reveal(oneLine(r.Argv)) + "\nin " + reveal(r.Cwd)
	if len(r.Argv) == 0 || r.Argv[0] != r.Executable {
		text += "\nruns " + reveal(r.Executable)
	}
	return text
}

// canApprove: whether a notification may offer Approve. The service allows it, and
// all of the request can be seen there. m is set for another machine's request.
func canApprove(r *requestFrame, m *remote) bool {
	return r.InlineApprove && r.Script == nil && r.Details == nil && len(r.Warnings) == 0 &&
		lines(title(r, m))+lines(inFull(r)) <= toastLines
}

// requestToast has the command first: a server that cuts off a long text cuts the end.
func requestToast(r *requestFrame, m *remote) Toast {
	// A click on the notification itself is never Approve: some servers (mako) have no
	// buttons, and only a click.
	actions := []Action{{actionDefault, "Review"}}
	var body string
	if canApprove(r, m) {
		actions = append(actions, Action{actionApprove, "Approve"})
		body = inFull(r)
	} else {
		actions = append(actions, Action{actionReview, "Review"})
		what := "Open Review to see all of it."
		switch n := len(r.Warnings); {
		case n == 1:
			what = "There is a warning."
		case n > 1:
			what = fmt.Sprintf("There are %d warnings.", n)
		case r.Script != nil:
			what = "It runs a script."
		}
		body = preview(oneLine(r.Argv)) + "\n" + what
	}
	if m != nil && m.refusal != nil {
		body += "\nAn earlier answer didn't count."
	}
	return Toast{Key: Key{Kind: KeyRequest, ID: r.ID}, Title: title(r, m), Body: body,
		Actions: append(actions, Action{actionDeny, "Deny"}), Critical: true}
}

func summaryToast(count int) Toast {
	t := Toast{Key: Key{Kind: KeySummary}, Title: "1 sudo request is waiting", Body: "An agent wants to run a command as root.",
		Actions: []Action{{actionDefault, "Show"}, {actionReview, "Show Requests"}}, Critical: true}
	if count != 1 {
		t.Title, t.Body = fmt.Sprintf("%d sudo requests are waiting", count), "Agents want to run commands as root."
	}
	return t
}

func messageToast(number int, title, body string) Toast {
	return Toast{Key: Key{Kind: KeyMessage, ID: fmt.Sprint(number)}, Title: title, Body: reveal(body),
		Actions: []Action{{actionDefault, "Show"}}}
}
