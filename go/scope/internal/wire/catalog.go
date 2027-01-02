// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"errors"

	armoryv1 "github.com/Work-Fort/Proto/gen/go/workfort/armory/v1"
	pylonv1 "github.com/Work-Fort/Proto/gen/go/workfort/pylon/v1"
)

// CatalogSourceURLs are the addresses of the app sources a fort approves, by
// their IDs in Pylon's list.
func CatalogSourceURLs(b []byte) (map[string]string, error) {
	m, err := read[pylonv1.ListCatalogSourcesResponse](b)
	if err != nil {
		return nil, err
	}
	urls := make(map[string]string, len(m.GetCatalogSources()))
	for _, c := range m.GetCatalogSources() {
		urls[c.GetId()] = c.GetUrl()
	}
	return urls, nil
}

// CatalogEntryPaused finds the app called name in a catalog.json: its ID, and
// whether its source pauses new installs. The ID is empty if it isn't listed.
// Other entries are not looked at, so a broken one is no reason to refuse.
func CatalogEntryPaused(b []byte, name string) (id string, paused bool, err error) {
	catalog, err := ParseObject(b)
	if err != nil {
		return "", false, err
	}
	apps, ok := catalog["apps"].([]any)
	if !ok {
		return "", false, errors.New("no list of apps")
	}
	for _, a := range apps {
		entry, ok := a.(map[string]any)
		if !ok || Object(entry).String("name") != name {
			continue
		}
		paused, err = installsPaused(entry)
		return Object(entry).String("id"), paused, err
	}
	return "", false, nil
}

// AppPaused is the same of an Armory's answer about one app (GetAppResponse).
func AppPaused(b []byte) (bool, error) {
	m, err := read[armoryv1.GetAppResponse](b)
	if err != nil {
		return false, err
	}
	return m.GetApp().GetApp().GetSecurityScan().GetInstallsPaused(), nil
}

func installsPaused(entry Object) (bool, error) {
	scan, ok := entry["security_scan"].(map[string]any)
	if !ok {
		return false, nil
	}
	var m armoryv1.CatalogSecurityScan
	if err := Object(scan).into(&m); err != nil {
		return false, err
	}
	return m.GetInstallsPaused(), nil
}
