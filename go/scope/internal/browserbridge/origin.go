// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
)

var errNotWeb = errors.New("only http and https addresses have an origin that can be approved")

// OriginOf is the origin of a web address the way Chrome writes it:
// "https://vendor.example", with the port only when it isn't the default one.
func OriginOf(address string) (string, error) {
	u, err := url.Parse(address)
	if err != nil {
		return "", errors.New("not a valid address") // the parser's error repeats the address
	}
	scheme, port := strings.ToLower(u.Scheme), u.Port()
	if scheme != "http" && scheme != "https" || u.Hostname() == "" {
		return "", errNotWeb
	}
	if u.User != nil {
		return "", errors.New("an address must not contain a user name or password")
	}
	host := strings.ToLower(u.Hostname())
	for _, c := range host {
		if c <= ' ' || c >= 0x7f || strings.ContainsRune(`%\/?#@<>^|`, c) {
			return "", fmt.Errorf("the host %q must be in ASCII (xn--…)", host)
		}
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port == "" || scheme == "http" && port == "80" || scheme == "https" && port == "443" {
		return scheme + "://" + host, nil
	}
	return scheme + "://" + host + ":" + port, nil
}

// originOrNone is "" where there is no web origin.
func originOrNone(address string) string {
	origin, err := OriginOf(address)
	if err != nil {
		return ""
	}
	return origin
}

func origins(addresses []string) ([]string, error) {
	var out []string
	for _, a := range addresses {
		o, err := OriginOf(a)
		if err != nil {
			return nil, err
		}
		out = add(out, o)
	}
	return out, nil
}
