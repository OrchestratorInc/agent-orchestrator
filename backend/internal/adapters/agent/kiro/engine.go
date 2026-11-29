package kiro

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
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
	// Pin reports that `kiro-cli chat` has --v2 and --v3, so AO names the
	// engine it wrote the agent file for instead of leaving the choice to Kiro.
	Pin bool
	// TrustWorkspace reports that `kiro-cli chat` has --trust-workspace.
	TrustWorkspace bool
}

const (
	// kiroV3DefaultVersion is the first CLI that starts V3 when no engine is
	// saved ("In Kiro CLI 3.0.0 or later, an interactive chat that names no
	// harness starts the V3 harness on a machine that can run it").
	kiroV3DefaultVersion   = "3.0.0"
	kiroEngineProbeTimeout = 5 * time.Second
)

// kiroGOOS is runtime.GOOS, replaced in tests.
var kiroGOOS = runtime.GOOS

// detectKiroEngine picks the engine AO writes the agent file for, and AO then
// pins it with --v2 or --v3 so Kiro cannot start the other one:
//
//   - A saved chat.agentEngine wins, as it does in Kiro.
//   - Otherwise CLI 3.0 and later start V3 on macOS and Windows, which Kiro
//     says can always run it. On Linux, Kiro starts V2 when glibc is too old
//     for V3 and exits when given --v3, and nothing reports which applies, so
//     AO keeps V2 there unless V3 is saved.
//   - Anything unreadable keeps V2, which is what CLIs before 3.0 start.
func detectKiroEngine(ctx context.Context, binary string) kiroEngineInfo {
	flags, _ := kiroChatHelpFlags(ctx, binary)
	info := kiroEngineInfo{Pin: flags.V2 && flags.V3, TrustWorkspace: flags.TrustWorkspace}
	switch savedKiroEngine(ctx, binary) {
	case "v3":
		info.Engine = kiroEngineV3
	case "v2", "v1":
		info.Engine = kiroEngineV2
	default:
		if kiroGOOS != "linux" && kiroVersionAtLeast(kiroCLIVersion(ctx, binary), kiroV3DefaultVersion) {
			info.Engine = kiroEngineV3
		}
	}
	return info
}

// kiroChatFlags are the engine flags `kiro-cli chat --help` lists.
type kiroChatFlags struct {
	V2, V3, TrustWorkspace bool
}

var kiroHelpFlag = regexp.MustCompile(`^\s+(?:-[A-Za-z], )?(--[a-z0-9-]+)\b`)

// kiroChatHelpFlags reads which engine flags this CLI's `chat` accepts. Old
// CLIs without V3 list none of them, and passing an unknown flag exits.
func kiroChatHelpFlags(ctx context.Context, binary string) (kiroChatFlags, error) {
	out, err := runKiroProbe(ctx, binary, "chat", "--help")
	if err != nil {
		return kiroChatFlags{}, err
	}
	var flags kiroChatFlags
	for _, line := range strings.Split(out, "\n") {
		match := kiroHelpFlag.FindStringSubmatch(line)
		if match == nil {
			continue
		}
		switch match[1] {
		case "--v2":
			flags.V2 = true
		case "--v3":
			flags.V3 = true
		case "--trust-workspace":
			flags.TrustWorkspace = true
		}
	}
	return flags, nil
}

// ReviewerEngineArgs returns the flags that keep a Kiro reviewer on V2, the
// only engine that enforces the reviewer's regex shell sandbox. A CLI whose
// `chat` has --v2 gets it; one without it predates V3 and starts V2 anyway.
// When the flags cannot be read the reviewer must not start unpinned, since
// Kiro 3.0 would pick V3 for it.
func ReviewerEngineArgs(ctx context.Context, binary string) ([]string, error) {
	flags, err := kiroChatHelpFlags(ctx, binary)
	if err != nil {
		return nil, fmt.Errorf("read `kiro-cli chat --help` to keep the reviewer on Kiro V2: %w", err)
	}
	if flags.V2 {
		return []string{"--v2"}, nil
	}
	return nil, nil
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
		return "", errors.New("no Kiro binary")
	}
	ctx, cancel := context.WithTimeout(ctx, kiroEngineProbeTimeout)
	defer cancel()
	out, err := aoprocess.CommandContext(ctx, binary, args...).Output() //nolint:gosec // resolved Kiro binary, fixed arguments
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
