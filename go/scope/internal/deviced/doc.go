// SPDX-License-Identifier: Apache-2.0

// Package deviced is workfort-device, the root service of a computer that a Fort manages:
// it enrolls the computer, reports to the Fort's Devices service (workfort.sentinel.v1),
// does the updates that it is given, and lets the Fort release the computer again.
//
// It always connects out. What it runs is a fixed list, never a command line from
// elsewhere. People at the computer can see who manages it and when it restarts, and can
// put a restart off as far as the Fort allows. They can't end the enrollment.
package deviced
