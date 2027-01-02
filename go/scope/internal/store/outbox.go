// SPDX-License-Identifier: Apache-2.0

package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// Only the apps use these tables, so they are not among the migrations. An epoch outlives
// its fort: one that is added again must not take writes from before.
const (
	outboxItems = `CREATE TABLE IF NOT EXISTS outbox_items (fort TEXT NOT NULL, owner_sub TEXT NOT NULL, service TEXT NOT NULL,
	id TEXT NOT NULL, position BIGINT NOT NULL, payload TEXT NOT NULL, bytes BIGINT NOT NULL, created_at TEXT NOT NULL,
	PRIMARY KEY (fort, owner_sub, service, id))`
	outboxEpochs = "CREATE TABLE IF NOT EXISTS outbox_epochs (fort TEXT PRIMARY KEY, epoch BIGINT NOT NULL)"
)

// epoch reads a fort's epoch and, as it writes, keeps others from the fort's outbox until
// the transaction ends.
func (s *DB) epoch(ctx context.Context, tx *sql.Tx, fort string) (n int64, err error) {
	err = tx.QueryRowContext(ctx, s.sql(`INSERT INTO outbox_epochs (fort, epoch) VALUES (?1, 0)
		ON CONFLICT (fort) DO UPDATE SET epoch = outbox_epochs.epoch RETURNING epoch`), fort).Scan(&n)
	return n, err
}

func (s *DB) nextEpoch(ctx context.Context, tx *sql.Tx, fort string) error {
	_, err := tx.ExecContext(ctx, s.sql("UPDATE outbox_epochs SET epoch = epoch + 1 WHERE fort = ?1"), fort)
	return err
}

// durable is inTx whose commit is on the disk when it returns, also if the power fails.
func (s *DB) durable(ctx context.Context, f func(*sql.Tx) error) error {
	if s.postgres {
		return s.inTx(ctx, f)
	}
	c, err := s.db.Conn(ctx)
	if err != nil {
		return err
	}
	defer c.Close()
	if _, err := c.ExecContext(ctx, "PRAGMA synchronous = FULL"); err != nil {
		return err
	}
	defer c.ExecContext(context.WithoutCancel(ctx), "PRAGMA synchronous = NORMAL")
	tx, err := c.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := f(tx); err != nil {
		return err
	}
	return tx.Commit()
}

// outboxErr leaves the outbox's own errors as they are.
func outboxErr(err error) error {
	for _, own := range []error{domain.ErrOutboxStale, domain.ErrOutboxFull, domain.ErrOutboxTooLarge, domain.ErrOutboxConflict} {
		if errors.Is(err, own) {
			return err
		}
	}
	return dbErr(err)
}

func (s *DB) OpenOutbox(ctx context.Context, o domain.Outbox) (epoch int64, items []domain.OutboxItem, err error) {
	items = []domain.OutboxItem{}
	err = s.inTx(ctx, func(tx *sql.Tx) error {
		if epoch, err = s.epoch(ctx, tx, o.Fort); err != nil {
			return err
		}
		rows, err := tx.QueryContext(ctx, s.sql(`SELECT id, payload, created_at FROM outbox_items
			WHERE fort = ?1 AND owner_sub = ?2 AND service = ?3 ORDER BY position`), o.Fort, o.Owner, o.Service)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var x domain.OutboxItem
			var payload, created string
			if err := rows.Scan(&x.ID, &payload, &created); err != nil {
				return err
			}
			x.Payload, x.CreatedAt = json.RawMessage(payload), readTime(created)
			items = append(items, x)
		}
		return rows.Err()
	})
	return epoch, items, dbErr(err)
}

func (s *DB) PutOutboxItem(ctx context.Context, o domain.Outbox, x domain.OutboxItem) error {
	if len(x.Payload) > domain.OutboxItemBytes {
		return domain.ErrOutboxTooLarge
	}
	return outboxErr(s.durable(ctx, func(tx *sql.Tx) error {
		if now, err := s.epoch(ctx, tx, o.Fort); err != nil {
			return err
		} else if now != o.Epoch {
			return domain.ErrOutboxStale
		}
		var stored string
		err := tx.QueryRowContext(ctx, s.sql("SELECT payload FROM outbox_items WHERE fort = ?1 AND owner_sub = ?2 AND service = ?3 AND id = ?4"),
			o.Fort, o.Owner, o.Service, x.ID).Scan(&stored)
		if err == nil {
			if stored != string(x.Payload) {
				return domain.ErrOutboxConflict
			}
			return nil // asked again, as the answer got lost
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		var items, bytes, last int64
		if err := tx.QueryRowContext(ctx, s.sql(`SELECT COUNT(*), CAST(COALESCE(SUM(bytes), 0) AS BIGINT), COALESCE(MAX(position), 0)
			FROM outbox_items WHERE fort = ?1 AND service = ?2`), o.Fort, o.Service).Scan(&items, &bytes, &last); err != nil {
			return err
		}
		if items >= domain.OutboxServiceItems || bytes+int64(len(x.Payload)) > domain.OutboxServiceBytes {
			return domain.ErrOutboxFull
		}
		_, err = tx.ExecContext(ctx, s.sql(`INSERT INTO outbox_items (fort, owner_sub, service, id, position, payload, bytes, created_at)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`), o.Fort, o.Owner, o.Service, x.ID, last+1, string(x.Payload), len(x.Payload), x.CreatedAt.DB())
		return err
	}))
}

func (s *DB) RemoveOutboxItem(ctx context.Context, o domain.Outbox, id string) error {
	return outboxErr(s.inTx(ctx, func(tx *sql.Tx) error {
		if now, err := s.epoch(ctx, tx, o.Fort); err != nil {
			return err
		} else if now != o.Epoch {
			return domain.ErrOutboxStale
		}
		_, err := tx.ExecContext(ctx, s.sql("DELETE FROM outbox_items WHERE fort = ?1 AND owner_sub = ?2 AND service = ?3 AND id = ?4"),
			o.Fort, o.Owner, o.Service, id)
		return err
	}))
}

func (s *DB) OutboxWaiting(ctx context.Context, fort string) (n int, err error) {
	err = s.db.QueryRowContext(ctx, s.sql("SELECT COUNT(*) FROM outbox_items WHERE fort = ?1"), fort).Scan(&n)
	return n, dbErr(err)
}

// wipe deletes the items of fort that aren't keep's, "" for all, unless they are more than
// discard. Then it changes nothing and returns how many there are.
func (s *DB) wipe(ctx context.Context, tx *sql.Tx, fort, keep string, discard int) (waiting int, err error) {
	if _, err = s.epoch(ctx, tx, fort); err != nil {
		return 0, err
	}
	if err = tx.QueryRowContext(ctx, s.sql("SELECT COUNT(*) FROM outbox_items WHERE fort = ?1 AND owner_sub <> ?2"), fort, keep).Scan(&waiting); err != nil || waiting > discard {
		return waiting, err
	}
	_, err = tx.ExecContext(ctx, s.sql("DELETE FROM outbox_items WHERE fort = ?1 AND owner_sub <> ?2"), fort, keep)
	return 0, err
}

func (s *DB) SignIn(ctx context.Context, x domain.OIDCSession, discard int) (waiting int, err error) {
	err = s.inTx(ctx, func(tx *sql.Tx) error {
		if waiting, err = s.wipe(ctx, tx, x.FortName, x.OwnerSub, discard); err != nil || waiting > 0 {
			return err
		}
		var before string
		err := tx.QueryRowContext(ctx, s.sql("SELECT COALESCE(owner_sub, '') FROM oidc_sessions WHERE fort_name = ?1"), x.FortName).Scan(&before)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if before != x.OwnerSub || before == "" {
			if err := s.nextEpoch(ctx, tx, x.FortName); err != nil {
				return err
			}
		}
		return s.upsertOIDCSession(ctx, tx, x)
	})
	return waiting, dbErr(err)
}

func (s *DB) SignOut(ctx context.Context, fort string, discard int, forget bool) (waiting int, err error) {
	err = s.inTx(ctx, func(tx *sql.Tx) error {
		if waiting, err = s.wipe(ctx, tx, fort, "", discard); err != nil || waiting > 0 {
			return err
		}
		if err := s.nextEpoch(ctx, tx, fort); err != nil {
			return err
		}
		if forget {
			return s.deleteOIDCSession(ctx, tx, fort)
		}
		_, err := tx.ExecContext(ctx, s.sql(`UPDATE oidc_sessions SET session_token = NULL, expires_at = NULL, identity_json = NULL,
			oidc_token = NULL, oidc_refresh_token = NULL, owner_sub = NULL WHERE fort_name = ?1`), fort)
		return err
	})
	return waiting, dbErr(err)
}
