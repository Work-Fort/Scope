// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"encoding/json"
	"reflect"
	"testing"
)

// The cases of scope-core's wire tests.
func TestCeremonyOrigins(t *testing.T) {
	const origin = `[{"id":"keys","origin":"https://keys.fort.example","rp_id":"keys.fort.example","revision":"7"}]`
	out, err := CeremonyOrigins([]byte(`{"services":[{"name":"flow","base_url":"http://flow.internal"}],"ceremony_origins":` + origin + `}`))
	var got, want any
	json.Unmarshal(out, &got)
	json.Unmarshal([]byte(`{"ceremony_origins":`+origin+`}`), &want)
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("%s, %v: only the origins may be passed on", out, err)
	}
	if out, err := CeremonyOrigins([]byte(`{"services":[]}`)); err != nil || string(out) != "{}" {
		t.Errorf("an older Pylon: %s, %v", out, err)
	}
	for _, bad := range []string{"[]", "not json", `{"passport_url":"https://id.example"}`, `{"ceremony_origins":[{"id":5}]}`} {
		if _, err := CeremonyOrigins([]byte(bad)); err == nil {
			t.Errorf("%s was accepted", bad)
		}
	}
}

func TestServices(t *testing.T) {
	o, err := ParseObject([]byte(`{"services":[{"name":"a","base_url":"http://a","connected":true,"future":{"x":1},"version":null},{"name":"h","base_url":"http://h","project_id":"p"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	s, err := Services(o)
	if err != nil || len(s) != 2 || s[0].Name != "a" || !s[0].FromPylon || s[0].Hosted() || s[0].Version != nil || !s[1].Hosted() {
		t.Errorf("%+v, %v", s, err)
	}
	probed, err := ServiceFromManifest([]byte(`{"name":"a","label":"A","route":"/a"}`), "http://a", true)
	if err != nil || probed.FromPylon || probed.MayGetUserToken() {
		t.Errorf("a probed service counts as Pylon's: %+v, %v", probed, err)
	}
}
