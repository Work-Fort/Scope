// SPDX-License-Identifier: Apache-2.0

// Package sudoapprover is the root service for sudo requests that an admin approves at the
// machine (Linux only), and the wrapper that agent accounts ask it with. The
// socket protocol, the config, the job files and everything in the state folder are those of
// the Rust service that it replaced, so an update keeps devices, jobs and open requests.
//
// What the security rests on:
//   - The caller is whoever the kernel says is at the other end of the socket
//     (SO_PEERCRED, user ID only). Nothing a client claims about itself counts.
//   - Group memberships are looked up again for every decision.
//   - A request is stored as used before its command starts, so it never runs twice.
//   - A job that an admin approved once starts without asking, from files that only root
//     can change.
//   - A job that asks every time shows an admin what its preparation printed, and runs with
//     the plan and the code that were used then. The preparation is never root, nobody else
//     can use its account, and nothing it can still change is used after it ended.
//   - Anything unknown, unreadable or changed means that nothing runs.
//   - A panic ends the process. It may leave a change half done, and systemd then starts
//     again from what is on disk. So nothing here may recover from one.
package sudoapprover
