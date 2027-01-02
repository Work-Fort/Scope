// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

const (
	// linuxEnd is how long the script in a distro may take to end its job.
	linuxEnd = 3 * time.Second
	// quiet is how long a pipe that is still open may say nothing once the job has ended.
	quiet = 2 * time.Second
)

// windowsShell runs commands as this process's own account, each in a job object.
type windowsShell struct {
	dialect string
	guarded bool
	env     func() []string
}

// powershellStart reads the command from the input, as UTF-8: a command line can't be as
// long. The command then has the exit code that "powershell -Command" would give it. It has
// no double quotes, which a command line would change.
const powershellStart = `$ProgressPreference='SilentlyContinue';` +
	`[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false;$OutputEncoding=[Console]::OutputEncoding;` +
	`. ([ScriptBlock]::Create((New-Object IO.StreamReader([Console]::OpenStandardInput(),$OutputEncoding)).ReadToEnd()+` +
	`[char]10+'if(-not $?){if($LASTEXITCODE){exit $LASTEXITCODE};exit 1};exit 0'))`

func system32() string {
	if dir, err := windows.GetSystemDirectory(); err == nil {
		return dir
	}
	return `C:\Windows\System32`
}

func wslProgram() string { return filepath.Join(system32(), "wsl.exe") }

func (w windowsShell) Run(ctx context.Context, c Command, started func(), output Output) (Result, error) {
	failed := refuse(shellv1.CodeExecFailed, "the shell couldn't be started there")
	home, err := os.UserHomeDir()
	if err != nil {
		home = system32()
	}
	distro, wsl := strings.CutPrefix(w.dialect, WSLPrefix)
	if !wsl {
		cmd := exec.Command(filepath.Join(system32(), "WindowsPowerShell", "v1.0", "powershell.exe"),
			"-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-Command", powershellStart)
		cmd.Dir = home
		if filepath.IsAbs(c.Cwd) {
			cmd.Dir = c.Cwd
		} else if c.Cwd != "" {
			cmd.Dir = filepath.Join(home, c.Cwd)
		}
		if info, err := os.Stat(cmd.Dir); err != nil || !info.IsDir() {
			return Result{}, failed
		}
		cmd.Env = withEnv(w.env(), c.Env)
		result, err := runJob(ctx, cmd, c.Text, false, started, output)
		if err != nil {
			failed.noShell = true
			return Result{}, failed
		}
		return result, nil
	}
	out := &wslOutput{mark: "workfort-" + rand.Text() + ":", started: started, output: output}
	cmd := exec.Command(wslProgram(), "--distribution", distro, "--exec", "/bin/sh", "-s")
	cmd.Dir, cmd.Env = home, w.env()
	result, err := runJob(ctx, cmd, wslScript(c, w.guarded, out.mark), true, func() {}, out.add)
	if err != nil {
		failed.noShell = true
		return Result{}, failed
	}
	if e := out.refusal(); e != nil {
		if ctx.Err() != nil {
			e.noShell = false // it may have been about to start
		}
		return Result{}, e
	}
	return result, nil
}

// runJob runs cmd with input in a job object, which holds all that it starts. With linux,
// the end of the input ends the command, so the input stays open as long as it may run.
func runJob(ctx context.Context, cmd *exec.Cmd, input string, linux bool, started func(), output Output) (Result, error) {
	if ctx.Err() != nil {
		return Result{}, ctx.Err()
	}
	job, err := newJob()
	if err != nil {
		return Result{}, err
	}
	defer windows.CloseHandle(job) // the last handle: what is in it ends now at the latest
	var ours, theirs [3]*os.File
	closeAll := func(files *[3]*os.File) {
		for i, f := range files {
			if f != nil {
				f.Close()
				files[i] = nil
			}
		}
	}
	defer closeAll(&theirs)
	for i := range ours {
		r, w, err := os.Pipe()
		if err != nil {
			closeAll(&ours)
			return Result{}, err
		}
		if ours[i], theirs[i] = r, w; i == 0 {
			ours[i], theirs[i] = w, r
		}
	}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = theirs[0], theirs[1], theirs[2]
	// Suspended, so that it starts nothing before it is in the job.
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_SUSPENDED | windows.CREATE_NO_WINDOW}
	if err := cmd.Start(); err != nil {
		closeAll(&ours)
		return Result{}, err
	}
	closeAll(&theirs)
	if err := enter(job, uint32(cmd.Process.Pid)); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		closeAll(&ours)
		return Result{}, err
	}
	started()

	var closeInput sync.Once
	endInput := func() { closeInput.Do(func() { ours[0].Close() }) }
	defer endInput()
	go func() {
		_, _ = io.WriteString(ours[0], input)
		if !linux {
			endInput()
		}
	}()
	var pumps [2]*windowsPump
	for i := range pumps {
		stream := shellv1.Stdout
		if i == 1 {
			stream = shellv1.Stderr
		}
		pumps[i] = newPump(ours[i+1], stream, output)
	}
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		_ = cmd.Wait()
	}()
	killed := false
	select {
	case <-exited:
	case <-ctx.Done():
		killed = true
		if linux {
			endInput()
			select {
			case <-exited:
			case <-time.After(linuxEnd):
			}
		}
		_ = windows.TerminateJobObject(job, 1)
		<-exited
	}
	_ = windows.TerminateJobObject(job, 1) // what it left in the background
	for _, p := range pumps {
		p.finish()
	}
	if killed {
		return Result{Killed: true}, nil
	}
	code := int32(uint32(cmd.ProcessState.ExitCode()))
	return Result{ExitCode: &code}, nil
}

func newJob() (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, err
	}
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits)))
	if err != nil {
		windows.CloseHandle(job)
		return 0, err
	}
	return job, nil
}

// enter puts a suspended process into the job and lets it run.
func enter(job windows.Handle, pid uint32) error {
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(process)
	if err := windows.AssignProcessToJobObject(job, process); err != nil {
		return err
	}
	all, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(all)
	entry := windows.ThreadEntry32{Size: uint32(unsafe.Sizeof(windows.ThreadEntry32{}))}
	for err = windows.Thread32First(all, &entry); err == nil; err = windows.Thread32Next(all, &entry) {
		if entry.OwnerProcessID != pid {
			continue
		}
		thread, err := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, entry.ThreadID)
		if err != nil {
			return err
		}
		_, err = windows.ResumeThread(thread)
		windows.CloseHandle(thread)
		return err
	}
	return errors.New("the process has no thread")
}

// windowsPump passes on what a pipe has. Its reads can't be ended from here, so finish gives
// up on a pipe that something outside the job still holds.
type windowsPump struct {
	done    chan struct{}
	reading atomic.Int64 // since when, in Unix nanoseconds; 0 while output has the data
	mu      sync.Mutex
	over    bool
}

func newPump(f *os.File, stream shellv1.OutputStream, output Output) *windowsPump {
	p := &windowsPump{done: make(chan struct{})}
	p.reading.Store(time.Now().UnixNano())
	go func() {
		defer close(p.done)
		defer f.Close()
		buf := make([]byte, outputChunk)
		for {
			n, err := f.Read(buf)
			p.reading.Store(0)
			if n > 0 && !p.pass(stream, buf[:n], output) || err != nil {
				return
			}
			p.reading.Store(time.Now().UnixNano())
		}
	}()
	return p
}

func (p *windowsPump) pass(stream shellv1.OutputStream, data []byte, output Output) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return !p.over && output(stream, data) == nil
}

func (p *windowsPump) finish() {
	from := time.Now().UnixNano()
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-p.done:
			return
		case now := <-tick.C:
			if since := p.reading.Load(); since != 0 && now.UnixNano()-max(since, from) > int64(quiet) {
				p.mu.Lock()
				p.over = true
				p.mu.Unlock()
				return
			}
		}
	}
}
