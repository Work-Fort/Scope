// SPDX-License-Identifier: Apache-2.0

package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

// release is a released service image, pinned by the digest of its multi-arch index.
type release struct{ repo, tag, digest string }

const registry = "https://ghcr.io"

type descriptor struct {
	MediaType string `json:"mediaType"`
	Digest    string `json:"digest"`
	Platform  struct {
		OS           string `json:"os"`
		Architecture string `json:"architecture"`
	} `json:"platform"`
}

// unpack puts the image's files in dir/rootfs, once per digest.
func (i release) unpack(ctx context.Context, dir string) (string, error) {
	root := filepath.Join(dir, "rootfs")
	mark := filepath.Join(dir, "digest")
	if have, err := os.ReadFile(mark); err == nil && string(have) == i.digest {
		return root, nil
	}
	if err := os.RemoveAll(dir); err != nil {
		return "", err
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return "", err
	}
	var auth struct{ Token string }
	b, err := fetch(ctx, registry+"/token?service=ghcr.io&scope=repository:"+i.repo+":pull", "")
	if err != nil {
		return "", err
	}
	if err := json.Unmarshal(b, &auth); err != nil {
		return "", err
	}
	manifest := func(digest string, v any) error {
		b, err := fetch(ctx, registry+"/v2/"+i.repo+"/manifests/"+digest, auth.Token)
		if err != nil {
			return err
		}
		if err := checkDigest(b, digest); err != nil {
			return err
		}
		return json.Unmarshal(b, v)
	}
	var index struct{ Manifests []descriptor }
	if err := manifest(i.digest, &index); err != nil {
		return "", err
	}
	digest := ""
	for _, m := range index.Manifests {
		if m.Platform.OS == "linux" && m.Platform.Architecture == runtime.GOARCH {
			digest = m.Digest
		}
	}
	if digest == "" {
		return "", fmt.Errorf("%s:%s has no linux/%s image", i.repo, i.tag, runtime.GOARCH)
	}
	var m struct{ Layers []descriptor }
	if err := manifest(digest, &m); err != nil {
		return "", err
	}
	for _, l := range m.Layers {
		b, err := fetch(ctx, registry+"/v2/"+i.repo+"/blobs/"+l.Digest, auth.Token)
		if err != nil {
			return "", err
		}
		if err := checkDigest(b, l.Digest); err != nil {
			return "", err
		}
		if err := untar(b, root); err != nil {
			return "", fmt.Errorf("layer %s: %w", l.Digest, err)
		}
	}
	// The sandbox mounts over these.
	for _, d := range []string{"data", "dev", "tmp", "etc"} {
		if err := os.MkdirAll(filepath.Join(root, d), 0o755); err != nil {
			return "", err
		}
	}
	for _, f := range []string{"etc/hosts", "etc/demo-ca.crt"} {
		if err := os.WriteFile(filepath.Join(root, f), nil, 0o644); err != nil {
			return "", err
		}
	}
	return root, os.WriteFile(mark, []byte(i.digest), 0o644)
}

func fetch(ctx context.Context, target, token string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, "+
		"application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s%s: %s", req.URL.Host, req.URL.Path, resp.Status)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 1<<30))
}

func checkDigest(b []byte, want string) error {
	sum := sha256.Sum256(b)
	if got := "sha256:" + hex.EncodeToString(sum[:]); got != want {
		return fmt.Errorf("got %s instead of %s", got, want)
	}
	return nil
}

// untar applies a layer. os.Root keeps every file, also through links, inside dir.
func untar(layer []byte, dir string) error {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	zr, err := gzip.NewReader(bytes.NewReader(layer))
	if err != nil {
		return err
	}
	for tr := tar.NewReader(zr); ; {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		name := strings.TrimPrefix(path.Clean("/"+h.Name), "/")
		if name == "" {
			continue
		}
		if base := path.Base(name); strings.HasPrefix(base, ".wh.") {
			if base != ".wh..wh..opq" {
				if err := root.RemoveAll(path.Join(path.Dir(name), strings.TrimPrefix(base, ".wh."))); err != nil {
					return err
				}
			}
			continue
		}
		if err := root.MkdirAll(path.Dir(name), 0o755); err != nil {
			return err
		}
		if h.Typeflag != tar.TypeDir {
			if err := root.RemoveAll(name); err != nil {
				return err
			}
		}
		switch h.Typeflag {
		case tar.TypeDir:
			err = root.MkdirAll(name, 0o755)
		case tar.TypeReg:
			var f *os.File
			if f, err = root.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_EXCL, h.FileInfo().Mode().Perm()|0o600); err == nil {
				_, err = io.Copy(f, tr)
				err = errors.Join(err, f.Close())
			}
		case tar.TypeSymlink:
			err = root.Symlink(h.Linkname, name)
		case tar.TypeLink:
			err = root.Link(strings.TrimPrefix(path.Clean("/"+h.Linkname), "/"), name)
		}
		if err != nil {
			return err
		}
	}
}
