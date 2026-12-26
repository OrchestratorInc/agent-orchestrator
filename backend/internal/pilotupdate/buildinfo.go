// Package pilotupdate checks, builds and (in later changes) installs new builds
// of the fork's main branch for the pilot. All its state is under the pilot
// folder in ~/.ao.
package pilotupdate

import (
	"fmt"
	"regexp"
	"strings"
)

// Build data of the ao-pilot binary. The updater sets these with -ldflags.
var (
	Version = "dev"
	Commit  = ""
	Date    = ""
)

// VersionString has the same shape as `ao version`:
// "<version> commit <c> built <d>".
func VersionString() string {
	parts := []string{Version}
	if Commit != "" {
		parts = append(parts, "commit "+Commit)
	}
	if Date != "" {
		parts = append(parts, "built "+Date)
	}
	return strings.Join(parts, " ")
}

var commitInVersion = regexp.MustCompile(`commit ([0-9a-f]{7,40})`)

// CommitOf returns the commit that a version line names, or "".
func CommitOf(versionLine string) string {
	if m := commitInVersion.FindStringSubmatch(versionLine); m != nil {
		return m[1]
	}
	return ""
}

// SameCommit reports whether two commit names point at one commit. Either may
// be a short name, so one must be a prefix of the other.
func SameCommit(a, b string) bool {
	a, b = strings.ToLower(strings.TrimSpace(a)), strings.ToLower(strings.TrimSpace(b))
	if len(a) < 7 || len(b) < 7 {
		return false
	}
	return strings.HasPrefix(a, b) || strings.HasPrefix(b, a)
}

func short(sha string) string {
	if len(sha) > 12 {
		return sha[:12]
	}
	return sha
}

func errorf(format string, args ...any) error { return fmt.Errorf("pilot update: "+format, args...) }
