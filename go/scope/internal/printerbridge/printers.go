// SPDX-License-Identifier: Apache-2.0

package printerbridge

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math/big"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const printersFile = "printers.json"

// printer is a paired printer as the file has it. Host and Serial stay on this computer:
// neither a fort nor the main page, which runs the forts' interfaces, gets them.
type printer struct {
	// ID is random, and the fort's name for the printer for good.
	ID   string `json:"id"`
	Name string `json:"name"`
	// Driver is the kind of printer: driverCC2 or driverBambu.
	Driver string `json:"driver"`
	// Host is where the printer was last found.
	Host   string `json:"host"`
	Serial string `json:"serial"`
	// Model is what a Bambu Lab printer announced itself as, if it did.
	Model string `json:"model,omitempty"`
	// CertSHA256 and SPKISHA256 are of the certificate that a Bambu Lab printer had when the
	// user paired it, and of its key. Only what has that certificate gets the access code:
	// the serial number in it proves nothing. ConnectAgain alone replaces them.
	CertSHA256 string `json:"cert_sha256,omitempty"`
	SPKISHA256 string `json:"spki_sha256,omitempty"`
	// ClientID is this computer's place among the few that the printer has.
	ClientID string `json:"client_id"`
	Shared   bool   `json:"shared"`
	// Fort is the one that the printer is shared with, or was.
	Fort string `json:"fort,omitempty"`
	// Control: the user lets Fort move the printer. Only while it is shared.
	Control bool `json:"allow_control"`
	// Storage are the addresses on a private network that files may come from, as the
	// user typed them.
	Storage []string `json:"trusted_storage,omitempty"`
}

type printerFile struct {
	Version  int       `json:"version"`
	Printers []printer `json:"printers"`
}

func readPrinters(dir string) ([]printer, error) {
	data, err := os.ReadFile(filepath.Join(dir, printersFile))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var f printerFile
	if err := json.Unmarshal(data, &f); err != nil {
		return nil, fmt.Errorf("%s can't be read", printersFile)
	}
	if f.Version != 1 {
		return nil, fmt.Errorf("%s is of another version", printersFile)
	}
	return f.Printers, nil
}

// writePrinters replaces the file, which only this user can read.
func writePrinters(dir string, printers []printer) (err error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(printerFile{Version: 1, Printers: printers}, "", "  ")
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, "."+printersFile+".*.tmp") // 0600
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			os.Remove(f.Name())
		}
	}()
	_, err = f.Write(data)
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(dir, printersFile))
}

// secretKey is the keychain's key of a printer's access code.
func secretKey(id string) string { return "printer.access_code." + id }

func newPrinterID() string {
	b := make([]byte, 16)
	rand.Read(b)
	return "prt_" + hex.EncodeToString(b)
}

// newClientID has the form that the printer's own programs use.
func newClientID() string {
	n, err := rand.Int(rand.Reader, big.NewInt(9_000_000_000))
	if err != nil {
		panic(err) // never on a supported system
	}
	return "1_PC_" + strconv.FormatInt(n.Int64()+1_000_000_000, 10)
}

const maxName = 64

var (
	ErrName       = errors.New("the name is empty, too long, or has an address or a serial number in it")
	ErrAccessCode = errors.New("the access code is missing")
	ErrNotFound   = errors.New("no printer answers at the address")
	ErrStorage    = errors.New("the storage address is not valid")
	ErrNoPrinter  = errors.New("there is no such printer")
	ErrNotShared  = errors.New("the printer is not shared with that Fort")
	ErrNotBridged = errors.New("this computer does not connect the printer to that Fort")

	ipv4   = regexp.MustCompile(`[0-9]+(\.[0-9]+){3}`)
	mac    = regexp.MustCompile(`(?i)(^|[^0-9a-f])[0-9a-f]{2}([:-][0-9a-f]{2}){5}($|[^0-9a-f])`)
	serial = regexp.MustCompile(`[0-9A-Z]{12,}`)
)

// checkName returns the name without spaces around it. The fort gets it, so it must not
// have what stays here. Replicator refuses names that look like it, too.
func checkName(name, host, serialNumber, code string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > maxName || !utf8.ValidString(name) || strings.ContainsFunc(name, unicode.IsControl) ||
		looksLikeDevice(name) || holds(name, host, serialNumber, code) {
		return "", ErrName
	}
	return name, nil
}

// looksLikeDevice: s has what reads as an IP or MAC address, or a serial number.
func looksLikeDevice(s string) bool {
	if ipv4.MatchString(s) || mac.MatchString(s) {
		return true
	}
	for _, word := range strings.Fields(s) {
		if a, err := netip.ParseAddr(strings.Trim(word, "[](),")); err == nil && a.Is6() {
			return true
		}
	}
	return slices.ContainsFunc(serial.FindAllString(s, -1), func(run string) bool {
		digits := 0
		for _, r := range run {
			if r >= '0' && r <= '9' {
				digits++
			}
		}
		return digits >= 3
	})
}

// holds: s has one of the secrets in it. Those of fewer than 4 letters would be in
// everything.
func holds(s string, secrets ...string) bool {
	s = strings.ToLower(s)
	return slices.ContainsFunc(secrets, func(secret string) bool { return len(secret) >= 4 && strings.Contains(s, strings.ToLower(secret)) })
}

// storageAddresses reads what the user typed: hosts with or without a port, or addresses
// of websites. Each becomes the host and port that a link to it has.
func storageAddresses(typed []string) ([]string, error) {
	var out []string
	add := func(host, port string) {
		if a := net.JoinHostPort(strings.ToLower(host), port); !slices.Contains(out, a) {
			out = append(out, a)
		}
	}
	for _, s := range typed {
		if s = strings.TrimSpace(s); s == "" {
			continue
		}
		scheme, rest, ok := strings.Cut(s, "://")
		if !ok {
			scheme, rest = "", s
		}
		u, err := url.Parse("//" + rest)
		if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(u.Hostname(), " *%") {
			return nil, ErrStorage
		}
		if port := u.Port(); port != "" {
			if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
				return nil, ErrStorage
			}
			add(u.Hostname(), port)
			continue
		}
		switch strings.ToLower(scheme) {
		case "https":
			add(u.Hostname(), "443")
		case "http":
			add(u.Hostname(), "80")
		case "":
			add(u.Hostname(), "443")
			add(u.Hostname(), "80")
		default:
			return nil, ErrStorage
		}
	}
	return out, nil
}
