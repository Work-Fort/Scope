// SPDX-License-Identifier: Apache-2.0

//go:build linux

// Command workfort-sudo-approver is the root service behind workfort-sudo-approve.
package main

import (
	"bufio"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"os/signal"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"github.com/Work-Fort/Scope/go/scope/internal/sudoapprover"
)

const (
	unit  = "workfort-sudo-approver.service"
	usage = `Usage: workfort-sudo-approver [--config FILE] ACTION

  check             say whether agent accounts have another way to become root,
                    and whether a job file has a mistake
  setup             the first of these, and then enable and start the service
  serve             run the service (systemd does this)

Approved jobs, which the accounts in the job file start, without asking unless
the job says ask_every_time:
  jobs              list them
  runs [NAME]       list the latest runs
  job-off NAME      start no new runs; one in progress goes on
  job-on NAME       allow new runs again
  check-job FILE    check a job file
  install-job FILE  add the job, or replace the one of the same name
  remove-job NAME   remove the job; a run in progress goes on

Devices whose signed answers count on this machine (remote approval):
  device list
  device add USER PUBLIC_KEY   USER is an admin of this machine; WorkFort shows
                               the public key and its fingerprint on the device
  device remove FINGERPRINT

  flow-template ROLE_ID        print the workflow that this machine's instance in
                               Flow needs; ROLE_ID is its approvers' role`
)

var accounts sudoapprover.SystemAccounts

func main() {
	// First of all: this process may be the short-lived one that becomes a command.
	sudoapprover.RunLauncher()
	log.SetFlags(0)
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "workfort-sudo-approver: %v\n", err)
		os.Exit(1)
	}
}

// known says whether these are an action and as many values as it takes.
func known(args []string) bool {
	if len(args) == 0 {
		return false
	}
	values := len(args) - 1
	switch args[0] {
	case "check", "setup", "serve", "jobs":
		return values == 0
	case "runs":
		return values <= 1
	case "job-off", "job-on", "check-job", "install-job", "remove-job", "flow-template":
		return values == 1
	case "device":
		return values == 1 && args[1] == "list" || values == 3 && args[1] == "add" || values == 2 && args[1] == "remove"
	}
	return false
}

func run(args []string) error {
	path := sudoapprover.DefaultConfig
	if len(args) > 1 && args[0] == "--config" {
		path, args = args[1], args[2:]
	}
	if !known(args) {
		return errors.New(usage)
	}
	if os.Geteuid() != 0 {
		return errors.New("this must run as root")
	}
	c, err := sudoapprover.LoadConfig(path, 0)
	if err != nil {
		return err
	}
	switch args[0] {
	case "check", "setup", "serve":
	// Works whatever is wrong with the agents' accounts, so that a device can always be
	// removed.
	case "device":
		return device(c, args[1:])
	case "flow-template":
		if c.Remote == nil {
			return errors.New("the config has no [remote]")
		}
		b, err := sudoapprover.FlowTemplate(c.Remote, args[1])
		if err == nil {
			fmt.Println(string(b))
		}
		return err
	default:
		return job(c, args[0], args[1:])
	}
	if problems := sudoapprover.Problems(c, accounts, 0, sudoapprover.SystemSudoRules(c.SudoPath)); len(problems) > 0 {
		return fmt.Errorf("agents must have no other way to become root. Fix this first:\n  %s", strings.Join(problems, "\n  "))
	}
	if err := sudoapprover.RootCanRun(c.SudoPath); err != nil {
		return err
	}
	switch args[0] {
	case "serve":
		return serve(c)
	case "setup":
		command := exec.Command("systemctl", "enable", "--now", unit)
		command.Stdin, command.Stdout, command.Stderr = os.Stdin, os.Stdout, os.Stderr
		var exit *exec.ExitError
		if err := command.Run(); errors.As(err, &exit) {
			return fmt.Errorf("%s can't be enabled", unit)
		} else if err != nil {
			return fmt.Errorf("systemctl: %w", err)
		}
		fmt.Println(unit + " is enabled and running")
		return nil
	}
	return checkJobs(c)
}

// checkJobs: a broken job doesn't start, so the service runs without it.
func checkJobs(c *sudoapprover.Config) error {
	names, err := sudoapprover.JobNames(c.JobsDir)
	if err != nil {
		return err
	}
	var broken []string
	for _, name := range names {
		d, err := sudoapprover.CheckInstalledJob(c.JobsDir, name, 0)
		if err == nil {
			err = checkAccount(c, d)
		}
		if err != nil {
			broken = append(broken, fmt.Sprintf("the job %s: %v", name, err))
		}
	}
	if len(broken) > 0 {
		return errors.New(strings.Join(broken, "\n  "))
	}
	fmt.Println("No problem found")
	return nil
}

func isAdmin(c *sudoapprover.Config, a *sudoapprover.Account) error {
	groups, err := accounts.Groups(*a)
	if err != nil {
		return err
	}
	if !slices.Contains(groups, c.AdminGroup) {
		return fmt.Errorf("%s is not in the group %s", a.Name, c.AdminGroup)
	}
	return nil
}

// changedBy is who changes the list: the admin who called sudo. An approved command of an
// agent runs through root's own sudo, and is refused.
func changedBy(c *sudoapprover.Config) (string, error) {
	caller, there := os.LookupEnv("SUDO_UID")
	if !there {
		return "root", nil
	}
	yourself := errors.New("run this yourself, with your own sudo")
	uid, err := strconv.ParseUint(caller, 10, 32)
	if err != nil || uid == 0 {
		return "", yourself
	}
	a, err := accounts.ByUID(uint32(uid))
	if err != nil {
		return "", err
	}
	if a == nil {
		return "", yourself
	}
	return a.Name, isAdmin(c, a)
}

func device(c *sudoapprover.Config, args []string) error {
	if err := os.MkdirAll(c.StateDir, 0o777); err != nil {
		return err
	}
	devices := sudoapprover.NewDevices(c.StateDir, 0)
	if args[0] == "list" {
		all, err := devices.List()
		for _, d := range all {
			fmt.Printf("%s\t%s\t%s\tby %s\n", d.KeyID, d.User, d.AddedAt.UTC().Format("2006-01-02T15:04:05Z"), d.AddedBy)
		}
		return err
	}
	by, err := changedBy(c)
	if err != nil {
		return err
	}
	if args[0] == "remove" {
		d, err := devices.Remove(strings.ToLower(strings.Join(strings.Fields(args[1]), "")), by)
		if err == nil {
			fmt.Printf("Removed %s of %s\n", d.KeyID, d.User)
		}
		return err
	}
	user := args[1]
	a, err := accounts.ByName(user)
	if err != nil {
		return err
	}
	if a == nil {
		return fmt.Errorf("there is no account %s", user)
	}
	if err := isAdmin(c, a); err != nil {
		return err
	}
	key, err := sudoapprover.DecodeKey(args[2])
	if err != nil {
		return err
	}
	fmt.Printf("Fingerprint of the key:\n\n  %s\n\n", sudoapprover.Fingerprint(sudoapprover.KeyID(key)))
	fmt.Printf("This device will approve commands as root on this machine, as %s.\n", user)
	fmt.Print("Does the device itself show the same fingerprint? Type yes to add it: ")
	// Without an answer there is none that says yes.
	reply, _ := bufio.NewReader(os.Stdin).ReadString('\n')
	if strings.TrimSpace(reply) != "yes" {
		return errors.New("nothing was added")
	}
	d, err := devices.Add(a.Name, key, by)
	if err == nil {
		fmt.Println("Added " + d.KeyID)
	}
	return err
}

// checkAccount: the account that prepares the job must not be able to become root, nor be an
// agent.
func checkAccount(c *sudoapprover.Config, d *sudoapprover.Definition) error {
	if d.Preparation == nil {
		return nil
	}
	problems := sudoapprover.PreparationProblems(c, accounts, d.Preparation.Account, sudoapprover.SystemSudoRules(c.SudoPath))
	if len(problems) > 0 {
		return errors.New(strings.Join(problems, "; "))
	}
	return nil
}

func job(c *sudoapprover.Config, action string, values []string) error {
	switch action {
	case "jobs":
		return sudoapprover.PrintJobs(c.SocketPath)
	case "runs":
		if len(values) == 0 {
			return sudoapprover.PrintRuns(c.SocketPath, nil)
		}
		return sudoapprover.PrintRuns(c.SocketPath, &values[0])
	case "job-off", "job-on":
		state := strings.TrimPrefix(action, "job-")
		if err := sudoapprover.SwitchJob(c.SocketPath, values[0], state == "on"); err != nil {
			return err
		}
		fmt.Printf("%s is %s\n", values[0], state)
		return nil
	case "remove-job":
		if err := sudoapprover.RemoveJob(values[0], c.JobsDir); err != nil {
			return err
		}
		fmt.Printf("The job %s is removed\n", values[0])
		return nil
	}
	d, text, err := sudoapprover.CheckJobFile(values[0], 0)
	if err != nil {
		return err
	}
	if err := checkAccount(c, d); err != nil {
		return err
	}
	if action == "check-job" {
		fmt.Println("No problem found in the job " + d.Name)
		return nil
	}
	if err := sudoapprover.InstallJob(d, text, c.JobsDir, 0); err != nil {
		return err
	}
	fmt.Printf("The job %s is installed\n", d.Name)
	return nil
}

func serve(c *sudoapprover.Config) error {
	// A closed log must not stop the service. Not ignored: commands would inherit that.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)
	if err := os.MkdirAll(c.StateDir, 0o777); err != nil {
		return err
	}
	lock, err := sudoapprover.LockState(c.StateDir)
	if err != nil {
		return err
	}
	defer lock.Close()
	host, err := os.Hostname()
	if err != nil {
		return fmt.Errorf("the host name: %w", err)
	}
	service, err := sudoapprover.NewService(c, host, accounts, 0)
	if err != nil {
		return err
	}
	listener, err := sudoapprover.Bind(c.SocketPath)
	if err != nil {
		return err
	}
	fmt.Println("listening on " + c.SocketPath)
	go service.Exchange()
	return service.Serve(listener)
}
