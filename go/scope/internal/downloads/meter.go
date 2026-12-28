// SPDX-License-Identifier: Apache-2.0

package downloads

import (
	"math"
	"time"
)

const (
	// progressInterval is the least time between two progress events.
	progressInterval = 500 * time.Millisecond
	// refreshInterval: bytes that moved are reported at least this often, even
	// within the same percent. A large file would otherwise show an old speed.
	refreshInterval = 2 * time.Second
	// stallAfter: without a byte for this long, the last speed no longer holds.
	stallAfter = 5 * time.Second

	speedSample    = 500 * time.Millisecond // least time one sample covers
	speedSmoothing = 3 * time.Second        // how long an old speed keeps its weight
)

// progress is what a running download has written so far. total and speed are nil
// while unknown; speed is never 0.
type progress struct {
	downloaded uint64
	total      *uint64
	speed      *uint64
}

// percent is the whole percent done, -1 if the size isn't known.
func (p progress) percent() int {
	if p.total == nil || *p.total == 0 {
		return -1
	}
	return int(float64(min(p.downloaded, *p.total)) * 100 / float64(*p.total))
}

// speedMeter is a moving average that weighs each sample by the time it covers,
// so the size and pace of the chunks don't matter.
type speedMeter struct {
	at     time.Time // start of the current sample
	bytes  uint64    // written by then
	rate   float64
	marked bool
	known  bool
}

// record notes that downloaded bytes are written at now. The first call, also
// after reset, only starts the clock, so waiting for the server doesn't count.
func (s *speedMeter) record(downloaded uint64, now time.Time) {
	if !s.marked {
		s.at, s.bytes, s.marked = now, downloaded, true
		return
	}
	elapsed := now.Sub(s.at)
	if elapsed < speedSample {
		return
	}
	sample := 0.0
	if downloaded > s.bytes {
		sample = float64(downloaded-s.bytes) / elapsed.Seconds()
	}
	if s.known {
		keep := math.Exp(-elapsed.Seconds() / speedSmoothing.Seconds())
		sample = s.rate*keep + sample*(1-keep)
	}
	s.rate, s.known = sample, true
	s.at, s.bytes = now, downloaded
}

func (s *speedMeter) perSecond() *uint64 {
	if r := math.Round(s.rate); s.known && r > 0 {
		v := uint64(r)
		return &v
	}
	return nil
}

// reset forgets the speed (reconnecting, stalled) and tells whether one was known.
func (s *speedMeter) reset() bool {
	known := s.perSecond() != nil
	*s = speedMeter{}
	return known
}

// throttle limits progress events: at most one per progressInterval, and with a
// known size only when the whole percentage moved or refreshInterval passed.
type throttle struct {
	any     bool
	at      time.Time
	percent int
	bytes   uint64
}

// due tells whether p should be reported at now, and remembers it if so.
func (t *throttle) due(p progress, now time.Time) bool {
	pct := p.percent()
	if t.any {
		since := now.Sub(t.at)
		if since < progressInterval || t.bytes == p.downloaded ||
			pct >= 0 && t.percent == pct && since < refreshInterval {
			return false
		}
	}
	*t = throttle{true, now, pct, p.downloaded}
	return true
}
