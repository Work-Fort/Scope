// SPDX-License-Identifier: Apache-2.0

package domain

import (
	"context"
	"errors"
)

// ErrNotFound is wrapped by lookups of something that isn't stored.
var ErrNotFound = errors.New("not found")

// OIDCSession is a fort's stored sign-in: the desktop and mobile apps restore
// it after a restart. Empty strings are stored as NULL.
type OIDCSession struct {
	FortName, ServerURL, IssuerURL, ClientID, RedirectURI string

	SessionToken, ExpiresAt, IdentityJSON string
	LastNotificationID                    int64
	PylonURL, OIDCToken, OIDCRefreshToken string
	// OwnerSub is who signed in: whose the fort's outbox is. It outlives an expired session,
	// and is "" in sign-ins from before the outbox. See account.Account.Owner.
	OwnerSub string
}

// SourceChannel is the upstream channel a dismiss frame names. Rows without a
// stored UUID, and frames without one, are matched by name.
type SourceChannel struct{ Name, UUID string }

// Store is Scope's database, shared with the Rust implementation.
type Store interface {
	Ping(ctx context.Context) error
	Close() error

	// ForOwner is the same store, working on the notifications, preferences and
	// replay cursors of o only. An opened store works on the zero Owner's.
	ForOwner(o Owner) Store

	ListForts(ctx context.Context) ([]Fort, error)
	GetFort(ctx context.Context, name string) (Fort, error)
	UpsertFort(ctx context.Context, f Fort) error
	DeleteFort(ctx context.Context, name string) error
	// ActiveFort is "" when none is.
	ActiveFort(ctx context.Context) (string, error)
	SetActiveFort(ctx context.Context, name string) error

	// AppForts are the forts that the user of an app added, named or opened, by name.
	// They are kept apart from the configured ones, which a web server may share.
	AppForts(ctx context.Context) ([]AppFort, error)
	// SaveAppFort stores the label and the address; it leaves Active alone.
	SaveAppFort(ctx context.Context, f AppFort) error
	// ActivateAppFort makes name the one fort that the app shows.
	ActivateAppFort(ctx context.Context, name string) error
	// ForgetAppFort deletes the fort with the zero user's notifications,
	// preferences and replay cursors of it, but not its sign-in.
	ForgetAppFort(ctx context.Context, name string) error
	// AdoptRows gives the zero user's rows that name no fort, from before apps had
	// several, to fort.
	AdoptRows(ctx context.Context, fort string) error

	InsertNotification(ctx context.Context, n Notification) (int64, error)
	// InsertNotificationIfNew stores nothing and reports false when the same
	// upstream message is already there: services replay messages.
	InsertNotificationIfNew(ctx context.Context, n Notification) (id int64, isNew bool, err error)
	// ListNotifications returns the newest first; beforeID 0 starts at the top.
	ListNotifications(ctx context.Context, limit int64, beforeID *int64) ([]Notification, error)
	ListUnreadCritical(ctx context.Context, limit int64) ([]Notification, error)
	UnreadCount(ctx context.Context) (int64, error)
	// MarkRead marks everything up to an ID read, except critical ones.
	MarkRead(ctx context.Context, upToID int64) error
	MarkOneRead(ctx context.Context, id int64) (changed bool, err error)
	MarkSourceRead(ctx context.Context, service string, sourceID int64) ([]int64, error)
	MarkReadBySource(ctx context.Context, service string, ch SourceChannel, upToSourceID int64) ([]int64, error)

	Preference(ctx context.Context, service string) (Level, error)
	SetPreference(ctx context.Context, service string, l Level) error

	// ShellPreferences are the shell's own settings: opaque text by key. On the web
	// server each user has their own. In the apps they are those of the one user of
	// the machine, for all forts.
	ShellPreferences(ctx context.Context) (map[string]string, error)
	// UpdateShellPreferences stores all changes or none; nil deletes a key.
	UpdateShellPreferences(ctx context.Context, changes map[string]*string) error

	// ClientID is the random name of this installation of an app, for the user's forts:
	// 22 characters of base64url, made at the first call. It says nothing about the
	// hardware, and isn't among the preferences, which the page can read and change.
	ClientID(ctx context.Context) (string, error)

	// OIDCSession returns nil when the fort has none.
	OIDCSession(ctx context.Context, fort string) (*OIDCSession, error)
	// OIDCSessions are those of all forts, also the signed-out ones, by fort name.
	OIDCSessions(ctx context.Context) ([]OIDCSession, error)
	UpsertOIDCSession(ctx context.Context, s OIDCSession) error
	DeleteOIDCSession(ctx context.Context, fort string) error

	// SignIn stores s and wipes what other owners have in the fort's outbox, all or
	// nothing. If that is more than discard items it changes nothing and returns how many.
	SignIn(ctx context.Context, s OIDCSession, discard int) (waiting int, err error)
	// SignOut forgets the fort's tokens, or with forget its whole sign-in, and wipes its
	// outbox. discard and waiting are as in SignIn, for the items of every owner.
	SignOut(ctx context.Context, fort string, discard int, forget bool) (waiting int, err error)

	// OpenOutbox returns the fort's epoch and the items of o, oldest first.
	OpenOutbox(ctx context.Context, o Outbox) (epoch int64, items []OutboxItem, err error)
	// PutOutboxItem has x on the disk when it returns nil. The same item again is fine. Else
	// it is one of the ErrOutbox errors, and nothing was stored or deleted.
	PutOutboxItem(ctx context.Context, o Outbox, x OutboxItem) error
	RemoveOutboxItem(ctx context.Context, o Outbox, id string) error
	// OutboxWaiting counts the items of a fort, of every owner and service.
	OutboxWaiting(ctx context.Context, fort string) (int, error)

	// Replay cursors, one per service and owner; they never go down. The zero
	// Owner's Sharkfin cursor is the OIDC session's LastNotificationID.
	NotificationCursor(ctx context.Context, fort, service string) (int64, error)
	UpdateNotificationCursor(ctx context.Context, fort, service string, lastID int64) error
}
