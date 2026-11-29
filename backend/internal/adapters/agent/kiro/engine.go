package kiro

import (
	"context"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// kiroEngine is the Kiro CLI chat engine a launch runs on. V2 and V3 read
// different agent files and flags:
//
//   - V3 refuses an agent file whose prompt is an absolute file:// URI, rewrites
//     a V2-format file in place on startup, and shows a "trust all tools mode"
//     confirmation (default "No, exit") whenever --trust-all-tools is passed.
//     Tool approval comes from the agent file's permissions block instead.
//   - V2 refuses an agent file that has a permissions block at all.
type kiroEngine int

const (
	kiroEngineV2 kiroEngine = iota
	kiroEngineV3
)

// kiroEngineInfo is what one launch needs to know about the installed CLI.
type kiroEngineInfo struct {
	Engine kiroEngine
	// TrustWorkspace reports whether the CLI has --trust-workspace (2.34+).
	TrustWorkspace bool
}

const (
	// kiroV3DefaultVersion is the first CLI that starts V3 when no engine is
	// saved ("In Kiro CLI 3.0.0 or later, an interactive chat that names no
	// harness starts the V3 harness").
	kiroV3DefaultVersion = "3.0.0"
	// kiroTrustWorkspaceVersion added `chat --trust-workspace`.
	kiroTrustWorkspaceVersion = "2.34.0"
	kiroEngineProbeTimeout    = 5 * time.Second
)

// detectKiroEngine picks the engine the way Kiro does when no --v2/--v3 flag
// is given: the saved chat.agentEngine setting wins, and otherwise CLI 3.0 and
// later start V3. AO then passes --v3 explicitly, so the profile it wrote and
// the engine Kiro starts cannot disagree. Anything unreadable keeps V2, which
// is what CLIs before 3.0 start.
func detectKiroEngine(ctx context.Context, binary string) kiroEngineInfo {
	version := kiroCLIVersion(ctx, binary)
	info := kiroEngineInfo{TrustWorkspace: kiroVersionAtLeast(version, kiroTrustWorkspaceVersion)}
	switch savedKiroEngine(ctx, binary) {
	case "v3":
		info.Engine = kiroEngineV3
	case "v2", "v1":
		info.Engine = kiroEngineV2
	default:
		if kiroVersionAtLeast(version, kiroV3DefaultVersion) {
			info.Engine = kiroEngineV3
		}
	}
	return info
}

// savedKiroEngine reads `kiro-cli settings chat.agentEngine`, which prints for
// example "v3 (global)" and exits 1 when nothing is saved.
func savedKiroEngine(ctx context.Context, binary string) string {
	out, err := runKiroProbe(ctx, binary, "settings", "chat.agentEngine")
	if err != nil {
		return ""
	}
	fields := strings.Fields(out)
	if len(fields) == 0 {
		return ""
	}
	return strings.ToLower(fields[0])
}

// kiroCLIVersion returns the dotted version from `kiro-cli --version`, for
// example "2.37.1" from "kiro-cli 2.37.1", or "" when it cannot be read.
func kiroCLIVersion(ctx context.Context, binary string) string {
	out, err := runKiroProbe(ctx, binary, "--version")
	if err != nil {
		return ""
	}
	for _, field := range strings.Fields(out) {
		field = strings.TrimPrefix(field, "v")
		if _, ok := kiroVersionParts(field); ok {
			return field
		}
	}
	return ""
}

func runKiroProbe(ctx context.Context, binary string, args ...string) (string, error) {
	if strings.TrimSpace(binary) == "" {
		return "", exec.ErrNotFound
	}
	ctx, cancel := context.WithTimeout(ctx, kiroEngineProbeTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, binary, args...).Output() //nolint:gosec // resolved Kiro binary, fixed arguments
	return string(out), err
}

func kiroVersionAtLeast(got, minimum string) bool {
	a, okA := kiroVersionParts(got)
	b, okB := kiroVersionParts(minimum)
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

func kiroVersionParts(value string) ([3]int, bool) {
	var parts [3]int
	fields := strings.Split(value, ".")
	if len(fields) < 2 || len(fields) > 3 {
		return parts, false
	}
	for i, field := range fields {
		if i == 2 {
			// Tolerate a pre-release or build suffix such as 3.0.0-beta.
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

// StartsV3Engine reports whether `kiro-cli chat` at binary starts the V3
// engine when no --v2 or --v3 flag is given.
func StartsV3Engine(ctx context.Context, binary string) bool {
	return defaultKiroEngineDetector(ctx, binary).Engine == kiroEngineV3
}
