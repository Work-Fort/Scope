// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// approvedSource refuses an app whose catalog source the fort doesn't approve
// (any more): a page that was open when an admin removed the source still shows
// its apps. A Pylon from before the list existed answers 404 and approves all.
func approvedSource(ctx context.Context, client *http.Client, pylonURL, token, source string) error {
	status, answer, err := send(ctx, client, token, http.MethodGet, pylonURL, "/api/catalog-sources", nil, requestTimeout)
	if err != nil {
		return fmt.Errorf("reading the app sources from Local Gateway: %w", err)
	}
	if status == http.StatusNotFound {
		return nil
	}
	if !succeeded(status) {
		return fmt.Errorf("Local Gateway did not give its app sources (%d)", status)
	}
	approved, err := wire.CatalogSourceIDs(answer)
	if err != nil {
		return errors.New("Local Gateway gave app sources that can't be read")
	}
	if source == "" || !slices.Contains(approved, source) {
		return errors.New("this app's source is not in the Fort's list of app sources")
	}
	return nil
}
