package telemetry

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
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

// olderBuildMarkers are files an earlier build leaves on its first run. Any of
// them means this install already ran before reaching this code, so the
// running version may be an update rather than the first; none is guessed.
// The desktop app checks the same names (frontend/src/shared/telemetry.ts).
var olderBuildMarkers = []string{tenureStateFile, installedEventFile, "telemetry_first_open_emitted"}

// mayRecordFirstVersion reports whether this run can be the install's first:
// the install ID was created within firstVersionWindow and no earlier run left
// a marker. The install ID's mtime is the anchor, as for days_since_install.
func mayRecordFirstVersion(dataDir string, now time.Time) bool {
	info, err := os.Stat(filepath.Join(dataDir, installIDFile))
	if err != nil {
		return false
	}
	// A timestamp well in the future proves nothing about when the install
	// began. A just-created file can read slightly ahead of the clock.
	if age := now.Sub(info.ModTime()); age < -firstVersionClockSkew || age >= firstVersionWindow {
		return false
	}
	for _, name := range olderBuildMarkers {
		if _, err := os.Lstat(filepath.Join(dataDir, name)); !errors.Is(err, os.ErrNotExist) {
			return false
		}
	}
	return true
}

// loadOrRecordFirstVersion returns the version this install first ran. When
// none is stored and mayRecordFirstVersion allows it, the running version is
// recorded as the first. Empty means unknown (an install from before this file
// existed, or an unreadable file), and the property is then omitted rather
// than guessed.
func loadOrRecordFirstVersion(dataDir, version string, now time.Time) string {
	if dataDir == "" {
		return ""
	}
	file := filepath.Join(dataDir, firstVersionFile)
	version = strings.TrimSpace(version)
	for attempt := 0; attempt < 3; attempt++ {
		raw, err := os.ReadFile(file)
		stored := strings.TrimSpace(string(raw))
		switch {
		case err == nil && stored != "":
			if validFirstVersion(stored) {
				return stored
			}
			return ""
		case err == nil:
			// An empty file is debris from a crash before the write reached
			// disk; a linked file is never empty. Replace it while the install
			// is still new enough to record.
			if !validFirstVersion(version) || !mayRecordFirstVersion(dataDir, now) {
				return ""
			}
			if err := os.Remove(file); err != nil && !errors.Is(err, os.ErrNotExist) {
				return ""
			}
			continue
		case !errors.Is(err, os.ErrNotExist):
			return ""
		}
		if !validFirstVersion(version) || !mayRecordFirstVersion(dataDir, now) {
			return ""
		}
		// Write and sync a complete temp file, then link it into place: the
		// link fails if another process won, a reader never sees a half-written
		// file, and a crash cannot leave the linked file empty.
		tmp, err := os.CreateTemp(dataDir, ".telemetry_first_version_*")
		if err != nil {
			return ""
		}
		_, writeErr := tmp.WriteString(version + "\n")
		if writeErr == nil {
			writeErr = tmp.Sync()
		}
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
