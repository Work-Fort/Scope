// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/godbus/dbus/v5"
)

const (
	secretsBus     = "org.freedesktop.secrets"
	secretsPath    = "/org/freedesktop/secrets"
	secretsService = "org.freedesktop.Secret.Service"
	secretsItem    = "org.freedesktop.Secret.Item"
	secretsColl    = "org.freedesktop.Secret.Collection"
	secretsPrompt  = "org.freedesktop.Secret.Prompt"

	secretsTimeout = 20 * time.Second
	// The user types the keychain's password.
	promptTimeout = 2 * time.Minute
)

// secret is the Secret struct of the Secret Service API.
type secret struct {
	Session     dbus.ObjectPath
	Parameters  []byte
	Value       []byte
	ContentType string
}

// secretService is one connection to the desktop's keychain.
type secretService struct {
	conn    *dbus.Conn
	session dbus.ObjectPath
}

// sessionBus is the address of the user's bus. The library's own lookup would
// start a new bus on a machine without a desktop.
func sessionBus() (string, error) {
	if a := os.Getenv("DBUS_SESSION_BUS_ADDRESS"); a != "" && a != "autolaunch:" {
		return a, nil
	}
	path := fmt.Sprintf("/run/user/%d/bus", os.Getuid())
	if _, err := os.Stat(path); err != nil {
		return "", errors.New("there is no session bus")
	}
	return "unix:path=" + path, nil
}

func openSecrets() (*secretService, error) {
	addr, err := sessionBus()
	if err != nil {
		return nil, err
	}
	conn, err := dbus.Connect(addr)
	if err != nil {
		return nil, err
	}
	s := &secretService{conn: conn}
	// "plain" doesn't encrypt what goes over the bus, which is this user's own.
	var ignored dbus.Variant
	if err := s.call(secretsPath, secretsService+".OpenSession", "plain", dbus.MakeVariant("")).Store(&ignored, &s.session); err != nil {
		conn.Close()
		return nil, err
	}
	return s, nil
}

func (s *secretService) call(path dbus.ObjectPath, method string, args ...any) *dbus.Call {
	ctx, cancel := context.WithTimeout(context.Background(), secretsTimeout)
	defer cancel()
	return s.conn.Object(secretsBus, path).CallWithContext(ctx, method, 0, args...)
}

// find returns the one item for key, unlocked, or "".
func (s *secretService) find(key string) (dbus.ObjectPath, error) {
	attrs := map[string]string{"service": KeychainService, "username": key, "target": "default"}
	var unlocked, locked []dbus.ObjectPath
	if err := s.call(secretsPath, secretsService+".SearchItems", attrs).Store(&unlocked, &locked); err != nil {
		return "", err
	}
	switch len(unlocked) + len(locked) {
	case 0:
		return "", nil
	case 1:
	default:
		return "", errors.New("there are several secrets with this name")
	}
	if len(locked) == 1 {
		return locked[0], s.unlock(locked[0])
	}
	return unlocked[0], nil
}

func (s *secretService) unlock(path dbus.ObjectPath) error {
	var done []dbus.ObjectPath
	var prompt dbus.ObjectPath
	if err := s.call(secretsPath, secretsService+".Unlock", []dbus.ObjectPath{path}).Store(&done, &prompt); err != nil {
		return err
	}
	return s.prompt(prompt)
}

// prompt shows the desktop's own dialog, if one is needed, and waits for it.
func (s *secretService) prompt(path dbus.ObjectPath) error {
	if path == "/" || path == "" {
		return nil
	}
	signals := make(chan *dbus.Signal, 4)
	s.conn.Signal(signals)
	defer s.conn.RemoveSignal(signals)
	if err := s.conn.AddMatchSignal(dbus.WithMatchObjectPath(path), dbus.WithMatchInterface(secretsPrompt),
		dbus.WithMatchMember("Completed")); err != nil {
		return err
	}
	if err := s.call(path, secretsPrompt+".Prompt", "").Err; err != nil {
		return err
	}
	timeout := time.NewTimer(promptTimeout)
	defer timeout.Stop()
	for {
		select {
		case sig, ok := <-signals:
			if !ok {
				return errors.New("the session bus went away")
			}
			if sig.Path != path || sig.Name != secretsPrompt+".Completed" {
				continue
			}
			var dismissed bool
			var result dbus.Variant
			if err := dbus.Store(sig.Body, &dismissed, &result); err != nil || dismissed {
				return errors.New("the keychain stayed locked")
			}
			return nil
		case <-timeout.C:
			s.call(path, secretsPrompt+".Dismiss")
			return errors.New("the keychain stayed locked")
		}
	}
}

func keychainGet(key string) (string, bool, error) {
	s, err := openSecrets()
	if err != nil {
		return "", false, err
	}
	defer s.conn.Close()
	item, err := s.find(key)
	if err != nil || item == "" {
		return "", false, err
	}
	var v secret
	if err := s.call(item, secretsItem+".GetSecret", s.session).Store(&v); err != nil {
		return "", false, err
	}
	return string(v.Value), true, nil
}

func keychainSet(key, value string) error {
	s, err := openSecrets()
	if err != nil {
		return err
	}
	defer s.conn.Close()
	v := secret{Session: s.session, Parameters: []byte{}, Value: []byte(value), ContentType: "text/plain"}
	item, err := s.find(key)
	if err != nil {
		return err
	}
	if item != "" {
		return s.call(item, secretsItem+".SetSecret", v).Err
	}
	var coll dbus.ObjectPath
	if err := s.call(secretsPath, secretsService+".ReadAlias", "default").Store(&coll); err != nil {
		return err
	}
	if coll == "/" || coll == "" {
		return errors.New("there is no default keychain")
	}
	if err := s.unlock(coll); err != nil {
		return err
	}
	props := map[string]dbus.Variant{
		secretsItem + ".Label": dbus.MakeVariant(key + "@" + KeychainService + ":default"),
		secretsItem + ".Attributes": dbus.MakeVariant(map[string]string{
			"service": KeychainService, "username": key, "target": "default", "application": "rust-keyring",
		}),
	}
	var prompt dbus.ObjectPath
	if err := s.call(coll, secretsColl+".CreateItem", props, v, true).Store(&item, &prompt); err != nil {
		return err
	}
	return s.prompt(prompt)
}

func keychainDelete(key string) error {
	s, err := openSecrets()
	if err != nil {
		return err
	}
	defer s.conn.Close()
	item, err := s.find(key)
	if err != nil || item == "" {
		return err
	}
	var prompt dbus.ObjectPath
	if err := s.call(item, secretsItem+".Delete").Store(&prompt); err != nil {
		return err
	}
	return s.prompt(prompt)
}
