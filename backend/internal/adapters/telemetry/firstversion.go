package telemetry

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// firstVersionFile holds the version this install first ran. It is written
// once, by the first run that reaches it (daemon or desktop, whichever is
// first), and never changes, so events can be grouped by the release an
// install started on even after it updates. The desktop app reads and creates
// the same file (frontend/src/shared/telemetry.ts).
const firstVersionFile = "telemetry_first_version"

// firstVersionWindow bounds how old the install ID may be when the first
// version is recorded. An install that predates this file has already updated
// at least once, so its current version is not its first: it gets no value.
const firstVersionWindow = 24 * time.Hour

// firstVersionClockSkew is how far ahead of now a fresh install ID's timestamp
// may read before it is treated as a wrong clock rather than a new install.
const firstVersionClockSkew = time.Minute

// firstVersionPattern keeps the value to a version-number shape (0.15.8,
// 0.16.0-nightly.202612030602) so nothing else can ride the property.
var firstVersionPattern = regexp.MustCompile(`^\d+\.\d+\.\d+(?:[.+-][A-Za-z0-9.+-]+)?$`)

func validFirstVersion(v string) bool {
	return len(v) <= 64 && firstVersionPattern.MatchString(v)
}

// loadOrRecordFirstVersion returns the version this install first ran. When
// none is stored and the install ID was created within firstVersionWindow,
// the running version is recorded as the first. Empty means unknown (an
// install from before this file existed, or an unreadable file), and the
// property is then omitted rather than guessed.
func loadOrRecordFirstVersion(dataDir, version string, now time.Time) string {
	if dataDir == "" {
		return ""
	}
	file := filepath.Join(dataDir, firstVersionFile)
	for attempt := 0; attempt < 3; attempt++ {
		raw, err := os.ReadFile(file)
		if err == nil {
			if v := strings.TrimSpace(string(raw)); validFirstVersion(v) {
				return v
			}
			return ""
		}
		if !errors.Is(err, os.ErrNotExist) {
			return ""
		}
		version = strings.TrimSpace(version)
		if !validFirstVersion(version) {
			return ""
		}
		info, err := os.Stat(filepath.Join(dataDir, installIDFile))
		if err != nil {
			return ""
		}
		// A timestamp well in the future proves nothing about when the install
		// began. A just-created file can read slightly ahead of the clock.
		if age := now.Sub(info.ModTime()); age < -firstVersionClockSkew || age >= firstVersionWindow {
			return ""
		}
		// Write a complete temp file, then link it into place: the link fails if
		// another process won, and a reader never sees a half-written file.
		tmp, err := os.CreateTemp(dataDir, ".telemetry_first_version_*")
		if err != nil {
			return ""
		}
		_, writeErr := tmp.WriteString(version + "\n")
		closeErr := tmp.Close()
		if writeErr == nil && closeErr == nil {
			err = os.Link(tmp.Name(), file)
		}
		_ = os.Remove(tmp.Name())
		if writeErr != nil || closeErr != nil {
			return ""
		}
		if err == nil {
			return version
		}
		if !errors.Is(err, os.ErrExist) {
			return ""
		}
	}
	return ""
}
