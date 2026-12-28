// SPDX-License-Identifier: Apache-2.0

package store

import _ "github.com/mattn/go-sqlite3"

// Android ends an x86_64 app that makes the lstat system call, which
// modernc.org/sqlite does when it opens a database. SQLite built with the NDK
// goes through Android's own C library.
const sqliteDriver = "sqlite3"

const sqliteMemory = "_foreign_keys=1"
const sqliteFile = sqliteMemory + "&_busy_timeout=5000&_journal_mode=WAL&_synchronous=NORMAL"
