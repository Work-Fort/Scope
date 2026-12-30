// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"errors"

	winreg "golang.org/x/sys/windows/registry"
)

var userRegistry registry = currentUser{}

type currentUser struct{}

func (currentUser) Set(key, value string) error {
	k, _, err := winreg.CreateKey(winreg.CURRENT_USER, key, winreg.QUERY_VALUE|winreg.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	if old, _, err := k.GetStringValue(""); err == nil && old == value {
		return nil
	}
	return k.SetStringValue("", value)
}

func (currentUser) Delete(key string) error {
	err := winreg.DeleteKey(winreg.CURRENT_USER, key)
	if errors.Is(err, winreg.ErrNotExist) {
		return nil
	}
	return err
}
