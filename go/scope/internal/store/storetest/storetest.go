// SPDX-License-Identifier: Apache-2.0

// Package storetest gives tests an empty Postgres database.
package storetest

import (
	"context"
	"crypto/rand"
	"database/sql"
	"net/url"
	"os"
	"os/exec"
	"testing"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

// Postgres is the address of an empty schema of the test's own, as packages are tested
// at the same time. It is in the database SCOPE_TEST_POSTGRES, or in a server that runs
// for this test when the programs are installed. Without either the test is skipped.
func Postgres(t *testing.T) string {
	t.Helper()
	address := os.Getenv("SCOPE_TEST_POSTGRES")
	if address == "" {
		address = server(t)
	}
	schema := "test_" + rand.Text()
	run(t, address, `CREATE SCHEMA "`+schema+`"`)
	t.Cleanup(func() { run(t, address, `DROP SCHEMA "`+schema+`" CASCADE`) })
	u, err := url.Parse(address)
	if err != nil {
		t.Fatal("SCOPE_TEST_POSTGRES is not an address")
	}
	q := u.Query()
	q.Set("search_path", `"`+schema+`"`)
	u.RawQuery = q.Encode()
	return u.String()
}

// run keeps trying for a while: a server that was just started doesn't answer yet.
func run(t *testing.T, address, statement string) {
	t.Helper()
	db, err := sql.Open("pgx", address)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	for err = db.PingContext(ctx); err != nil && ctx.Err() == nil; err = db.PingContext(ctx) {
		time.Sleep(50 * time.Millisecond)
	}
	if err == nil {
		_, err = db.ExecContext(ctx, statement)
	}
	if err != nil {
		t.Fatal(err)
	}
}

func server(t *testing.T) string {
	t.Helper()
	initdb, err := exec.LookPath("initdb")
	if err != nil || os.Getuid() == 0 {
		t.Skip("needs initdb, not as root, or SCOPE_TEST_POSTGRES")
	}
	dir, err := os.MkdirTemp("", "pg") // short: it holds a socket
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	if out, err := exec.Command(initdb, "-D", dir+"/d", "-U", "scope", "-A", "trust", "--no-sync").CombinedOutput(); err != nil {
		t.Fatalf("initdb: %v\n%s", err, out)
	}
	pg := exec.Command("postgres", "-D", dir+"/d", "-k", dir, "-c", "listen_addresses=", "-F")
	if err := pg.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { pg.Process.Signal(os.Interrupt); pg.Wait() })
	return "postgres:///postgres?user=scope&host=" + dir
}
