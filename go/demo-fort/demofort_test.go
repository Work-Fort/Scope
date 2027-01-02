// SPDX-License-Identifier: Apache-2.0

package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
)

const verifier = "a-verifier-that-only-the-app-knows"

func signInServer(t *testing.T) (*httptest.Server, *signIn, url.Values) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	s := newSignIn("https://fort.example:1", "right", key)
	mux := http.NewServeMux()
	s.routes(mux)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	sum := sha256.Sum256([]byte(verifier))
	return srv, s, url.Values{"client_id": {clientID}, "redirect_uri": {appRedirect}, "response_type": {"code"}, "state": {"st"}, "nonce": {"no"},
		"code_challenge_method": {"S256"}, "code_challenge": {base64.RawURLEncoding.EncodeToString(sum[:])}}
}

func post(t *testing.T, target string, form url.Values) (*http.Response, map[string]any) {
	c := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := c.PostForm(target, form)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var body map[string]any
	json.NewDecoder(resp.Body).Decode(&body) // a page isn't JSON
	return resp, body
}

func TestSignIn(t *testing.T) {
	srv, s, q := signInServer(t)
	code := func() string {
		resp, _ := post(t, srv.URL+"/sign-in?"+q.Encode(), url.Values{"username": {"maya"}, "password": {"right"}})
		u, err := url.Parse(resp.Header.Get("Location"))
		if err != nil || resp.StatusCode != http.StatusSeeOther || u.Scheme != "workfort" || u.Query().Get("state") != "st" {
			t.Fatalf("got %d to %q", resp.StatusCode, u)
		}
		return u.Query().Get("code")
	}
	exchange := func(code, verifier string) (int, map[string]any) {
		resp, body := post(t, srv.URL+"/token", url.Values{"grant_type": {"authorization_code"}, "code": {code}, "code_verifier": {verifier},
			"client_id": {clientID}, "redirect_uri": {appRedirect}})
		return resp.StatusCode, body
	}

	if status, _ := exchange(code(), "another verifier"); status != http.StatusBadRequest {
		t.Errorf("a wrong verifier got %d", status)
	}
	c := code()
	status, body := exchange(c, verifier)
	if status != http.StatusOK {
		t.Fatalf("got %d %v", status, body)
	}
	if again, _ := exchange(c, verifier); again != http.StatusBadRequest {
		t.Errorf("a used code got %d", again)
	}
	part := strings.Split(body["id_token"].(string), ".")
	raw, _ := base64.RawURLEncoding.DecodeString(part[1])
	var claims map[string]any
	if err := json.Unmarshal(raw, &claims); err != nil {
		t.Fatal(err)
	}
	if claims["iss"] != s.issuer || claims["aud"] != clientID || claims["nonce"] != "no" || claims["preferred_username"] != "maya" {
		t.Errorf("claims are %v", claims)
	}

	old := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {body["refresh_token"].(string)}}
	if resp, _ := post(t, srv.URL+"/token", old); resp.StatusCode != http.StatusOK {
		t.Errorf("refresh got %d", resp.StatusCode)
	}
	if resp, _ := post(t, srv.URL+"/token", old); resp.StatusCode != http.StatusBadRequest {
		t.Errorf("a used refresh token got %d", resp.StatusCode)
	}
}

func TestSignInRefuses(t *testing.T) {
	srv, _, q := signInServer(t)
	for _, form := range []url.Values{{"username": {"maya"}, "password": {"wrong"}}, {"username": {"sam"}, "password": {"right"}}, {}} {
		if resp, _ := post(t, srv.URL+"/sign-in?"+q.Encode(), form); resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("%v got %d", form, resp.StatusCode)
		}
	}
	for name, value := range map[string]string{"redirect_uri": "https://elsewhere.example/", "client_id": "other", "code_challenge": "", "code_challenge_method": "plain"} {
		bad := url.Values{}
		for k, v := range q {
			bad[k] = v
		}
		bad.Set(name, value)
		resp, _ := post(t, srv.URL+"/sign-in?"+bad.Encode(), url.Values{"username": {"maya"}, "password": {"right"}})
		if resp.StatusCode != http.StatusBadRequest || resp.Header.Get("Location") != "" {
			t.Errorf("%s=%q got %d", name, value, resp.StatusCode)
		}
	}
}

func TestCertificates(t *testing.T) {
	ca, leaf, key, err := certificates("fort.example", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := tls.X509KeyPair(leaf, key); err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(ca)
	block, _ := pem.Decode(leaf)
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cert.Verify(x509.VerifyOptions{Roots: pool, DNSName: "fort.example"}); err != nil {
		t.Error(err)
	}
	block, _ = pem.Decode(ca)
	root, err := x509.ParseCertificate(block.Bytes)
	if err != nil || !root.PermittedDNSDomainsCritical || !reflect.DeepEqual(root.PermittedDNSDomains, []string{"fort.example"}) {
		t.Errorf("the CA is good for %v (%v)", root.PermittedDNSDomains, err)
	}
}

func TestCheckHost(t *testing.T) {
	for host, ok := range map[string]bool{"127-0-0-1.sslip.io": true, "demo.example": true,
		"localhost": false, "fort.localhost": false, "127.0.0.1": false, "::1": false, "fort": false, "a.example:1": false, "": false} {
		if err := checkHost(host); (err == nil) != ok {
			t.Errorf("%q: %v", host, err)
		}
	}
}

func TestClaimLeavesOtherFoldersAlone(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "mine"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := (&fort{dir: dir}).claim(); err == nil {
		t.Error("took a folder with files in it")
	}
	f := &fort{dir: filepath.Join(dir, "new")}
	for range 2 {
		if err := f.claim(); err != nil {
			t.Error(err)
		}
	}
}

func TestUntarStaysInside(t *testing.T) {
	layer := func(headers ...tar.Header) []byte {
		var b bytes.Buffer
		z := gzip.NewWriter(&b)
		w := tar.NewWriter(z)
		for _, h := range headers {
			if h.Typeflag == tar.TypeReg {
				h.Size = 1
			}
			h.Mode = 0o644
			w.WriteHeader(&h)
			if h.Typeflag == tar.TypeReg {
				w.Write([]byte("x"))
			}
		}
		w.Close()
		z.Close()
		return b.Bytes()
	}
	top := t.TempDir()
	root := filepath.Join(top, "root")
	if err := os.Mkdir(root, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := untar(layer(tar.Header{Name: "a/b", Typeflag: tar.TypeReg}, tar.Header{Name: "../c", Typeflag: tar.TypeReg}), root); err != nil {
		t.Fatal(err)
	}
	if err := untar(layer(tar.Header{Name: "up", Typeflag: tar.TypeSymlink, Linkname: ".."}, tar.Header{Name: "up/d", Typeflag: tar.TypeReg}), root); err == nil {
		t.Error("wrote through a link that leads outside")
	}
	if err := untar(layer(tar.Header{Name: "a/.wh.b", Typeflag: tar.TypeReg}), root); err != nil {
		t.Fatal(err)
	}
	var have []string
	filepath.WalkDir(top, func(p string, d fs.DirEntry, _ error) error {
		if !d.IsDir() {
			have = append(have, strings.TrimPrefix(p, top))
		}
		return nil
	})
	if want := []string{"/root/c", "/root/up"}; !reflect.DeepEqual(have, want) {
		t.Errorf("files are %v, not %v", have, want)
	}
}

func TestUsageIsRepeatable(t *testing.T) {
	now := time.Date(2027, 1, 1, 12, 0, 0, 0, time.UTC)
	if !reflect.DeepEqual(usage(now), usage(now)) {
		t.Error("the same time gives different usage")
	}
	ids := map[string]bool{}
	for _, m := range usage(now)["messages"].([]any) {
		m := m.(map[string]any)
		if at := m["ts"].(int64); at > now.UnixMilli() || at < now.Add(-8*24*time.Hour).UnixMilli() {
			t.Errorf("%v is outside the week", m["id"])
		}
		if ids[m["id"].(string)] {
			t.Errorf("%v is there twice", m["id"])
		}
		ids[m["id"].(string)] = true
	}
}

func TestTimes(t *testing.T) {
	zone := time.FixedZone("here", -4*3600)
	now := time.Date(2027, 1, 2, 9, 45, 0, 0, zone)
	if at, err := clock(now, "9:12"); err != nil || !at.Equal(time.Date(2027, 1, 2, 13, 12, 0, 0, time.UTC)) {
		t.Errorf("9:12 is %v (%v)", at, err)
	}
	if err := checkTime(now); err != nil {
		t.Error(err)
	}
	if err := checkTime(now.Add(-time.Hour)); err == nil {
		t.Error("messages would be from the future")
	}
	// In order within each channel, and none after the answer.
	end, _ := clock(now, answerAt)
	for _, c := range channels {
		last := time.Time{}
		for _, m := range c.messages {
			at, err := clock(now, m.at)
			if err != nil || !at.After(last) || !at.Before(end) {
				t.Errorf("%s: %q is out of order (%v)", c.name, m.at, err)
			}
			last = at
		}
	}
	for _, p := range projects {
		if !slices.ContainsFunc(channels, func(c channel) bool { return c.name == p.channel }) {
			t.Errorf("%s has no channel %s", p.name, p.channel)
		}
		for _, i := range p.items {
			for _, c := range i.comments {
				if at, err := clock(now, c.at); err != nil || at.After(end) {
					t.Errorf("%s: %q (%v)", i.title, c.at, err)
				}
			}
		}
	}
}

func TestDecision(t *testing.T) {
	count, answered := 0, false
	for _, p := range projects {
		for _, i := range p.items {
			if i.decision {
				count++
				if i.steps != 2 {
					t.Errorf("%s doesn't wait for an approval", i.title)
				}
			}
		}
	}
	for _, d := range designs {
		answered = answered || d.id == answer
		if _, err := pictures.ReadFile("pictures/" + d.picture); err != nil {
			t.Error(err)
		}
	}
	if _, err := pictures.ReadFile("pictures/" + overview); err != nil || count != 1 || !answered {
		t.Errorf("%d decisions, answer found: %v, %v", count, answered, err)
	}
}

// The pictures go on Google Play, so nothing of a real fort may be in the data.
func TestNothingReal(t *testing.T) {
	b, err := os.ReadFile("seed.go")
	if err != nil {
		t.Fatal(err)
	}
	private := regexp.MustCompile(`(?i)kazatronics|\bkazw?\b|work-?fort/|https?://|\b(wi|ins|prj|doc|att)_[0-9a-z]{6,}|[\w.]+@[\w-]+\.[a-z]{2,}|#[a-z-]+#\d+`)
	if found := private.FindAllString(string(b), -1); len(found) > 0 {
		t.Errorf("the sample data has %q", found)
	}
	for _, s := range services {
		if !regexp.MustCompile(`^sha256:[0-9a-f]{64}$`).MatchString(s.image.digest) {
			t.Errorf("%s isn't pinned", s.name)
		}
	}
}
