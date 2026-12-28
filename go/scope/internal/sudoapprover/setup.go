// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bytes"
	"errors"
	"fmt"
	"os/exec"
	"slices"
	"strings"
)

// Checks that approval is the only way for an agent account to become root. A popup protects
// nothing when the account has another way in, so neither setup nor the service itself goes
// ahead until this finds no problem.

// SudoRules lists an account's sudo rules, as `sudo -l -U <account>` prints them.
type SudoRules func(account string) (string, error)

// SystemSudoRules asks sudo itself, because rules come from many files, groups and aliases.
func SystemSudoRules(sudo string) SudoRules {
	return func(account string) (string, error) {
		c := systemCommand(sudo, "-n", "-l", "-U", account)
		var out, errs bytes.Buffer
		c.Stdout, c.Stderr = &out, &errs
		// The exit code for an account without rules differs between versions, so only the
		// text counts.
		var exit *exec.ExitError
		if err := c.Run(); err != nil && !errors.As(err, &exit) {
			return "", at(sudo, err)
		}
		return strings.ToValidUTF8(out.String()+"\n"+errs.String(), "\ufffd"), nil
	}
}

// RootCanRun fails when root itself can't use sudo, which runs every approved command.
// Otherwise that would look like a command that failed.
func RootCanRun(sudo string) error {
	c := systemCommand(sudo, "-n", "-H", "-u", "root", "--", "/usr/bin/true")
	var errs bytes.Buffer
	c.Stderr = &errs
	err := c.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return fmt.Errorf("root can't run commands through sudo: %s", strings.TrimSpace(errs.String()))
	}
	if err != nil {
		return at(sudo, err)
	}
	return nil
}

// Problems is everything wrong, one text each. Empty: agents have no other way to root that
// this can see.
func Problems(c *Config, accounts Accounts, trusted uint32, rules SudoRules) (found []string) {
	if there, err := accounts.GroupExists(c.AdminGroup); err != nil {
		found = append(found, err.Error())
	} else if !there {
		found = append(found, fmt.Sprintf("the group %s doesn't exist", c.AdminGroup))
	}
	for _, path := range []string{c.WrapperPath, c.SudoPath} {
		real, err := canonical(path)
		if err != nil {
			err = at(path, err)
		} else {
			err = onlyChangeableBy(real, trusted)
		}
		if err != nil {
			found = append(found, err.Error())
		}
	}
	for _, name := range c.AgentAccounts {
		found = append(found, agentProblems(c, accounts, name, rules)...)
	}
	return found
}

// preparationAccount is the account that prepares a job, if it is an unprivileged one that
// no agent is or shares. What the preparation prints is what an admin believes, and its plan
// is what root then runs, so an agent must not be able to change either.
func preparationAccount(c *Config, accounts Accounts, name string) (*Account, error) {
	not := func(why any) (*Account, error) { return nil, fmt.Errorf("%s can't prepare a job: %v", name, why) }
	account, err := accounts.ByName(name)
	switch {
	case err != nil:
		return not(err)
	case account == nil:
		return not("there is no such account")
	case account.UID == 0:
		return not("it is root")
	}
	groups, err := accounts.Groups(*account)
	if err != nil {
		return not(err)
	}
	for _, agentName := range c.AgentAccounts {
		agent, err := accounts.ByName(agentName)
		if err != nil {
			return not(err)
		}
		if agentName == name || agent != nil && agent.UID == account.UID {
			return not("it is the agent account " + agentName)
		}
		if agent == nil {
			continue
		}
		// What one of them lets its group change, the other can.
		theirs, err := accounts.Groups(*agent)
		if err != nil {
			return not(err)
		}
		for _, g := range groups {
			if slices.Contains(theirs, g) {
				return not(fmt.Sprintf("it is in the group %s, like the agent account %s", g, agent.Name))
			}
		}
	}
	if i := c.rootGroup(groups); i >= 0 {
		return not(fmt.Sprintf("it is in the group %s, which amounts to root", groups[i]))
	}
	return account, nil
}

// unusedPreparationAccount is the same, if nobody but root can use the account directly
// either. Checked before each preparation: a key may have been added since the job was
// installed.
func unusedPreparationAccount(c *Config, accounts Accounts, name string) (*Account, error) {
	account, err := preparationAccount(c, accounts, name)
	if err != nil {
		return nil, err
	}
	if found := accounts.DirectUse(*account); len(found) > 0 {
		return nil, fmt.Errorf("%s can't prepare a job: %s", name, strings.Join(found, "; "))
	}
	return account, nil
}

// PreparationProblems is like Problems, for the account that prepares a job.
func PreparationProblems(c *Config, accounts Accounts, name string, rules SudoRules) []string {
	if _, err := unusedPreparationAccount(c, accounts, name); err != nil {
		return []string{err.Error()}
	}
	return agentProblems(c, accounts, name, rules)
}

func agentProblems(c *Config, accounts Accounts, name string, rules SudoRules) (found []string) {
	add := func(why any) []string { return append(found, fmt.Sprintf("%s: %v", name, why)) }
	account, err := accounts.ByName(name)
	switch {
	case err != nil:
		return add(err)
	case account == nil:
		return add("there is no such account")
	case account.UID == 0:
		return add("it is root")
	}
	same, err := accounts.ByUID(account.UID)
	if err != nil {
		return add(err)
	}
	if same == nil || *same != *account {
		return add("it shares its user ID with another account")
	}
	groups, err := accounts.Groups(*account)
	if err != nil {
		return add(err)
	}
	for i := c.rootGroup(groups); i >= 0; i = c.rootGroup(groups) {
		found = add(fmt.Sprintf("it is in the group %s, which amounts to root", groups[i]))
		groups = groups[i+1:]
	}
	listing, err := rules(name)
	if err != nil {
		return add(err)
	}
	others, err := otherRules(name, c.WrapperPath, listing)
	if err != nil {
		return add(err)
	}
	for _, rule := range others {
		found = add("it has another sudo rule: " + rule)
	}
	return found
}

// otherRules are the rules in the output of sudo -l -U that allow more than the wrapper.
// Output that isn't understood is an error, not an empty list.
func otherRules(name, wrapper, listing string) (others []string, err error) {
	lines := strings.Split(listing, "\n")
	starts := func(with string) int {
		return slices.IndexFunc(lines, func(l string) bool { return strings.HasPrefix(l, with) })
	}
	allowed := starts("User " + name + " may run the following commands on ")
	if allowed < 0 {
		if starts("User "+name+" is not allowed to run sudo on ") >= 0 {
			return nil, nil
		}
		return nil, fmt.Errorf("its sudo rules can't be read: %s", strings.TrimSpace(listing))
	}
	any := false
	for _, rule := range lines[allowed+1:] {
		if rule = strings.TrimSpace(rule); rule == "" {
			continue
		}
		any = true
		if !onlyWrapper(rule, wrapper) {
			others = append(others, rule)
		}
	}
	if !any {
		return nil, errors.New("its sudo rules can't be read: the list is empty")
	}
	return others, nil
}

// onlyWrapper: a rule such as `(root) NOPASSWD: /usr/bin/wrapper` allows nothing but the
// wrapper. Other tags count as more: SETENV lets the caller choose what root loads.
func onlyWrapper(rule, wrapper string) bool {
	_, commands, ok := strings.Cut(rule, ") ")
	if !ok || !strings.HasPrefix(rule, "(") {
		return false
	}
	for command := range strings.SplitSeq(commands, ", ") {
		command = strings.TrimSpace(command)
		for {
			rest, tagged := strings.CutPrefix(command, "NOPASSWD: ")
			if !tagged {
				rest, tagged = strings.CutPrefix(command, "PASSWD: ")
			}
			if !tagged {
				break
			}
			command = rest
		}
		if command != wrapper {
			return false
		}
	}
	return true
}
