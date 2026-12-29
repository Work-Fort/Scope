// SPDX-License-Identifier: Apache-2.0

package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoad(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", dir)
	t.Setenv("XDG_DATA_HOME", dir)
	c, err := Load()
	if err != nil || c.Listen != "127.0.0.1:16100" || c.Database != filepath.Join(dir, "workfort", "scope.db") || len(c.Forts) != 0 {
		t.Fatalf("without a file: %+v, %v", c, err)
	}
	write := func(s string) {
		os.MkdirAll(Dir(), 0o755)
		if err := os.WriteFile(filepath.Join(Dir(), "config.yaml"), []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("listen: 0.0.0.0:1\npublic_origin: https://scope.example\nunknown: 1\nforts:\n  b:\n    local: false\n    pylon: https://p/\n    passport_url: ' https://id/ '\n  a:\n    embedded: true\n    services:\n      - url: http://s\n")
	c, err = Load()
	if err != nil {
		t.Fatal(err)
	}
	f := c.DomainForts()
	if len(f) != 2 || f[0].Name != "a" || !f[0].Local || f[0].Services[0].URL != "http://s" || f[1].Local || f[1].PylonURL() != "https://p" ||
		!f[0].Embedded || f[1].Embedded {
		t.Errorf("forts: %+v", f)
	}
	if u := c.PassportURLs(); len(u) != 1 || u["b"] != "https://id" || c.Listen != "0.0.0.0:1" || c.PublicOrigin != "https://scope.example" {
		t.Errorf("sign-in services %v, listen %s", u, c.Listen)
	}
	write("forts: [")
	if _, err := Load(); err == nil {
		t.Error("a broken file loads")
	}
}
