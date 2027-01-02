// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"database/sql"
	"fmt"
	"net/url"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

// chatTime is when a message was sent, and commentTime when a comment was made.
type (
	chatTime    struct{ channel, seq, at string }
	commentTime struct{ id, at string }
)

// movedAt is when the items were made and moved.
const movedAt = "8:15"

// clock is a time of day, such as "9:12", on the day of now and in its zone.
func clock(now time.Time, at string) (time.Time, error) {
	t, err := time.Parse("15:04", at)
	if err != nil {
		return time.Time{}, err
	}
	y, m, d := now.Date()
	return time.Date(y, m, d, t.Hour(), t.Minute(), 0, 0, now.Location()), nil
}

// checkTime refuses to make messages that would be from the future.
func checkTime(now time.Time) error {
	last, err := clock(now, answerAt)
	if err == nil && now.Before(last) {
		err = fmt.Errorf("it is %s here, and the sample messages go on until %s; wait, or set TZ to a zone where it is later", now.Format("15:04"), answerAt)
	}
	return err
}

// setTimes spreads the messages and comments over the morning. The services give everything
// the time at which it arrives and take no other, so this changes their databases.
func (f *fort) setTimes(ctx context.Context, now time.Time) error {
	err := f.change(ctx, "sharkfin", func(tx *sql.Tx) error {
		for _, m := range f.chatTimes {
			t, err := clock(now, m.at)
			if err != nil {
				return err
			}
			if err := one(tx.ExecContext(ctx, `UPDATE messages SET created_at = ? WHERE seq = ? AND channel_id = (SELECT id FROM channels WHERE name = ?)`,
				t.UTC().Format(time.DateTime), m.seq, m.channel)); err != nil {
				return fmt.Errorf("message %s of %s: %w", m.seq, m.channel, err)
			}
		}
		// With -answered the card also says when.
		answered, err := clock(now, answerAt)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `UPDATE message_prompt_responses SET responded_at = ?`, answered.UTC().Format(time.DateTime))
		return err
	})
	if err != nil {
		return err
	}
	return f.change(ctx, "flow", func(tx *sql.Tx) error {
		moved, err := clock(now, movedAt)
		if err != nil {
			return err
		}
		for _, q := range []string{`UPDATE work_items SET created_at = ?`, `UPDATE transition_history SET timestamp = ?`, `UPDATE approvals SET timestamp = ?`} {
			if _, err := tx.ExecContext(ctx, q, moved.UTC().String()); err != nil {
				return err
			}
		}
		for _, c := range f.commentTimes {
			t, err := clock(now, c.at)
			if err != nil {
				return err
			}
			if err := one(tx.ExecContext(ctx, `UPDATE work_item_comments SET created_at = ? WHERE id = ?`, t.UTC().String(), c.id)); err != nil {
				return fmt.Errorf("comment %s: %w", c.id, err)
			}
		}
		return nil
	})
}

// change runs do on the database of a service, which may be running.
func (f *fort) change(ctx context.Context, service string, do func(*sql.Tx) error) error {
	file := url.URL{Scheme: "file", Path: filepath.Join(f.dir, "data", service, service+".db"), RawQuery: "mode=rw&_pragma=busy_timeout(10000)&_txlock=immediate"}
	db, err := sql.Open("sqlite", file.String())
	if err != nil {
		return err
	}
	defer db.Close()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err := do(tx); err != nil {
		return fmt.Errorf("times in %s: %w", service, err)
	}
	return tx.Commit()
}

// one makes sure that a change hit exactly one row.
func one(r sql.Result, err error) error {
	if err != nil {
		return err
	}
	if n, err := r.RowsAffected(); err != nil || n != 1 {
		return fmt.Errorf("%d rows changed, not 1 (%v)", n, err)
	}
	return nil
}
