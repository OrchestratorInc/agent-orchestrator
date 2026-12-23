package orchestratorfindings

import (
	"cmp"
	"regexp"
	"slices"
	"strings"
)

// versionRange is one stretch of vulnerable versions, such as ">= 7.0.0, < 7.1.0", and the version that ended it, empty
// when none has.
type versionRange struct {
	vulnerable, fixed string
}

func (r versionRange) has(version string) bool {
	for bound := range strings.SplitSeq(r.vulnerable, ",") {
		op, limit, _ := strings.Cut(strings.TrimSpace(bound), " ")
		d := compareVersions(version, limit)
		if ok := map[string]bool{"<": d < 0, "<=": d <= 0, "=": d == 0, ">=": d >= 0, ">": d > 0}[op]; !ok {
			return false
		}
	}
	return true
}

var knownRange = regexp.MustCompile(`^(?:[<>]=?|=) [vV]?\d[\w.+-]*(?:, ?(?:[<>]=?|=) [vV]?\d[\w.+-]*)*$`)

// readable is false for a range that has cannot tell about.
func (r versionRange) readable() bool { return knownRange.MatchString(r.vulnerable) }

// endsBefore reports that every version from the given one up is past the range.
func (r versionRange) endsBefore(version string) bool {
	for bound := range strings.SplitSeq(r.vulnerable, ",") {
		op, limit, _ := strings.Cut(strings.TrimSpace(bound), " ")
		if d := compareVersions(version, limit); (op == "<" && d >= 0) || ((op == "<=" || op == "=") && d > 0) {
			return true
		}
	}
	return false
}

// firstSafe is the smallest version from the given one up that is in none of the ranges that a version ended.
func firstSafe(version string, ranges []versionRange) string {
	for {
		i := slices.IndexFunc(ranges, func(r versionRange) bool {
			return r.fixed != "" && r.has(version) && compareVersions(r.fixed, version) > 0
		})
		if i < 0 {
			return version
		}
		version = ranges[i].fixed
	}
}

var (
	exactVersion = regexp.MustCompile(`^(?:= ?)?[vV]?(\d[\w.+-]*)$`)
	commitHash   = regexp.MustCompile(`^[0-9a-f]{40}$`)
	// lowestVersion finds the version that a requirement such as ">= 1.2, < 2", "^1.2" or "1.*.*" starts at.
	lowestVersion = regexp.MustCompile(`^(?:>= ?|\^|~>? ?)?[vV]?(\d+(?:\.\d+)*)`)
	versionPart   = regexp.MustCompile(`-?\d+|[a-z]+`)
	// releaseWords do not make a version a pre-release, as any other word does.
	releaseWords = []string{"android", "final", "ga", "jre", "p", "patch", "post", "r", "release", "sp"}
)

// compareVersions orders two versions of one package. It knows no ecosystem: numbers count by value, missing ones as
// zero, and a pre-release comes before its release.
func compareVersions(a, b string) int {
	x, y := versionParts(a), versionParts(b)
	for i := range max(len(x), len(y)) {
		var p, q string
		if i < len(x) {
			p = x[i]
		}
		if i < len(y) {
			q = y[i]
		}
		if d := cmp.Or(versionPartClass(p)-versionPartClass(q), compareNumbers(p, q)); d != 0 {
			return d
		}
	}
	return 0
}

func versionParts(version string) []string {
	version, _, _ = strings.Cut(strings.ToLower(version), "+")
	return versionPart.FindAllString(strings.TrimPrefix(version, "v"), -1)
}

// versionPartClass is -1 for what marks a pre-release, 0 for what adds nothing and 1 for a number.
func versionPartClass(part string) int {
	switch {
	case part == "" || strings.Trim(part, "0") == "" || slices.Contains(releaseWords, part):
		return 0
	case part[0] >= '0' && part[0] <= '9':
		return 1
	}
	return -1
}

func compareNumbers(a, b string) int {
	if versionPartClass(a) == 0 {
		return 0
	}
	// Python's dev releases come before all other pre-releases.
	a, b = strings.TrimLeft(strings.TrimPrefix(a, "dev"), "-0"), strings.TrimLeft(strings.TrimPrefix(b, "dev"), "-0")
	if a != "" && b != "" && a[0] <= '9' && b[0] <= '9' {
		if d := len(a) - len(b); d != 0 {
			return d
		}
	}
	return strings.Compare(a, b)
}
