// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// The processes of a job, found through /proc, so that a run can be stopped as a whole and
// recognised again after a restart of the service.

// process can't be confused with a later one of the same number.
type process struct {
	pid   int
	start uint64 // When it started, in clock ticks since the machine did.
}

type procEntry struct {
	process
	parent, session int
	ended           bool
}

// parseStat reads a line of /proc/<pid>/stat.
func parseStat(stat string) (e procEntry, ok bool) {
	// The name is in parentheses, and may have some and spaces itself.
	first, _, _ := strings.Cut(stat, " ")
	f := strings.Fields(stat[strings.LastIndexByte(stat, ')')+1:])
	if len(f) < 20 {
		return e, false
	}
	var errs [4]error
	e.pid, errs[0] = strconv.Atoi(first)
	e.parent, errs[1] = strconv.Atoi(f[1])
	e.session, errs[2] = strconv.Atoi(f[3])
	e.start, errs[3] = strconv.ParseUint(f[19], 10, 64)
	e.ended = f[0] == "Z" || f[0] == "X" || f[0] == "x"
	return e, errs == [4]error{}
}

func readProcess(pid int) (procEntry, bool) {
	stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return procEntry{}, false
	}
	return parseStat(string(stat))
}

func allProcesses() (found []procEntry, err error) {
	dir, err := os.Open("/proc")
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	for _, name := range names {
		if pid, err := strconv.Atoi(name); err == nil {
			// One that has ended meanwhile is gone.
			if e, ok := readProcess(pid); ok {
				found = append(found, e)
			}
		}
	}
	return found, nil
}

func (p process) isRunning() bool {
	e, ok := readProcess(p.pid)
	return ok && e.process == p && !e.ended
}

// findAll adds to ours, which has this process, all that belong to it.
func (p process) findAll(processes []procEntry, ours map[process]bool) {
	// Children of children, until no more are found.
	for before := 0; before != len(ours); {
		before = len(ours)
		parents, sessions := map[int]bool{}, map[int]bool{p.pid: true}
		for _, e := range processes {
			if !ours[e.process] {
				continue
			}
			parents[e.pid] = true
			// 0 is the kernel's, and -1 that of one that is just ending.
			if e.process != p && e.session > 0 {
				sessions[e.session] = true
			}
		}
		for _, e := range processes {
			if sessions[e.session] || parents[e.parent] {
				ours[e.process] = true
			}
		}
	}
}

// stop ends the session that this process leads and everything it started: first politely,
// and after grace by force. It returns once all are gone. Processes in a session that one of
// them began count too: with use_pty, sudo runs the command in another. Only a process that
// left both these sessions and its parents is missed.
func (p process) stop(grace time.Duration) {
	began := time.Now()
	ours, asked := map[process]bool{p: true}, map[process]bool{}
	for {
		processes, err := allProcesses()
		if err != nil {
			log.Printf("can't list processes: %v", err)
			time.Sleep(time.Second)
			continue
		}
		p.findAll(processes, ours)
		force, left := time.Since(began) >= grace, false
		for _, e := range processes {
			if e.ended || !ours[e.process] {
				continue
			}
			left = true
			if force {
				_ = unix.Kill(e.pid, unix.SIGKILL)
			} else if !asked[e.process] {
				asked[e.process] = true
				_ = unix.Kill(e.pid, unix.SIGTERM)
			}
		}
		if !left {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// bootID differs after each start of the machine.
func bootID() (string, error) {
	b, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	return strings.TrimSpace(string(b)), err
}
