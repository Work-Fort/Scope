// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"errors"
	"io"
	"strings"
)

// The program that a browser starts doesn't have the shares: the desktop app that runs
// has them. So the host only relays between its stdin and stdout and that app, whose
// Bridge is at the other end of the connection.

// StartedByBrowser tells from a program's arguments, without its own name, whether a
// browser started it as a native messaging host. A manifest can name a program but no
// arguments for it, and browsers pass the origin of the extension as the first one (on
// Windows with --parent-window behind it). Thus the manifest can name the app itself,
// without a script in between.
func StartedByBrowser(args []string) bool {
	return len(args) > 0 && strings.HasPrefix(args[0], "chrome-extension://")
}

// Relay passes messages on until either side ends (nil) or fails, and closes app. Only
// whole messages go to out, so that nothing else can get to the browser. A read from in
// may still be under way, so the program should exit after it.
func Relay(in io.Reader, out io.Writer, app io.ReadWriteCloser) error {
	defer app.Close()
	ended := make(chan error, 2)
	go func() {
		_, err := io.Copy(app, in) // Bridge checks the messages
		ended <- err
	}()
	go func() {
		to := NewFrameWriter(out)
		for {
			message, err := ReadFrame(app, MaxToExtension)
			if err == nil {
				err = to.Write(message)
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					err = nil
				}
				ended <- err
				return
			}
		}
	}()
	return <-ended
}
