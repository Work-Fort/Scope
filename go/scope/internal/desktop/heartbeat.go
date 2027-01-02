// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"context"
	"log/slog"
	"time"
)

const (
	beatEvery = 10 * time.Second
	beatLimit = 10 * time.Second
	// traceAgain keeps a part that hangs again and again from filling the log.
	traceAgain = 10 * time.Minute
)

// Heartbeat asks a part of WorkFort for a sign of life again and again until ctx ends.
// One that doesn't answer in time goes to the log, with all stacks, and so does its
// return. ask calls sent when the question is on its way, and answered with the answer;
// both may come from any goroutine.
func Heartbeat(ctx context.Context, part string, ask func(sent, answered func()), trace func(why string)) {
	var traced time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(beatEvery):
		}
		sent, answered := make(chan struct{}, 1), make(chan struct{}, 1)
		ask(func() { sent <- struct{}{} }, func() { answered <- struct{}{} })
		select {
		case <-ctx.Done():
			return
		case <-sent:
		}
		start := time.Now()
		select {
		case <-ctx.Done():
			return
		case <-answered:
			continue
		case <-time.After(beatLimit):
		}
		slog.Warn("no sign of life", "part", part, "for", beatLimit)
		if traced.IsZero() || time.Since(traced) >= traceAgain {
			traced = time.Now()
			trace("no sign of life from the " + part)
		}
		select {
		case <-ctx.Done():
			return
		case <-answered:
			slog.Warn("a sign of life again", "part", part, "after", time.Since(start).Round(time.Millisecond))
		}
	}
}
