// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

// maxStacks fits several times into a log file.
const maxStacks = 512 << 10

// stacks are those of all goroutines.
func stacks() []byte {
	for size := 64 << 10; ; size *= 2 {
		b := make([]byte, size)
		if n := runtime.Stack(b, true); n < size || size >= maxStacks {
			return b[:n]
		}
	}
}

func trace(why string) []byte {
	return fmt.Appendf(nil, "%s %s. All goroutines:\n%s\n", time.Now().Format(time.RFC3339), why, stacks())
}

// Trace writes the stacks of all goroutines to the log, or without one to stderr.
func (l *Log) Trace(why string) {
	if l == nil {
		os.Stderr.Write(trace(why))
		return
	}
	l.Write(trace(why))
}

// TraceCrash writes them to the log of crashes in dir, so that the next start tells of them.
func TraceCrash(dir, why string) error {
	f, err := os.OpenFile(filepath.Join(dir, crashStem+".log"), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(trace(why))
	return err
}
