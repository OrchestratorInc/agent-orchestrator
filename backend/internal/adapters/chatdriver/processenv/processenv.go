// Package processenv builds child-process environments shared by Chat drivers.
package processenv

import (
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"os"
	"runtime"
	"sort"
	"strings"
)

// Merge overlays session-specific values on the daemon environment and returns
// the KEY=VALUE form expected by os/exec. Sorting makes launches deterministic
// enough to inspect and compare in tests and process diagnostics.
func Merge(overlay map[string]string) []string {
	return merge(agentlaunch.EnvironmentFor("", os.Environ()), overlay, runtime.GOOS == "windows")
}

func merge(environ []string, overlay map[string]string, caseInsensitive bool) []string {
	merged := make(map[string]string, len(environ)+len(overlay))
	for _, entry := range environ {
		if key, _, ok := strings.Cut(entry, "="); ok {
			if caseInsensitive {
				key = strings.ToUpper(key)
			}
			merged[key] = entry
		}
	}
	keys := make([]string, 0, len(overlay))
	for key := range overlay {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(i, j int) bool {
		if caseInsensitive && strings.EqualFold(keys[i], "PATH") != strings.EqualFold(keys[j], "PATH") {
			return !strings.EqualFold(keys[i], "PATH")
		}
		if caseInsensitive && (keys[i] == "PATH") != (keys[j] == "PATH") {
			return keys[j] == "PATH"
		}
		return keys[i] < keys[j]
	})
	for _, key := range keys {
		value := overlay[key]
		entry := key + "=" + value
		if caseInsensitive {
			key = strings.ToUpper(key)
		}
		merged[key] = entry
	}

	out := make([]string, 0, len(merged))
	for _, entry := range merged {
		out = append(out, entry)
	}
	sort.Strings(out)
	return out
}

// SplitSession separates per-chat values from the shared provider environment.
func SplitSession(env []string) ([]string, map[string]string) {
	common := make([]string, 0, len(env))
	session := make(map[string]string)
	for _, entry := range env {
		key, value, _ := strings.Cut(entry, "=")
		switch strings.ToUpper(key) {
		case "AO_SESSION_ID", "AO_SESSION", "AO_ISSUE_ID", "AO_RUNTIME_LAUNCH_ID", "AO_BROWSER_CAPABILITY", "AO_PREVIEW_CAPABILITY":
			session[key] = value
		default:
			common = append(common, entry)
		}
	}
	return common, session
}
