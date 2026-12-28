// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// maxAnswer bounds what is read of a service's answer.
	maxAnswer = 8 << 20
	// maxDetail is how much of a service's own reason an error repeats.
	maxDetail = 300

	requestTimeout = 15 * time.Second
	// stopTimeout: Flow gives a runner time to finish before it is killed.
	stopTimeout = 150 * time.Second
	// wakeTimeout: Hive gives Flow 60 seconds to create the container.
	wakeTimeout = 75 * time.Second
)

// send calls a service of the Local WorkFort as the user whose token is given.
// Errors never contain the address.
func send(ctx context.Context, client *http.Client, token, method, base, path string, body []byte, timeout time.Duration) (int, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(base, "/")+path, bytes.NewReader(body))
	if err != nil {
		return 0, nil, errors.New("the address of the service is not valid")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	// Never followed: the token is for this service, not for another port.
	direct := *client
	direct.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := direct.Do(req)
	if err != nil {
		return 0, nil, withoutURL(err)
	}
	defer res.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(res.Body, maxAnswer+1))
	if err != nil {
		return 0, nil, withoutURL(err)
	}
	if len(answer) > maxAnswer {
		return 0, nil, errors.New("the answer is too large")
	}
	return res.StatusCode, answer, nil
}

func withoutURL(err error) error {
	var u *url.Error
	if errors.As(err, &u) {
		return u.Err
	}
	return err
}

func succeeded(status int) bool { return status >= 200 && status <= 299 }

// reason is what a service says about a refusal: `error` in a wake answer,
// `detail` in every other one.
func reason(answer []byte) string {
	var body map[string]any
	_ = json.Unmarshal(answer, &body)
	for _, k := range []string{"error", "detail"} {
		if s, ok := body[k].(string); ok {
			if r := []rune(s); len(r) > maxDetail {
				return string(r[:maxDetail])
			}
			return s
		}
	}
	return ""
}

// checkedAgent accepts an agent ID that may go into a URL: it comes from a
// container's label.
func checkedAgent(agent string) error {
	ok := agent != "" && agent[0] != '.'
	for i := 0; i < len(agent); i++ {
		c := agent[i]
		ok = ok && (isAlnum(c) || c == '-' || c == '_' || c == '.')
	}
	if !ok {
		return fmt.Errorf("%q is not an agent ID", agent)
	}
	return nil
}

func isLowerAlnum(c byte) bool { return c >= 'a' && c <= 'z' || c >= '0' && c <= '9' }

func isAlnum(c byte) bool { return isLowerAlnum(c) || c >= 'A' && c <= 'Z' }
