// SPDX-License-Identifier: Apache-2.0

// Package store is Scope's database. It opens, migrates and writes the
// SQLite and Postgres databases of every earlier version too.
package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"embed"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// Released versions made databases with these, so don't change one: add another.
//
//go:embed migrations
var migrations embed.FS

// shellPreferences is a table that only the Go apps use, so it is not among the
// migrations. The users of a web server have theirs in user_shell_preferences.
const shellPreferences = "CREATE TABLE IF NOT EXISTS shell_preferences (key TEXT PRIMARY KEY, value TEXT NOT NULL)"

// appForts is another one: scope-server takes its fort from the table forts, so
// what the user of an app adds must not be in there.
const appForts = `CREATE TABLE IF NOT EXISTS app_forts (name TEXT PRIMARY KEY, label TEXT NOT NULL DEFAULT '',
	pylon TEXT NOT NULL DEFAULT '', active BOOLEAN NOT NULL DEFAULT FALSE)`

// appClient has one row at most: see domain.Store.ClientID.
const appClient = "CREATE TABLE IF NOT EXISTS app_client (one INTEGER PRIMARY KEY CHECK (one = 1), client_id TEXT NOT NULL)"

// DB is a domain.Store. Its SQL is written once, with numbered parameters
// (?1), which Postgres spells $1.
type DB struct {
	db       *sql.DB
	postgres bool
	owner    domain.Owner
}

var _ domain.Store = (*DB)(nil)

// Open opens a postgres:// address, a SQLite path (also as sqlite:path) or
// ":memory:", and brings its schema up to date.
func Open(ctx context.Context, address string) (*DB, error) {
	s := &DB{postgres: strings.HasPrefix(address, "postgres://") || strings.HasPrefix(address, "postgresql://")}
	var err error
	if s.postgres {
		if s.db, err = sql.Open("pgx", address); err != nil {
			return nil, dbErr(err)
		}
		s.db.SetMaxOpenConns(5)
		err = s.migratePostgres(ctx)
	} else {
		if s.db, err = openSQLite(address); err != nil {
			return nil, dbErr(err)
		}
		err = s.migrateSQLite(ctx)
	}
	for _, table := range []string{shellPreferences, appForts, outboxItems, outboxEpochs, appClient} {
		if err == nil {
			_, err = s.db.ExecContext(ctx, table)
		}
	}
	if err != nil {
		s.db.Close()
		return nil, dbErr(err)
	}
	return s, nil
}

// ForOwner shares the connection: closing one closes both.
func (s *DB) ForOwner(o domain.Owner) domain.Store {
	return &DB{db: s.db, postgres: s.postgres, owner: o}
}

func openSQLite(path string) (*sql.DB, error) {
	path = strings.TrimPrefix(strings.TrimPrefix(path, "sqlite:"), "//")
	dsn := "file::memory:?" + sqliteMemory
	if path != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, err
		}
		// Only the user may read the tokens in it. An existing file keeps its mode.
		f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
		if err != nil {
			return nil, err
		}
		f.Close()
		dsn = "file:" + (&url.URL{Path: path}).EscapedPath() + "?" + sqliteFile
	}
	db, err := sql.Open(sqliteDriver, dsn)
	if err != nil {
		return nil, err
	}
	// One connection, as in scope-core; it also keeps an in-memory database alive.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)
	return db, nil
}

func dbErr(err error) error {
	if err == nil || errors.Is(err, domain.ErrNotFound) {
		return err
	}
	return fmt.Errorf("database error: %w", err)
}

type execer interface {
	ExecContext(ctx context.Context, q string, args ...any) (sql.Result, error)
}

func run(ctx context.Context, db execer, file string) error {
	b, err := fs.ReadFile(migrations, "migrations/"+file)
	if err != nil {
		return err
	}
	for _, stmt := range strings.Split(string(b), ";") {
		if strings.TrimSpace(stmt) == "" {
			continue
		}
		if _, err := db.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("%s: %w", file, err)
		}
	}
	return nil
}

func (s *DB) migratePostgres(ctx context.Context) error {
	files, err := fs.Glob(migrations, "migrations/postgres/*.sql")
	if err != nil {
		return err
	}
	for _, f := range files { // sorted by name
		if err := run(ctx, s.db, strings.TrimPrefix(f, "migrations/")); err != nil {
			return err
		}
	}
	return nil
}

func (s *DB) migrateSQLite(ctx context.Context) error {
	for _, f := range []string{"001_initial.sql", "002_oidc_sessions.sql", "003_notification_cursors.sql", "006_user_shell_preferences.sql"} {
		if err := run(ctx, s.db, "sqlite/"+f); err != nil {
			return err
		}
	}
	for _, c := range [][3]string{
		{"oidc_sessions", "pylon_url", "TEXT"}, {"oidc_sessions", "oidc_token", "TEXT"}, {"oidc_sessions", "oidc_refresh_token", "TEXT"},
		{"oidc_sessions", "owner_sub", "TEXT"},
		{"notifications", "source_id", "INTEGER"}, {"notifications", "source_channel", "TEXT"}, {"notifications", "source_channel_uuid", "TEXT"},
		{"forts", "embedded", "BOOLEAN NOT NULL DEFAULT 0"},
	} {
		var n int
		if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM pragma_table_info('"+c[0]+"') WHERE name = '"+c[1]+"'").Scan(&n); err != nil {
			return err
		}
		if n == 0 {
			if _, err := s.db.ExecContext(ctx, "ALTER TABLE "+c[0]+" ADD COLUMN "+c[1]+" "+c[2]); err != nil {
				return err
			}
		}
	}
	// Databases from before the critical tier limit urgency with a CHECK, which
	// SQLite cannot drop: rebuild the table, once.
	var ddl string
	if err := s.db.QueryRowContext(ctx, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'notifications'").Scan(&ddl); err != nil {
		return err
	}
	if strings.Contains(ddl, "CHECK (urgency") {
		if err := s.inTx(ctx, func(tx *sql.Tx) error { return run(ctx, tx, "sqlite/004_notification_urgency_open.sql") }); err != nil {
			return err
		}
	}
	for _, stmt := range []string{
		"CREATE INDEX IF NOT EXISTS idx_notifications_source ON notifications (service, source_channel, source_id)",
		"CREATE INDEX IF NOT EXISTS idx_notifications_source_uuid ON notifications (service, source_channel_uuid, source_id)",
	} {
		if _, err := s.db.ExecContext(ctx, stmt); err != nil {
			return err
		}
	}
	// Rows from before owners existed are one user's: the zero Owner's.
	var owned int
	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM pragma_table_info('notifications') WHERE name = 'user_id'").Scan(&owned); err != nil {
		return err
	}
	if owned == 0 {
		if err := s.inTx(ctx, func(tx *sql.Tx) error { return run(ctx, tx, "sqlite/005_owners.sql") }); err != nil {
			return err
		}
	}
	// Sharkfin rows from before the source columns can never be dismissed by a
	// frame: mark them read, once per database (user_version, as scope-core).
	var version int
	if err := s.db.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil || version >= 1 {
		return err
	}
	return s.inTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, "UPDATE notifications SET read = 1 WHERE read = 0 AND service = 'sharkfin' AND source_id IS NULL"); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, "PRAGMA user_version = 1")
		return err
	})
}

func (s *DB) inTx(ctx context.Context, f func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := f(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *DB) sql(q string) string {
	if s.postgres {
		return strings.ReplaceAll(q, "?", "$")
	}
	return q
}

func (s *DB) exec(ctx context.Context, q string, args ...any) (int64, error) {
	res, err := s.db.ExecContext(ctx, s.sql(q), args...)
	if err != nil {
		return 0, dbErr(err)
	}
	n, err := res.RowsAffected()
	return n, dbErr(err)
}

// query calls row for each result; row must not use the database.
func (s *DB) query(ctx context.Context, row func(*sql.Rows) error, q string, args ...any) error {
	rows, err := s.db.QueryContext(ctx, s.sql(q), args...)
	if err != nil {
		return dbErr(err)
	}
	defer rows.Close()
	for rows.Next() {
		if err := row(rows); err != nil {
			return dbErr(err)
		}
	}
	return dbErr(rows.Err())
}

func (s *DB) ids(ctx context.Context, q string, args ...any) ([]int64, error) {
	ids := []int64{}
	err := s.query(ctx, func(r *sql.Rows) error {
		var id int64
		err := r.Scan(&id)
		ids = append(ids, id)
		return err
	}, q, args...)
	slices.Sort(ids)
	return ids, err
}

// null stores "" as NULL.
func null(v string) any {
	if v == "" {
		return nil
	}
	return v
}

func (s *DB) Ping(ctx context.Context) error {
	_, err := s.exec(ctx, "SELECT 1")
	return err
}

func (s *DB) Close() error { return s.db.Close() }

func (s *DB) ListForts(ctx context.Context) ([]domain.Fort, error) {
	return s.forts(ctx, "")
}

func (s *DB) forts(ctx context.Context, where string, args ...any) ([]domain.Fort, error) {
	forts := []domain.Fort{}
	err := s.query(ctx, func(r *sql.Rows) error {
		f := domain.Fort{Services: []domain.ServiceConfig{}}
		err := r.Scan(&f.Name, &f.Local, &f.Pylon, &f.Embedded)
		forts = append(forts, f)
		return err
	}, "SELECT name, local, pylon, embedded FROM forts"+where, args...)
	if err != nil {
		return nil, err
	}
	for i := range forts {
		err := s.query(ctx, func(r *sql.Rows) error {
			var c domain.ServiceConfig
			err := r.Scan(&c.URL)
			forts[i].Services = append(forts[i].Services, c)
			return err
		}, "SELECT url FROM fort_services WHERE fort_name = ?1", forts[i].Name)
		if err != nil {
			return nil, err
		}
	}
	return forts, nil
}

func (s *DB) GetFort(ctx context.Context, name string) (domain.Fort, error) {
	forts, err := s.forts(ctx, " WHERE name = ?1", name)
	if err != nil {
		return domain.Fort{}, err
	}
	if len(forts) == 0 {
		return domain.Fort{}, fmt.Errorf("%w: fort '%s'", domain.ErrNotFound, name)
	}
	return forts[0], nil
}

func (s *DB) UpsertFort(ctx context.Context, f domain.Fort) error {
	return dbErr(s.inTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, s.sql(`INSERT INTO forts (name, local, pylon, embedded) VALUES (?1, ?2, ?3, ?4)
			ON CONFLICT (name) DO UPDATE SET local = excluded.local, pylon = excluded.pylon, embedded = excluded.embedded`),
			f.Name, f.Local, f.Pylon, f.Embedded); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, s.sql("DELETE FROM fort_services WHERE fort_name = ?1"), f.Name); err != nil {
			return err
		}
		for _, c := range f.Services {
			if _, err := tx.ExecContext(ctx, s.sql("INSERT INTO fort_services (fort_name, url) VALUES (?1, ?2)"), f.Name, c.URL); err != nil {
				return err
			}
		}
		return nil
	}))
}

func (s *DB) DeleteFort(ctx context.Context, name string) error {
	n, err := s.exec(ctx, "DELETE FROM forts WHERE name = ?1", name)
	if err == nil && n == 0 {
		return fmt.Errorf("%w: fort '%s'", domain.ErrNotFound, name)
	}
	return err
}

func (s *DB) ActiveFort(ctx context.Context) (string, error) {
	var name string
	err := s.db.QueryRowContext(ctx, s.sql("SELECT name FROM forts WHERE active = ?1"), true).Scan(&name)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return name, dbErr(err)
}

func (s *DB) SetActiveFort(ctx context.Context, name string) error {
	if _, err := s.GetFort(ctx, name); err != nil {
		return err
	}
	_, err := s.exec(ctx, "UPDATE forts SET active = (name = ?1)", name)
	return err
}

func (s *DB) AppForts(ctx context.Context) ([]domain.AppFort, error) {
	out := []domain.AppFort{}
	err := s.query(ctx, func(r *sql.Rows) error {
		var f domain.AppFort
		err := r.Scan(&f.Name, &f.Label, &f.Pylon, &f.Active)
		out = append(out, f)
		return err
	}, "SELECT name, label, pylon, active FROM app_forts ORDER BY name")
	return out, err
}

func (s *DB) SaveAppFort(ctx context.Context, f domain.AppFort) error {
	_, err := s.exec(ctx, `INSERT INTO app_forts (name, label, pylon) VALUES (?1, ?2, ?3)
		ON CONFLICT (name) DO UPDATE SET label = excluded.label, pylon = excluded.pylon`, f.Name, f.Label, f.Pylon)
	return err
}

func (s *DB) ActivateAppFort(ctx context.Context, name string) error {
	return dbErr(s.inTx(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, s.sql("INSERT INTO app_forts (name) VALUES (?1) ON CONFLICT (name) DO NOTHING"), name); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, s.sql("UPDATE app_forts SET active = (name = ?1)"), name)
		return err
	}))
}

func (s *DB) ForgetAppFort(ctx context.Context, name string) error {
	return dbErr(s.inTx(ctx, func(tx *sql.Tx) error {
		for _, q := range []string{
			"DELETE FROM app_forts WHERE name = ?1",
			"DELETE FROM notifications WHERE user_id = '' AND fort = ?1",
			"DELETE FROM preferences WHERE user_id = '' AND fort = ?1",
			"DELETE FROM notification_cursors WHERE user_id = '' AND fort_name = ?1",
		} {
			if _, err := tx.ExecContext(ctx, s.sql(q), name); err != nil {
				return err
			}
		}
		return nil
	}))
}

func (s *DB) AdoptRows(ctx context.Context, fort string) error {
	return dbErr(s.inTx(ctx, func(tx *sql.Tx) error {
		for _, q := range []string{
			"UPDATE notifications SET fort = ?1 WHERE user_id = '' AND fort = ''",
			"DELETE FROM preferences WHERE user_id = '' AND fort = '' AND service IN (SELECT service FROM preferences WHERE user_id = '' AND fort = ?1)",
			"UPDATE preferences SET fort = ?1 WHERE user_id = '' AND fort = ''",
		} {
			if _, err := tx.ExecContext(ctx, s.sql(q), fort); err != nil {
				return err
			}
		}
		return nil
	}))
}

func (s *DB) time(t domain.Time) any {
	if s.postgres {
		return t.UTC()
	}
	return t.DB()
}

func (s *DB) notificationArgs(n domain.Notification) []any {
	return []any{n.Service, n.Title, n.Body, string(n.Urgency), n.Route, s.time(n.CreatedAt), n.SourceID, n.SourceChannel, n.SourceChannelUUID,
		s.owner.UserID, s.owner.Fort}
}

func (s *DB) InsertNotification(ctx context.Context, n domain.Notification) (int64, error) {
	var id int64
	err := s.db.QueryRowContext(ctx, s.sql(`INSERT INTO notifications
		(service, title, body, urgency, route, created_at, source_id, source_channel, source_channel_uuid, user_id, fort)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) RETURNING id`), s.notificationArgs(n)...).Scan(&id)
	return id, dbErr(err)
}

func (s *DB) InsertNotificationIfNew(ctx context.Context, n domain.Notification) (int64, bool, error) {
	at := "TEXT"
	if s.postgres {
		at = "TIMESTAMPTZ"
	}
	var id int64
	err := s.db.QueryRowContext(ctx, s.sql(`INSERT INTO notifications
		(service, title, body, urgency, route, created_at, source_id, source_channel, source_channel_uuid, user_id, fort)
		SELECT CAST(?1 AS TEXT), CAST(?2 AS TEXT), CAST(?3 AS TEXT), CAST(?4 AS TEXT), CAST(?5 AS TEXT), CAST(?6 AS `+at+`),
		       CAST(?7 AS BIGINT), CAST(?8 AS TEXT), CAST(?9 AS TEXT), CAST(?10 AS TEXT), CAST(?11 AS TEXT)
		WHERE NOT EXISTS (
			SELECT 1 FROM notifications WHERE user_id = ?10 AND fort = ?11 AND service = ?1 AND source_id = ?7
			AND (source_channel_uuid = ?9
			     OR ((source_channel_uuid IS NULL OR ?9 IS NULL)
			         AND source_channel IS NOT DISTINCT FROM ?8 AND created_at = ?6)))
		RETURNING id`), s.notificationArgs(n)...).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false, nil
	}
	return id, err == nil, dbErr(err)
}

func (s *DB) notifications(ctx context.Context, rest string, args ...any) ([]domain.Notification, error) {
	out := []domain.Notification{}
	err := s.query(ctx, func(r *sql.Rows) error {
		var (
			n       domain.Notification
			urgency string
			created any
		)
		if err := r.Scan(&n.ID, &n.Service, &n.Title, &n.Body, &urgency, &n.Route, &n.Read, &created,
			&n.SourceID, &n.SourceChannel, &n.SourceChannelUUID); err != nil {
			return err
		}
		n.Urgency = domain.UrgencyFromWire(urgency)
		n.CreatedAt = readTime(created)
		out = append(out, n)
		return nil
	}, `SELECT id, service, title, body, urgency, route, read, created_at,
		source_id, source_channel, source_channel_uuid FROM notifications `+rest, args...)
	return out, err
}

func readTime(v any) domain.Time {
	switch v := v.(type) {
	case time.Time:
		return domain.Time{Time: v.UTC()}
	case []byte:
		return readTime(string(v))
	case string:
		if t, err := time.Parse(time.RFC3339Nano, v); err == nil {
			return domain.Time{Time: t.UTC()}
		}
	}
	return domain.Time{Time: time.Now().UTC()}
}

func (s *DB) ListNotifications(ctx context.Context, limit int64, beforeID *int64) ([]domain.Notification, error) {
	if beforeID != nil {
		return s.notifications(ctx, "WHERE user_id = ?1 AND fort = ?2 AND id < ?3 ORDER BY id DESC LIMIT ?4", s.owner.UserID, s.owner.Fort, *beforeID, limit)
	}
	return s.notifications(ctx, "WHERE user_id = ?1 AND fort = ?2 ORDER BY id DESC LIMIT ?3", s.owner.UserID, s.owner.Fort, limit)
}

func (s *DB) ListUnreadCritical(ctx context.Context, limit int64) ([]domain.Notification, error) {
	return s.notifications(ctx, `WHERE user_id = ?1 AND fort = ?2 AND read = ?3 AND urgency = 'critical'
		ORDER BY id DESC LIMIT ?4`, s.owner.UserID, s.owner.Fort, false, limit)
}

func (s *DB) UnreadCount(ctx context.Context) (int64, error) {
	var n int64
	err := s.db.QueryRowContext(ctx, s.sql("SELECT COUNT(*) FROM notifications WHERE user_id = ?1 AND fort = ?2 AND read = ?3"), s.owner.UserID, s.owner.Fort, false).Scan(&n)
	return n, dbErr(err)
}

func (s *DB) MarkRead(ctx context.Context, upToID int64) error {
	_, err := s.exec(ctx, `UPDATE notifications SET read = ?1
		WHERE user_id = ?2 AND fort = ?3 AND id <= ?4 AND read = ?5 AND urgency <> 'critical'`, true, s.owner.UserID, s.owner.Fort, upToID, false)
	return err
}

func (s *DB) MarkOneRead(ctx context.Context, id int64) (bool, error) {
	n, err := s.exec(ctx, "UPDATE notifications SET read = ?1 WHERE user_id = ?2 AND fort = ?3 AND id = ?4 AND read = ?5",
		true, s.owner.UserID, s.owner.Fort, id, false)
	return n > 0, err
}

func (s *DB) MarkSourceRead(ctx context.Context, service string, sourceID int64) ([]int64, error) {
	return s.ids(ctx, "UPDATE notifications SET read = ?1 WHERE user_id = ?2 AND fort = ?3 AND read = ?4 AND service = ?5 AND source_id = ?6 RETURNING id",
		true, s.owner.UserID, s.owner.Fort, false, service, sourceID)
}

func (s *DB) MarkReadBySource(ctx context.Context, service string, ch domain.SourceChannel, upTo int64) ([]int64, error) {
	return s.ids(ctx, `UPDATE notifications SET read = ?1
		WHERE user_id = ?7 AND fort = ?8 AND read = ?2 AND service = ?3 AND source_id IS NOT NULL AND source_id <= ?4
		  AND ((CAST(?5 AS TEXT) IS NOT NULL AND source_channel_uuid = CAST(?5 AS TEXT))
		       OR ((CAST(?5 AS TEXT) IS NULL OR source_channel_uuid IS NULL) AND source_channel = ?6))
		RETURNING id`, true, false, service, upTo, null(ch.UUID), ch.Name, s.owner.UserID, s.owner.Fort)
}

func (s *DB) Preference(ctx context.Context, service string) (domain.Level, error) {
	var l string
	err := s.db.QueryRowContext(ctx, s.sql("SELECT level FROM preferences WHERE user_id = ?1 AND fort = ?2 AND service = ?3"),
		s.owner.UserID, s.owner.Fort, service).Scan(&l)
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return domain.LevelFrom(l), dbErr(err)
}

func (s *DB) SetPreference(ctx context.Context, service string, l domain.Level) error {
	_, err := s.exec(ctx, `INSERT INTO preferences (user_id, fort, service, level) VALUES (?1, ?2, ?3, ?4)
		ON CONFLICT (user_id, fort, service) DO UPDATE SET level = excluded.level`, s.owner.UserID, s.owner.Fort, service, string(l))
	return err
}

func (s *DB) OIDCSession(ctx context.Context, fort string) (*domain.OIDCSession, error) {
	x := domain.OIDCSession{FortName: fort}
	err := s.db.QueryRowContext(ctx, s.sql(`SELECT server_url, issuer_url, client_id, redirect_uri,
		COALESCE(session_token,''), COALESCE(expires_at,''), COALESCE(identity_json,''), last_notification_id,
		COALESCE(pylon_url,''), COALESCE(oidc_token,''), COALESCE(oidc_refresh_token,''), COALESCE(owner_sub,'')
		FROM oidc_sessions WHERE fort_name = ?1`), fort).Scan(
		&x.ServerURL, &x.IssuerURL, &x.ClientID, &x.RedirectURI,
		&x.SessionToken, &x.ExpiresAt, &x.IdentityJSON, &x.LastNotificationID,
		&x.PylonURL, &x.OIDCToken, &x.OIDCRefreshToken, &x.OwnerSub)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(err)
	}
	return &x, nil
}

func (s *DB) OIDCSessions(ctx context.Context) ([]domain.OIDCSession, error) {
	var names []string
	err := s.query(ctx, func(r *sql.Rows) error {
		var name string
		err := r.Scan(&name)
		names = append(names, name)
		return err
	}, "SELECT fort_name FROM oidc_sessions ORDER BY fort_name")
	if err != nil {
		return nil, err
	}
	out := make([]domain.OIDCSession, 0, len(names))
	for _, name := range names {
		x, err := s.OIDCSession(ctx, name)
		if err != nil {
			return nil, err
		}
		if x != nil {
			out = append(out, *x)
		}
	}
	return out, nil
}

func (s *DB) UpsertOIDCSession(ctx context.Context, x domain.OIDCSession) error {
	return dbErr(s.upsertOIDCSession(ctx, s.db, x))
}

func (s *DB) upsertOIDCSession(ctx context.Context, db execer, x domain.OIDCSession) error {
	_, err := db.ExecContext(ctx, s.sql(`INSERT INTO oidc_sessions (fort_name, server_url, issuer_url, client_id, redirect_uri,
		session_token, expires_at, identity_json, last_notification_id, pylon_url, oidc_token, oidc_refresh_token, owner_sub)
		VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
		ON CONFLICT (fort_name) DO UPDATE SET server_url = excluded.server_url, issuer_url = excluded.issuer_url,
		client_id = excluded.client_id, redirect_uri = excluded.redirect_uri, session_token = excluded.session_token,
		expires_at = excluded.expires_at, identity_json = excluded.identity_json,
		last_notification_id = excluded.last_notification_id, pylon_url = excluded.pylon_url,
		oidc_token = excluded.oidc_token, oidc_refresh_token = excluded.oidc_refresh_token, owner_sub = excluded.owner_sub`),
		x.FortName, x.ServerURL, x.IssuerURL, x.ClientID, x.RedirectURI,
		null(x.SessionToken), null(x.ExpiresAt), null(x.IdentityJSON), x.LastNotificationID,
		null(x.PylonURL), null(x.OIDCToken), null(x.OIDCRefreshToken), null(x.OwnerSub))
	return err
}

func (s *DB) DeleteOIDCSession(ctx context.Context, fort string) error {
	return dbErr(s.inTx(ctx, func(tx *sql.Tx) error { return s.deleteOIDCSession(ctx, tx, fort) }))
}

func (s *DB) deleteOIDCSession(ctx context.Context, tx *sql.Tx, fort string) error {
	if _, err := tx.ExecContext(ctx, s.sql("DELETE FROM oidc_sessions WHERE fort_name = ?1"), fort); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, s.sql("DELETE FROM notification_cursors WHERE fort_name = ?1 AND user_id = ?2"), fort, s.owner.UserID)
	return err
}

// NotificationCursor: the zero Owner's for Sharkfin lives in the OIDC session, so it is reset with
// it when the Sharkfin server changes. Every other one has its own row.
func (s *DB) NotificationCursor(ctx context.Context, fort, service string) (int64, error) {
	q, args := "SELECT last_notification_id FROM notification_cursors WHERE fort_name = ?1 AND service = ?2 AND user_id = ?3", []any{fort, service, s.owner.UserID}
	if service == domain.SharkfinService && s.owner.Local() {
		q, args = "SELECT last_notification_id FROM oidc_sessions WHERE fort_name = ?1", args[:1]
	}
	var id int64
	err := s.db.QueryRowContext(ctx, s.sql(q), args...).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, nil
	}
	return id, dbErr(err)
}

func (s *DB) UpdateNotificationCursor(ctx context.Context, fort, service string, lastID int64) error {
	if service == domain.SharkfinService && s.owner.Local() {
		_, err := s.exec(ctx, "UPDATE oidc_sessions SET last_notification_id = ?1 WHERE fort_name = ?2 AND last_notification_id < ?1", lastID, fort)
		return err
	}
	_, err := s.exec(ctx, `INSERT INTO notification_cursors (fort_name, service, last_notification_id, user_id) VALUES (?1, ?2, ?3, ?4)
		ON CONFLICT (user_id, fort_name, service) DO UPDATE SET last_notification_id = excluded.last_notification_id
		WHERE notification_cursors.last_notification_id < excluded.last_notification_id`, fort, service, lastID, s.owner.UserID)
	return err
}

func (s *DB) ShellPreferences(ctx context.Context) (map[string]string, error) {
	q, args := "SELECT key, value FROM shell_preferences", []any{}
	if !s.owner.Local() {
		q, args = "SELECT key, value FROM user_shell_preferences WHERE user_id = ?1 AND fort = ?2", []any{s.owner.UserID, s.owner.Fort}
	}
	out := map[string]string{}
	err := s.query(ctx, func(r *sql.Rows) error {
		var k, v string
		err := r.Scan(&k, &v)
		out[k] = v
		return err
	}, q, args...)
	return out, err
}

func (s *DB) UpdateShellPreferences(ctx context.Context, changes map[string]*string) error {
	remove := "DELETE FROM shell_preferences WHERE key = ?1"
	set := "INSERT INTO shell_preferences (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value"
	var owner []any
	if !s.owner.Local() {
		remove = "DELETE FROM user_shell_preferences WHERE user_id = ?1 AND fort = ?2 AND key = ?3"
		set = `INSERT INTO user_shell_preferences (user_id, fort, key, value) VALUES (?1, ?2, ?3, ?4)
			ON CONFLICT (user_id, fort, key) DO UPDATE SET value = excluded.value`
		owner = []any{s.owner.UserID, s.owner.Fort}
	}
	return dbErr(s.inTx(ctx, func(tx *sql.Tx) error {
		// In order, so that two requests of a user never wait for each other's rows.
		for _, k := range slices.Sorted(maps.Keys(changes)) {
			q, args := remove, append(slices.Clone(owner), k)
			if v := changes[k]; v != nil {
				q, args = set, append(args, *v)
			}
			if _, err := tx.ExecContext(ctx, s.sql(q), args...); err != nil {
				return err
			}
		}
		return nil
	}))
}

func (s *DB) ClientID(ctx context.Context) (string, error) {
	random := make([]byte, 16)
	rand.Read(random) // never fails
	// The first one stays, whoever else asks at the same time.
	if _, err := s.exec(ctx, "INSERT INTO app_client (one, client_id) VALUES (1, ?1) ON CONFLICT (one) DO NOTHING",
		base64.RawURLEncoding.EncodeToString(random)); err != nil {
		return "", err
	}
	var id string
	err := s.db.QueryRowContext(ctx, "SELECT client_id FROM app_client").Scan(&id)
	return id, dbErr(err)
}
