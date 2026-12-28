// SPDX-License-Identifier: Apache-2.0

package downloads

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	fallbackName = "download"
	// maxName is the longest file name in bytes. Most file systems allow 255; a
	// number and partSuffix may follow.
	maxName = 200
	// partSuffix marks our files still being written. The folder is the user's,
	// and browsers have .part files of their own there.
	partSuffix = ".workfort.part"
)

// fileName is the name in the Content-Disposition, else the one the page gave,
// made safe to create in a folder.
func fileName(disposition, given string) string {
	if utf8.ValidString(disposition) {
		if n := sanitize(dispositionName(disposition)); n != "" {
			return n
		}
	}
	if n := sanitize(given); n != "" {
		return n
	}
	return fallbackName
}

// dispositionName is filename* (RFC 8187, UTF-8) if present, else filename.
func dispositionName(value string) string {
	plain := ""
	for _, section := range dispositionSections(value) {
		k, v, ok := strings.Cut(section, "=")
		k, v = strings.TrimSpace(k), strings.TrimSpace(v)
		switch {
		case !ok:
		case strings.EqualFold(k, "filename*"):
			parts := strings.SplitN(v, "'", 3)
			if len(parts) == 3 && strings.EqualFold(parts[0], "utf-8") {
				if name := percentDecode(parts[2]); utf8.ValidString(name) {
					return name
				}
			}
		case strings.EqualFold(k, "filename"):
			plain = v
		}
	}
	return plain
}

// dispositionSections splits at the semicolons outside of quotes, and unquotes.
func dispositionSections(value string) []string {
	var out []string
	var b strings.Builder
	quoted, escaped := false, false
	for _, c := range value {
		switch {
		case escaped:
			b.WriteRune(c)
			escaped = false
		case c == '\\' && quoted:
			escaped = true
		case c == '"':
			quoted = !quoted
		case c == ';' && !quoted:
			out = append(out, b.String())
			b.Reset()
		default:
			b.WriteRune(c)
		}
	}
	return append(out, b.String())
}

// percentDecode leaves what isn't an escape as it is.
func percentDecode(s string) string {
	hex := func(c byte) int { return strings.IndexByte("0123456789abcdef", c|0x20) }
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] == '%' && i+2 < len(s) {
			if hi, lo := hex(s[i+1]), hex(s[i+2]); hi >= 0 && lo >= 0 {
				b.WriteByte(byte(hi<<4 | lo))
				i += 2
				continue
			}
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

// sanitize makes a plain file name: no folders, control or reserved characters, no
// leading dots (hidden files), no device name of Windows, bounded length. "" if
// nothing is left.
func sanitize(name string) string {
	name = name[strings.LastIndexAny(name, `/\`)+1:]
	name = strings.Map(func(c rune) rune {
		switch {
		// Bidi controls could show "exe.png" for a name that ends in ".exe".
		case unicode.IsControl(c), unicode.Is(unicode.Bidi_Control, c):
			return -1
		case strings.ContainsRune(`<>:"|?*`, c):
			return '_'
		}
		return c
	}, strings.ToValidUTF8(name, "_"))
	name = strings.TrimRight(strings.TrimLeft(name, ". "), ". ")
	// A finished file with our suffix would be swept as a leftover.
	for len(name) >= len(partSuffix) && strings.EqualFold(name[len(name)-len(partSuffix):], partSuffix) {
		name = strings.TrimRight(name[:len(name)-len(partSuffix)], ". ")
	}
	if isDevice(name) {
		name = "_" + name
	}
	if len(name) <= maxName {
		return name
	}
	stem, ext := splitExt(name)
	if len(ext) > 20 {
		stem, ext = name, ""
	}
	end := maxName - len(ext)
	for !utf8.RuneStart(stem[end]) {
		end--
	}
	return strings.TrimRight(stem[:end], ". ") + ext
}

// isDevice: Windows opens the device for these names, whatever the extension.
func isDevice(name string) bool {
	stem, _, _ := strings.Cut(name, ".")
	stem = strings.ToUpper(strings.TrimRight(stem, " "))
	switch stem {
	case "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$":
		return true
	}
	port, ok := strings.CutPrefix(stem, "COM")
	if !ok {
		port, ok = strings.CutPrefix(stem, "LPT")
	}
	return ok && utf8.RuneCountInString(port) == 1 && strings.ContainsAny(port, "0123456789¹²³")
}

// splitExt splits "a.png" into "a" and ".png".
func splitExt(name string) (stem, ext string) {
	if i := strings.LastIndexByte(name, '.'); i > 0 {
		return name[:i], name[i:]
	}
	return name, ""
}

// eachName calls try with name, "name (1)", "name (2)", ... in dir, each followed by
// suffix, until one isn't taken.
func eachName(dir, name, suffix string, try func(path string) error) (string, error) {
	stem, ext := splitExt(name)
	for n := range 1000 {
		if n > 0 {
			name = fmt.Sprintf("%s (%d)%s", stem, n, ext)
		}
		path := filepath.Join(dir, name+suffix)
		if err := try(path); !errors.Is(err, fs.ErrExist) {
			return path, err
		}
	}
	return "", errors.New("too many files of the same name")
}

func createUnique(dir, name, suffix string) (file *os.File, err error) {
	_, err = eachName(dir, name, suffix, func(path string) (err error) {
		file, err = os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o666)
		return err
	})
	return file, err
}

// link is os.Link; tests replace it.
var link = os.Link

// publish gives the complete part file its final, free name. It never replaces a
// file: a hard link fails when the name is taken.
func publish(part, dir, name string) (string, error) {
	path, err := eachName(dir, name, "", func(path string) error { return link(part, path) })
	if err == nil {
		os.Remove(part) // else a second name of the same file, swept later
		return path, nil
	}
	// No hard links here (FAT, some network drives): reserve a free name, then
	// replace the empty file.
	file, err := createUnique(dir, name, "")
	if err != nil {
		return "", err
	}
	file.Close()
	if err := os.Rename(part, file.Name()); err != nil {
		os.Remove(file.Name())
		return "", err
	}
	return file.Name(), nil
}

// sweep deletes unfinished files in dir, of a run that was killed, that nobody wrote
// to for minAge. Other files, such as a browser's .part files, are left alone.
func sweep(dir string, minAge time.Duration) (n int) {
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), partSuffix) || !e.Type().IsRegular() {
			continue
		}
		info, err := e.Info()
		if err != nil || minAge > 0 && time.Since(info.ModTime()) < minAge {
			continue
		}
		if os.Remove(filepath.Join(dir, e.Name())) == nil {
			n++
		}
	}
	return n
}
