// SPDX-License-Identifier: Apache-2.0

//go:build !linux && !darwin && !windows

package apps

import "context"

func scanBrowsers(context.Context) ([]string, string) { return nil, "" }

func openBrowser(_ context.Context, _, name, _ string) error { return notInstalled(name) }
