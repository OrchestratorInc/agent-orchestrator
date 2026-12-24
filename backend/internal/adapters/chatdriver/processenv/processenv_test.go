package processenv

import (
	"slices"
	"strings"
	"testing"
)

func TestMergeInheritsDaemonEnvironmentAndAppliesOverlay(t *testing.T) {
	// Windows has prefix-related names such as PROGRAMFILES and PROGRAMFILES(X86).
	t.Setenv("AO_PROCESSENV", "prefix")
	t.Setenv("AO_PROCESSENV(X86)", "related")
	t.Setenv("AO_PROCESSENV_INHERITED", "parent")
	t.Setenv("AO_PROCESSENV_REPLACED", "old")

	got := Merge(map[string]string{
		"AO_PROCESSENV_REPLACED": "new",
		"AO_PROCESSENV_SESSION":  "session",
	})
	if !slices.IsSorted(got) {
		t.Fatalf("environment is not sorted: %v", got)
	}
	want := map[string]string{
		"AO_PROCESSENV_INHERITED": "parent",
		"AO_PROCESSENV_REPLACED":  "new",
		"AO_PROCESSENV_SESSION":   "session",
	}
	for _, entry := range got {
		key, value, ok := strings.Cut(entry, "=")
		if ok {
			if expected, exists := want[key]; exists {
				if value != expected {
					t.Fatalf("%s = %q, want %q", key, value, expected)
				}
				delete(want, key)
			}
		}
	}
	if len(want) != 0 {
		t.Fatalf("missing environment values: %v", want)
	}
}

func TestMergeWindowsExactPATHWinsConflictingOverlaySpelling(t *testing.T) {
	for range 1000 {
		got := merge(
			[]string{"Path=inherited"},
			map[string]string{"Path": "project", "PATH": "ao-pinned"},
			true,
		)
		var paths []string
		for _, entry := range got {
			key, _, _ := strings.Cut(entry, "=")
			if strings.EqualFold(key, "PATH") {
				paths = append(paths, entry)
			}
		}
		if !slices.Equal(paths, []string{"PATH=ao-pinned"}) {
			t.Fatalf("PATH entries = %v, want protected AO PATH", paths)
		}
	}
}

func TestMergeWindowsDropsAmbientMarkersRegardlessOfSpelling(t *testing.T) {
	in := []string{"PATH=/bin", "claudecode=1", "Claude_Code_Session_ID=abc", "CLAUDE_CODE_CHILD_SESSION=1"}

	// Windows treats environment names as case-insensitive, so any spelling
	// of an ambient marker is an effective marker there.
	got := merge(in, nil, true)
	for _, entry := range got {
		key, _, _ := strings.Cut(entry, "=")
		if strings.EqualFold(key, "CLAUDECODE") || strings.EqualFold(key, "CLAUDE_CODE_SESSION_ID") || strings.EqualFold(key, "CLAUDE_CODE_CHILD_SESSION") {
			t.Fatalf("ambient marker %q survived the Windows filter: %v", key, got)
		}
	}

	// POSIX lookups stay exact-case: unusual spellings are ordinary
	// environment entries there, and the uppercase marker still drops.
	posix := merge(in, nil, false)
	if !slices.Contains(posix, "claudecode=1") || !slices.Contains(posix, "Claude_Code_Session_ID=abc") {
		t.Fatalf("POSIX filtering must stay exact-case: %v", posix)
	}
	if slices.Contains(posix, "CLAUDE_CODE_CHILD_SESSION=1") {
		t.Fatalf("uppercase marker must drop on POSIX too: %v", posix)
	}

	// Explicit overlay values are written after the filter and win.
	overlayed := merge([]string{"CLAUDECODE=ambient"}, map[string]string{"CLAUDECODE": "user"}, true)
	if !slices.Contains(overlayed, "CLAUDECODE=user") {
		t.Fatalf("explicit overlay value lost: %v", overlayed)
	}
}

func TestMergeKeepsUserConfigurationKnobs(t *testing.T) {
	// Settings are not identity markers: an inherited value reaches the
	// worker the way the user's own shell set it up, on every platform.
	in := []string{
		"CLAUDE_EFFORT=high",
		"CLAUDE_CODE_MAX_CONTEXT_TOKENS=200000",
		"CLAUDE_CODE_SUBAGENT_MODEL=claude-haiku-5-5",
	}
	for _, caseInsensitive := range []bool{false, true} {
		got := merge(in, nil, caseInsensitive)
		for _, entry := range in {
			if !slices.Contains(got, entry) {
				t.Fatalf("caseInsensitive=%v: user configuration %q lost: %v", caseInsensitive, entry, got)
			}
		}
	}
}
