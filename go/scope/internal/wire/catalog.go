// SPDX-License-Identifier: Apache-2.0

package wire

import pylonv1 "github.com/Work-Fort/Proto/gen/go/workfort/pylon/v1"

// CatalogSourceIDs are the IDs in Pylon's list of the app sources a fort approves.
func CatalogSourceIDs(b []byte) ([]string, error) {
	m, err := read[pylonv1.ListCatalogSourcesResponse](b)
	if err != nil {
		return nil, err
	}
	ids := make([]string, 0, len(m.GetCatalogSources()))
	for _, c := range m.GetCatalogSources() {
		ids = append(ids, c.GetId())
	}
	return ids, nil
}
