// SPDX-License-Identifier: Apache-2.0

// demo-fort runs a WorkFort fort of its own with made-up data, for the pictures
// on Google Play: the released services, unchanged, and a sign-in provider that
// knows one person. Seed it again (-reset) right before taking pictures, around 10 AM:
// all messages are from that morning, and due dates count from that day.
package main

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// service is one released WorkFort service of the fort. Its address outside is the
// fort's port plus offset.
type service struct {
	name   string
	image  release
	offset int
	health string
	args   func(f *fort, port int) []string
}

// oidcArgs are the flags that four of the five services share.
func oidcArgs(f *fort) []string {
	return []string{"--oidc-issuer", f.address(0), "--oidc-client-id", clientID, "--oidc-ca-cert", "/etc/demo-ca.crt"}
}

func bindArgs(port int) []string {
	return []string{"daemon", "--bind", "127.0.0.1", "--port", strconv.Itoa(port)}
}

// chatOffset is where Flow reaches chat (chatForFlow): the port after those of the services.
const chatOffset = 5

var services = []service{
	{"pylon", release{"work-fort/pylon", "v1.0.0", "sha256:7d29878709a5b9c1f01354050718d92c4f2f760821624117b679d2d096c7165f"}, 0, "/v1/health",
		func(f *fort, port int) []string {
			return slices.Concat(bindArgs(port), oidcArgs(f), []string{"--db", "/data/pylon.db", "--poll-interval", "2s",
				"--fort-name", fortName, "--bootstrap-admin", "sub:" + owner.sub()})
		}},
	{"sharkfin", release{"work-fort/sharkfin", "v0.221.0", "sha256:646e809e98a12a93e3c58291cecb21c147897194ffa9f23c227aa79f1592fb80"}, 1, "/ui/health",
		func(f *fort, port int) []string {
			return slices.Concat([]string{"daemon", "--daemon", "127.0.0.1:" + strconv.Itoa(port)}, oidcArgs(f),
				[]string{"--db", "/data/sharkfin.db", "--bootstrap-super-admin", "sub:" + owner.sub()})
		}},
	{"flow", release{"work-fort/flow", "v0.208.0", "sha256:4b26c2d3b663c2a6f5714dac448c35d10c8194c5c21dd9d941b2e9b03bc615be"}, 2, "/v1/health",
		func(f *fort, port int) []string {
			return slices.Concat(bindArgs(port), oidcArgs(f), []string{"--db", "/data/flow.db", "--oidc-agent-claim", "type",
				"--advertise-notification-path",
				"--sharkfin-url", f.direct(chatOffset), "--sharkfin-token-file", "/data/chat-token", "--webhook-base-url", f.direct(chatOffset)})
		}},
	{"hive", release{"work-fort/hive", "v0.160.1", "sha256:6daaa12c889245bc4276dc3190fc6742662807209efd1ad7be2ff5fcb19c944d"}, 3, "/ui/health",
		func(f *fort, port int) []string {
			return slices.Concat(bindArgs(port), oidcArgs(f), []string{"--db", "/data/hive.db", "--bootstrap-admin", owner.sub()})
		}},
	{"supply-depot", release{"work-fort/supply-depot", "v0.17.1", "sha256:1bf8a9519afd8a64ed18c131b4ae5e7238b3d7564e0c61eaee40d3b7d0703f76"}, 4, "/v1/health",
		func(f *fort, port int) []string {
			return slices.Concat(bindArgs(port), []string{"--db", "/data/supply-depot.db", "--oidc-issuer", f.address(0),
				"--oidc-audiences", clientID, "--oidc-ca-cert", "/etc/demo-ca.crt", "--bootstrap-admin", "user:" + owner.sub()})
		}},
}

type fort struct {
	dir, host, listen        string
	port, inner              int
	idp                      *signIn
	team                     string // Hive's ID of the team, while seeding
	chatTimes                []chatTime
	commentTimes             []commentTime
	answered, optionPictures bool // of the decision in chat
}

// address is where phones and the services themselves reach the service at offset.
func (f *fort) address(offset int) string {
	return "https://" + net.JoinHostPort(f.host, strconv.Itoa(f.port+offset))
}

// direct is the same service without TLS, on this computer only.
func (f *fort) direct(offset int) string { return fmt.Sprintf("http://127.0.0.1:%d", f.inner+offset) }

func main() {
	log.SetFlags(0)
	f := &fort{}
	flag.StringVar(&f.dir, "dir", "", "folder of the fort's data, keys and logs; it must be new, or a demo fort's (required)")
	flag.StringVar(&f.host, "host", "127-0-0-1.sslip.io", "name by which the phone reaches this computer; not localhost or an IP address")
	flag.StringVar(&f.listen, "listen", "127.0.0.1", "address to listen on; 0.0.0.0 for a phone on the same network")
	flag.IntVar(&f.port, "port", 18443, "first of the five HTTPS ports")
	flag.IntVar(&f.inner, "inner-port", 18543, "first of the six ports that the services use on 127.0.0.1")
	flag.BoolVar(&f.answered, "answered", false, "seed the decision in #website with its answer")
	flag.BoolVar(&f.optionPictures, "option-pictures", false, "give each answer of the decision its own picture, for tablets; else one picture shows them all")
	reset := flag.Bool("reset", false, "throw away the data in -dir and seed it again; certificates and the password stay")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := f.run(ctx, *reset); err != nil && ctx.Err() == nil {
		log.Fatal("demo-fort: ", err)
	}
}

func (f *fort) run(ctx context.Context, reset bool) error {
	if err := checkHost(f.host); err != nil {
		return err
	}
	if err := f.claim(); err != nil {
		return err
	}
	data := filepath.Join(f.dir, "data")
	if reset {
		if err := os.RemoveAll(data); err != nil {
			return err
		}
	}
	key, password, cert, err := f.secrets()
	if err != nil {
		return err
	}
	f.idp = newSignIn(f.address(0), password, key)
	hosts := filepath.Join(f.dir, "hosts")
	if err := os.WriteFile(hosts, []byte("127.0.0.1 localhost "+f.host+"\n"), 0o644); err != nil {
		return err
	}

	failed := make(chan error, 2*len(services)+1)
	for _, s := range services {
		ln, err := tls.Listen("tcp", net.JoinHostPort(f.listen, strconv.Itoa(f.port+s.offset)), &tls.Config{Certificates: []tls.Certificate{cert}})
		if err != nil {
			return err
		}
		srv := &http.Server{Handler: f.front(s), ReadHeaderTimeout: 10 * time.Second, ErrorLog: log.New(quiet{}, "", 0)}
		defer srv.Close()
		go func() { failed <- srv.Serve(ln) }()
	}
	chat, err := net.Listen("tcp", strings.TrimPrefix(f.direct(chatOffset), "http://"))
	if err != nil {
		return err
	}
	chatServer := &http.Server{Handler: f.chatForFlow(), ReadHeaderTimeout: 10 * time.Second}
	defer chatServer.Close()
	go func() { failed <- chatServer.Serve(chat) }()
	stopAll, cancel := context.WithCancel(ctx)
	ended := make(chan struct{}, len(services))
	started := 0
	defer func() {
		cancel()
		for range started {
			<-ended
		}
	}()
	log.Print("Getting the services' images")
	unpacked := make(chan error, len(services))
	for _, s := range services {
		go func() {
			_, err := s.image.unpack(ctx, f.images(s))
			if err != nil {
				err = fmt.Errorf("image of %s: %w", s.name, err)
			}
			unpacked <- err
		}()
	}
	for range services {
		err = errors.Join(err, <-unpacked)
	}
	if err != nil {
		return err
	}
	for _, s := range services {
		log.Printf("Starting %s %s", s.name, s.image.tag)
		cmd, err := f.command(stopAll, s, data, hosts)
		if err != nil {
			return fmt.Errorf("%s: %w", s.name, err)
		}
		if err := cmd.Start(); err != nil {
			return fmt.Errorf("%s: %w", s.name, err)
		}
		started++
		go func() {
			err := cmd.Wait()
			ended <- struct{}{}
			failed <- fmt.Errorf("%s ended (%v); see %s", s.name, err, filepath.Join(f.dir, "logs", s.name+".log"))
		}()
	}
	ready := make(chan error, 1)
	go func() { ready <- f.prepare(ctx, data) }()
	for {
		select {
		case err := <-ready:
			if err != nil {
				return err
			}
			f.instructions()
			go f.chat(ctx)
		case err := <-failed:
			return err
		case <-ctx.Done():
			return nil
		}
	}
}

// checkHost refuses names with which the sign-in can't work: the app opens no
// browser for this device's own names, and certificates are for a name.
func checkHost(host string) error {
	if host == "localhost" || strings.HasSuffix(host, ".localhost") || net.ParseIP(host) != nil || !strings.Contains(host, ".") || strings.ContainsAny(host, ":/ ") {
		return errors.New("-host must be a full DNS name, such as 10-0-2-2.sslip.io")
	}
	return nil
}

// claim makes -dir ours, and refuses a folder with something else in it.
func (f *fort) claim() error {
	if f.dir == "" {
		return errors.New("-dir is required")
	}
	dir, err := filepath.Abs(f.dir)
	if err != nil {
		return err
	}
	f.dir = dir
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	mark := filepath.Join(dir, "demo-fort")
	if _, err := os.Stat(mark); err == nil {
		return nil
	}
	if have, err := os.ReadDir(dir); err != nil || len(have) > 0 {
		return errors.Join(fmt.Errorf("%s is not empty and not a demo fort's", dir), err)
	}
	return os.WriteFile(mark, nil, 0o600)
}

func (f *fort) images(s service) string { return filepath.Join(f.dir, "images", s.name) }

func (f *fort) command(ctx context.Context, s service, data, hosts string) (*exec.Cmd, error) {
	root := filepath.Join(f.images(s), "rootfs")
	own := filepath.Join(data, s.name)
	logs := filepath.Join(f.dir, "logs")
	for _, d := range []string{own, logs} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return nil, err
		}
	}
	if s.name == "flow" {
		// chatForFlow signs in, but Flow wants a key.
		if err := os.WriteFile(filepath.Join(own, "chat-token"), []byte("unused"), 0o600); err != nil {
			return nil, err
		}
	}
	out, err := os.Create(filepath.Join(logs, s.name+".log"))
	if err != nil {
		return nil, err
	}
	// The service sees its image and its data, and nothing of this computer: no
	// home folder, no variables, no certificates or settings of another fort.
	args := []string{"--unshare-user", "--unshare-pid", "--die-with-parent", "--uid", "0", "--gid", "0",
		"--ro-bind", root, "/", "--dev", "/dev", "--tmpfs", "/tmp", "--bind", own, "/data",
		"--ro-bind", hosts, "/etc/hosts", "--ro-bind", filepath.Join(f.dir, "demo-ca.crt"), "/etc/demo-ca.crt",
		"--clearenv", "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", "--setenv", "HOME", "/data",
		"--setenv", "XDG_STATE_HOME", "/data", "--setenv", "XDG_CONFIG_HOME", "/data/config", "--", s.name}
	cmd := exec.CommandContext(ctx, "bwrap", append(args, s.args(f, f.inner+s.offset)...)...)
	cmd.Stdout, cmd.Stderr = out, out
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = 5 * time.Second
	return cmd, nil
}

// front is the service's HTTPS address. Pylon's also has the sign-in.
func (f *fort) front(s service) http.Handler {
	target, _ := url.Parse(f.direct(s.offset)) // made of a number
	mux := http.NewServeMux()
	mux.Handle("/", &httputil.ReverseProxy{ErrorLog: log.New(quiet{}, "", 0), Rewrite: func(r *httputil.ProxyRequest) {
		r.SetURL(target)
		r.Out.Host = r.In.Host
		r.SetXForwarded()
	}})
	if s.offset == 0 {
		f.idp.routes(mux)
	}
	return mux
}

// chatForFlow connects Flow and Sharkfin, on this computer only. Each wants to know the other by a
// key or certificate, which they don't have here, so this signs in for them: for Flow as the agent
// that asks the questions, and for Sharkfin when it tells Flow of an answer.
func (f *fort) chatForFlow() http.Handler {
	to := func(offset int, as person) http.Handler {
		target, _ := url.Parse(f.direct(offset)) // made of a number
		return &httputil.ReverseProxy{ErrorLog: log.New(quiet{}, "", 0), Rewrite: func(r *httputil.ProxyRequest) {
			r.SetURL(target)
			r.Out.Header.Set("Authorization", "Bearer "+f.idp.token(as, ""))
		}}
	}
	mux := http.NewServeMux()
	mux.Handle("/", to(1, design))
	mux.Handle("POST /v1/webhooks/sharkfin", to(2, person{"sharkfin", "Sharkfin", "service"}))
	return mux
}

type quiet struct{}

func (quiet) Write(b []byte) (int, error) { return len(b), nil }

// prepare waits for the services and seeds new data.
func (f *fort) prepare(ctx context.Context, data string) error {
	wait, cancel := context.WithTimeout(ctx, time.Minute)
	defer cancel()
	for _, s := range services {
		for {
			resp, err := http.Get(f.direct(s.offset) + s.health)
			if err == nil {
				resp.Body.Close()
				if resp.StatusCode < 300 {
					break
				}
			}
			select {
			case <-wait.Done():
				return fmt.Errorf("%s doesn't answer; see %s", s.name, filepath.Join(f.dir, "logs", s.name+".log"))
			case <-time.After(200 * time.Millisecond):
			}
		}
	}
	mark := filepath.Join(data, "seeded")
	if _, err := os.Stat(mark); err == nil {
		log.Print("Keeping the data of the last run; -reset makes it anew")
		return nil
	}
	log.Print("Seeding made-up data")
	if err := f.seed(ctx, time.Now()); err != nil {
		return fmt.Errorf("seeding: %w (start again with -reset)", err)
	}
	return os.WriteFile(mark, nil, 0o600)
}

// chat posts the next live message for each line typed.
func (f *fort) chat(ctx context.Context) {
	in := bufio.NewScanner(os.Stdin)
	for i := 0; in.Scan(); i++ {
		m := live[i%len(live)]
		if err := f.send(ctx, "sharkfin", m.from, "POST", "/api/v1/channels/website/messages", map[string]any{"body": m.body}, nil); err != nil {
			log.Print(err)
			continue
		}
		log.Printf("%s: %s", m.from.username, m.body)
	}
}

func (f *fort) instructions() {
	fmt.Printf(`
%s is ready. Enter posts a message that notifies %s; Ctrl+C stops the fort.

  Address      %s
  Username     %s
  Password     %s
  Certificate  %s

`, fortName, owner.name, f.address(0), owner.username, f.idp.password, filepath.Join(f.dir, "demo-ca.crt"))
}

// secrets makes the fort's keys, certificate and password, or reads those of the last run.
func (f *fort) secrets() (*rsa.PrivateKey, string, tls.Certificate, error) {
	fail := func(err error) (*rsa.PrivateKey, string, tls.Certificate, error) {
		return nil, "", tls.Certificate{}, err
	}
	keep := func(name string, make func() ([]byte, error)) ([]byte, error) {
		p := filepath.Join(f.dir, name)
		b, err := os.ReadFile(p)
		if !errors.Is(err, os.ErrNotExist) {
			return b, err
		}
		if b, err = make(); err != nil {
			return nil, err
		}
		return b, os.WriteFile(p, b, 0o600)
	}
	password, err := keep("password", func() ([]byte, error) { return []byte(strings.ToLower(rand.Text()[:12])), nil })
	if err != nil {
		return fail(err)
	}
	signing, err := keep("signing.key", func() ([]byte, error) {
		k, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			return nil, err
		}
		return x509.MarshalPKCS8PrivateKey(k)
	})
	if err != nil {
		return fail(err)
	}
	parsed, err := x509.ParsePKCS8PrivateKey(signing)
	if err != nil {
		return fail(err)
	}
	key, ok := parsed.(*rsa.PrivateKey)
	if !ok {
		return fail(errors.New("signing.key is not an RSA key"))
	}

	// The CA's key is never written, so nobody can make more certificates that a
	// phone with this CA would trust. Another -host therefore needs another -dir.
	certFile, keyFile, caFile := filepath.Join(f.dir, "server.crt"), filepath.Join(f.dir, "server.key"), filepath.Join(f.dir, "demo-ca.crt")
	if _, err := os.Stat(certFile); errors.Is(err, os.ErrNotExist) {
		ca, leaf, leafKey, err := certificates(f.host, time.Now())
		if err != nil {
			return fail(err)
		}
		err = errors.Join(os.WriteFile(caFile, ca, 0o644), os.WriteFile(keyFile, leafKey, 0o600), os.WriteFile(certFile, leaf, 0o644))
		if err != nil {
			return fail(err)
		}
	}
	cert, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		return fail(err)
	}
	if err := cert.Leaf.VerifyHostname(f.host); err != nil {
		return fail(fmt.Errorf("%w; use a new -dir for another -host", err))
	}
	if time.Now().After(cert.Leaf.NotAfter) {
		return fail(errors.New("the certificate has run out; use a new -dir"))
	}
	return key, string(password), cert, nil
}

// certificates makes a CA that is good for host only, and host's certificate. All are PEM.
func certificates(host string, now time.Time) (ca, leaf, leafKey []byte, err error) {
	const life = 60 * 24 * time.Hour
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, err
	}
	serial := func() *big.Int { n, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120)); return n }
	root := &x509.Certificate{SerialNumber: serial(), Subject: pkix.Name{CommonName: "WorkFort demo fort"},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(life), IsCA: true, BasicConstraintsValid: true, MaxPathLenZero: true,
		KeyUsage: x509.KeyUsageCertSign, PermittedDNSDomainsCritical: true, PermittedDNSDomains: []string{host}}
	server := &x509.Certificate{SerialNumber: serial(), Subject: pkix.Name{CommonName: host}, DNSNames: []string{host},
		NotBefore: root.NotBefore, NotAfter: root.NotAfter, KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	rootDER, err := x509.CreateCertificate(rand.Reader, root, root, caKey.Public(), caKey)
	if err != nil {
		return nil, nil, nil, err
	}
	serverDER, err := x509.CreateCertificate(rand.Reader, server, root, key.Public(), caKey)
	if err != nil {
		return nil, nil, nil, err
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, nil, nil, err
	}
	block := func(kind string, der []byte) []byte { return pem.EncodeToMemory(&pem.Block{Type: kind, Bytes: der}) }
	return block("CERTIFICATE", rootDER), block("CERTIFICATE", serverDER), block("PRIVATE KEY", keyDER), nil
}
