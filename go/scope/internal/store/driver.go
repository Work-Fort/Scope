// SPDX-License-Identifier: Apache-2.0

//go:build !android

package store

import _ "modernc.org/sqlite"

const sqliteDriver = "sqlite"

const sqliteMemory = "_pragma=foreign_keys(1)"
const sqliteFile = sqliteMemory + "&_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)"
