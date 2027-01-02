// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

const (
	logStem    = "workfort"
	maxLogSize = 2 << 20
	// keepLogs is how many rotated files stay next to the current one.
	keepLogs = 4
)

// Log is workfort.log in the app's log directory, which Settings > About shows.
// A full file moves aside, under the names that the Rust app uses.
type Log struct {
	dir string

	mu   sync.Mutex
	file *os.File
	size int64
}

// OpenLog opens the log. WorkFort also runs without one.
func OpenLog(dir string) (*Log, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	l := &Log{dir: dir}
	return l, l.open()
}

// Path is for Options.LogFile.
func (l *Log) Path() string { return filepath.Join(l.dir, logStem+".log") }

// Logger writes info and up to the file, and to a terminal if there is one.
func (l *Log) Logger() *slog.Logger { return slog.New(slog.NewTextHandler(l, nil)) }

func (l *Log) open() error {
	f, err := os.OpenFile(l.Path(), os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	l.file, l.size = f, info.Size()
	return nil
}

func (l *Log) Write(p []byte) (int, error) {
	// Only a terminal: nobody may read a pipe.
	if info, err := os.Stderr.Stat(); err == nil && info.Mode()&os.ModeCharDevice != 0 {
		os.Stderr.Write(p)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return 0, os.ErrClosed
	}
	if l.size > 0 && l.size+int64(len(p)) > maxLogSize {
		if err := l.rotate(); err != nil {
			return 0, err
		}
	}
	n, err := l.file.Write(p)
	l.size += int64(n)
	return n, err
}

func (l *Log) rotate() error {
	l.file.Close()
	l.file = nil
	// A file that can't move is written on: better too long than lost.
	moveAside(l.dir, logStem, time.Now())
	return l.open()
}

// moveAside names the log of stem after the time at, and keeps keepLogs of those.
func moveAside(dir, stem string, at time.Time) (string, error) {
	name := filepath.Join(dir, stem+"_"+at.Format("2006-01-02_15-04-05"))
	to := name + ".log"
	for i := 1; exists(to); i++ {
		to = fmt.Sprintf("%s-%d.log", name, i)
	}
	if err := os.Rename(filepath.Join(dir, stem+".log"), to); err != nil {
		return "", err
	}
	if old, err := filepath.Glob(filepath.Join(dir, stem+"_*.log")); err == nil {
		slices.Sort(old) // by time
		for len(old) > keepLogs {
			os.Remove(old[0])
			old = old[1:]
		}
	}
	return to, nil
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func (l *Log) Close() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return nil
	}
	err := l.file.Close()
	l.file = nil
	return err
}
