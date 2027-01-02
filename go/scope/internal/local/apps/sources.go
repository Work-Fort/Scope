// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// maxCatalog is the largest catalog that is read.
const maxCatalog = 16 << 20

// errPaused has the words of the approved design, as the App Store shows them.
var errPaused = errors.New("Adding is paused. A serious problem was found in this version. You can add it again when it is fixed.") //nolint:staticcheck // shown as it is

// approvedSource is the address of the app's catalog source. It refuses a source
// that the fort doesn't approve (any more): a page that was open when an admin
// removed the source still shows its apps. A Pylon from before the list existed
// answers 404 and approves all: then the address is empty.
func approvedSource(ctx context.Context, client *http.Client, pylonURL, token, source string) (string, error) {
	status, answer, err := send(ctx, client, token, http.MethodGet, pylonURL, "/api/catalog-sources", nil, requestTimeout)
	if err != nil {
		return "", fmt.Errorf("reading the app sources from Local Gateway: %w", err)
	}
	if status == http.StatusNotFound {
		return "", nil
	}
	if !succeeded(status) {
		return "", fmt.Errorf("Local Gateway did not give its app sources (%d)", status)
	}
	approved, err := wire.CatalogSourceURLs(answer)
	if err != nil {
		return "", errors.New("Local Gateway gave app sources that can't be read")
	}
	address, ok := approved[source]
	if source == "" || !ok {
		return "", errors.New("this app's source is not in the Fort's list of app sources")
	}
	return address, nil
}

// notPaused refuses an app whose new installs its source pauses now, because a
// security check found something critical after the app was published. It asks
// the source itself: the page that started the install can be older. Nothing
// that is installed changes.
func notPaused(ctx context.Context, client *http.Client, catalogURL, name string) error {
	status, body, err := readPublic(ctx, client, catalogURL)
	if err != nil {
		return fmt.Errorf("asking the app's source whether it can be installed: %w", err)
	}
	if !succeeded(status) {
		return fmt.Errorf("the app's source did not say whether it can be installed (%d)", status)
	}
	id, paused, err := wire.CatalogEntryPaused(body, name)
	if err != nil {
		return errors.New("the app's source gave a catalog that can't be read")
	}
	if paused {
		return errPaused
	}
	if id == "" {
		return nil
	}
	// The catalog can be cached. An Armory also answers for one app, from its
	// database; any other source has no such address, and its catalog counts.
	entry, err := url.Parse(catalogURL)
	if err != nil {
		return nil
	}
	entry = entry.ResolveReference(&url.URL{Path: "/api/v1/apps/" + id})
	status, body, err = readPublic(ctx, client, entry.String())
	if err != nil || !succeeded(status) {
		return nil
	}
	if paused, err := wire.AppPaused(body); err == nil && paused {
		return errPaused
	}
	return nil
}

// readPublic reads a public file, without the user's token. Errors never contain
// the address.
func readPublic(ctx context.Context, client *http.Client, address string) (int, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return 0, nil, errors.New("the address is not valid")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Cache-Control", "no-cache")
	res, err := client.Do(req)
	if err != nil {
		return 0, nil, withoutURL(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, maxCatalog+1))
	if err != nil {
		return 0, nil, withoutURL(err)
	}
	if len(body) > maxCatalog {
		return 0, nil, errors.New("the answer is too large")
	}
	return res.StatusCode, body, nil
}
