package kiro

import (
	"context"
	"slices"
	"strconv"
	"strings"
	"time"

	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// EffortLevels is the union of the levels https://kiro.dev/docs/models/effort
// lists for `kiro-cli chat --effort`: low through max for every model that has
// effort, plus none for the GPT-5.6 models. Levels vary by model and Kiro only
// warns about one the model lacks, so AO checks against the union to catch
// typos, which Kiro also only warns about. Keep this in sync with that page.
var EffortLevels = []string{"none", "low", "medium", "high", "xhigh", "max"}

// MinimumEffortVersion is the first Kiro CLI whose `chat` accepts --effort.
const MinimumEffortVersion = "2.6.0"

const effortVersionTimeout = 5 * time.Second

// NormalizeEffort trims and lowercases a level. ok is false for a nonempty
// level that is not in EffortLevels.
func NormalizeEffort(level string) (normalized string, ok bool) {
	normalized = strings.ToLower(strings.TrimSpace(level))
	return normalized, normalized == "" || slices.Contains(EffortLevels, normalized)
}

// EffortFlagSupported runs `<binary> --version` and reports whether that Kiro
// CLI accepts `chat --effort`. known is false when the version cannot be read,
// so callers pass the flag and leave the decision to the CLI.
func EffortFlagSupported(ctx context.Context, binary string) (supported, known bool, version string) {
	if strings.TrimSpace(binary) == "" {
		return false, false, ""
	}
	ctx, cancel := context.WithTimeout(ctx, effortVersionTimeout)
	defer cancel()
	out, err := aoprocess.CommandContext(ctx, binary, "--version").Output() //nolint:gosec // resolved Kiro binary
	if err != nil {
		return false, false, ""
	}
	version = parseVersion(string(out))
	if version == "" {
		return false, false, ""
	}
	return versionAtLeast(version, MinimumEffortVersion), true, version
}

// ProbeEffortFlag resolves the Kiro CLI on this machine and reports whether it
// accepts `chat --effort`. known is false when the binary or its version
// cannot be read: the level is then left to the CLI, and a missing binary is
// reported by the launch. Workers and reviewers both use it, so they agree on
// what counts as an unknown version.
func ProbeEffortFlag(ctx context.Context) (supported, known bool, version string) {
	binary, err := ResolveKiroBinary(ctx)
	if err != nil {
		return false, false, ""
	}
	return EffortFlagSupported(ctx, binary)
}

// parseVersion returns the first dotted version in `kiro-cli --version`
// output, for example "2.37.1" from "kiro-cli 2.37.1".
func parseVersion(output string) string {
	for _, field := range strings.Fields(output) {
		field = strings.TrimPrefix(field, "v")
		if _, ok := versionParts(field); ok {
			return field
		}
	}
	return ""
}

func versionAtLeast(got, minimum string) bool {
	a, okA := versionParts(got)
	b, okB := versionParts(minimum)
	if !okA || !okB {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return a[i] > b[i]
		}
	}
	return true
}

func versionParts(value string) ([3]int, bool) {
	var parts [3]int
	fields := strings.Split(value, ".")
	if len(fields) < 2 || len(fields) > 3 {
		return parts, false
	}
	for i, field := range fields {
		if i == 2 {
			// Tolerate a pre-release or build suffix such as 2.6.0-beta.
			if cut, _, found := strings.Cut(field, "-"); found {
				field = cut
			}
		}
		n, err := strconv.Atoi(field)
		if err != nil || n < 0 {
			return parts, false
		}
		parts[i] = n
	}
	return parts, true
}
