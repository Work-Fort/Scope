// SPDX-License-Identifier: Apache-2.0

//go:build darwin || windows

package toast

import (
	"context"
	"errors"
)

// plain shows toasts through a program of the system, which reports nothing back.
type plain struct{}

func newSystem() system { return plain{} }

func (plain) show(ctx context.Context, m message, _ func(end)) (uint32, error) {
	if err := command(ctx, m).Run(); err != nil {
		return 0, errors.New("the system could not show the notification")
	}
	return 0, nil
}

func (plain) pins() bool { return false }

func (plain) close(context.Context, uint32) error {
	return errors.New("notifications can't be closed on this system")
}

func (plain) stop() {}
