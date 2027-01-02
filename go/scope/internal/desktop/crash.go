// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime/debug"
	"time"
)

// crashStem doesn't match the rotated files of logStem, so neither log removes the
// other's.
const crashStem = "workfort-crash"

// Crash is one that an earlier WorkFort left behind.
type Crash struct {
	Path string
	Time time.Time
}

// LogCrashes has Go write the stacks of a panic or a fatal error to
// workfort-crash.log in dir too, as an installed app's stderr goes nowhere. The file
// starts with a line on this start of WorkFort. If the last one crashed, its file
// moves aside first, and is returned.
func LogCrashes(dir, version string) (*Crash, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, crashStem+".log")
	last, err := lastCrash(path)
	if err != nil {
		return nil, err
	}
	// Windows can't move a file that the runtime still has open from an earlier call.
	if err := debug.SetCrashOutput(nil, debug.CrashOptions{}); err != nil {
		return last, err
	}
	// A crash that can't move is written on: better too long than lost.
	flags := os.O_WRONLY | os.O_CREATE | os.O_APPEND
	if last == nil {
		flags |= os.O_TRUNC
	} else if to, err := moveAside(dir, crashStem, last.Time); err == nil {
		last.Path = to
	}
	f, err := os.OpenFile(path, flags, 0o600)
	if err != nil {
		return last, err
	}
	defer f.Close() // the runtime has its own handle
	_, err = fmt.Fprintf(f, "WorkFort %s, process %d, started %s\n", version, os.Getpid(), time.Now().Format(time.RFC3339))
	// All goroutines, not only the one that failed. GOTRACEBACK can ask for more.
	debug.SetTraceback("all")
	return last, errors.Join(err, debug.SetCrashOutput(f, debug.CrashOptions{}))
}

// lastCrash is nil if the file has no more than the line on a start. Nothing is
// written after a crash, so the file's time is the crash's.
func lastCrash(path string) (*Crash, error) {
	f, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	r := bufio.NewReader(f)
	if _, err = r.ReadString('\n'); err == nil {
		_, err = r.ReadByte()
	}
	if err == io.EOF {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	return &Crash{Path: path, Time: info.ModTime()}, nil
}
