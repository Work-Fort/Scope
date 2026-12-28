// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"errors"
	"fmt"
	"maps"
	"slices"

	"github.com/pelletier/go-toml/v2"
)

// table reads the settings of a TOML table one by one. It notes the first mistake, and in
// the end what nobody asked for: names count exactly, and an unknown one is a mistake.
type table struct {
	in  map[string]any
	err error
}

func parseTOML(text string) (*table, error) {
	in := map[string]any{}
	if err := toml.Unmarshal([]byte(text), &in); err != nil {
		return nil, err
	}
	return &table{in: in}, nil
}

func (t *table) fail(format string, args ...any) {
	if t.err == nil {
		t.err = fmt.Errorf(format, args...)
	}
}

// take is a setting of the type V. Not ok: it isn't there, or it is of another type.
func take[V any](t *table, name string, required bool) (v V, ok bool) {
	raw, there := t.in[name]
	delete(t.in, name)
	if !there {
		if required {
			t.fail("missing field `%s`", name)
		}
		return v, false
	}
	if v, ok = raw.(V); !ok {
		t.fail("%s has a value of the wrong type", name)
	}
	return v, ok
}

func optional[V any](t *table, name string, usual V) V {
	if v, ok := take[V](t, name, false); ok {
		return v
	}
	return usual
}

func (t *table) need(name string) string { s, _ := take[string](t, name, true); return s }

func (t *table) number(name string, usual uint64) uint64 {
	n := optional(t, name, int64(usual))
	if n < 0 {
		t.fail("%s must not be negative", name)
	}
	return uint64(n)
}

func (t *table) texts(name string, required bool) []string {
	list, _ := take[[]any](t, name, required)
	texts := make([]string, 0, len(list))
	for _, v := range list {
		s, ok := v.(string)
		if !ok {
			t.fail("%s has a value of the wrong type", name)
		}
		texts = append(texts, s)
	}
	return texts
}

func (t *table) end() error {
	if t.err == nil && len(t.in) > 0 {
		return fmt.Errorf("unknown field `%s`", slices.Sorted(maps.Keys(t.in))[0])
	}
	return t.err
}

var errNotTable = errors.New("not a table")
