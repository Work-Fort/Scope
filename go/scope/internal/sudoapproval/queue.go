// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"context"
	"sync"
)

// queue is a channel without a limit: who puts something in holds a lock.
type queue[T any] struct {
	mu    sync.Mutex
	items []T
	more  chan struct{}
}

func newQueue[T any]() *queue[T] { return &queue[T]{more: make(chan struct{}, 1)} }

func (q *queue[T]) put(items ...T) {
	q.mu.Lock()
	q.items = append(q.items, items...)
	q.mu.Unlock()
	signal(q.more)
}

// take returns what is there now; q.more says when to look.
func (q *queue[T]) take() []T {
	q.mu.Lock()
	defer q.mu.Unlock()
	items := q.items
	q.items = nil
	return items
}

// each runs f for everything put in, in order, until ctx ends.
func (q *queue[T]) each(ctx context.Context, f func(T)) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-q.more:
		}
		for _, item := range q.take() {
			if ctx.Err() != nil {
				return
			}
			f(item)
		}
	}
}

// signal wakes whoever waits on c, now or next time.
func signal(c chan struct{}) {
	select {
	case c <- struct{}{}:
	default:
	}
}

// guarded is a value behind a lock that a caller can give up waiting for.
type guarded[T any] struct {
	lock  chan struct{}
	value T // only while locked
}

func newGuarded[T any]() *guarded[T] { return &guarded[T]{lock: make(chan struct{}, 1)} }

// acquire returns false when ctx ended first.
func (g *guarded[T]) acquire(ctx context.Context) bool {
	select {
	case g.lock <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

func (g *guarded[T]) release() { <-g.lock }
