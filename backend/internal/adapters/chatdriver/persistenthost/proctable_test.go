package persistenthost

import (
	"os"
	"slices"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

func TestHostProcesses(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const data = "/Users/me/.ao/data"
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	argv := map[int][]string{
		101: {"/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao-chat-host", "s-1", data, "/w", "--", "codex", "app-server"},
		102: {exe, "chat-host", "s-2", data, "/w", "acp", "fp", "--", "node", "agent.js"},
		// Not hosts of data: arguments that only look like a host's, another
		// executable's subcommand, and a data dir that only begins with data,
		// which ps prints the same as data followed by another argument.
		103: {"/usr/bin/python3", "tool.py", "chat-host", "s-3", data, "/w"},
		104: {"/usr/local/bin/other", "chat-host", "s-4", data, "/w"},
		105: {"/usr/local/bin/ao-chat-host", "s-5", data + " other", "/w", "--", "codex"},
		// This process, pid 1, and a host whose start identity is unknown, so a
		// later stop could not tell it from a process that reused its pid.
		106: {"/usr/local/bin/ao-chat-host", "s-6", data, "/w", "--", "codex"},
		1:   {"/usr/local/bin/ao-chat-host", "s-7", data, "/w", "--", "codex"},
		108: {"/usr/local/bin/ao-chat-host", "s-8", data, "/w", "--", "codex"},
	}
	ids := map[int]procmem.Identity{
		101: {PPID: 1, Start: "a", StartedAt: now.Add(-26 * time.Hour)},
		102: {PPID: 1, Start: "b"}, // start time unknown: age 0 spares it
		103: {PPID: 1, Start: "c"},
		104: {PPID: 1, Start: "d"},
		105: {PPID: 1, Start: "e"},
		106: {PPID: 1, Start: "f"},
		1:   {PPID: 0, Start: "g"},
		107: {PPID: 1, Start: "h"}, // exited, or another user's: no arguments
		108: {PPID: 1},
	}

	got := hostProcesses(ids, data, 106, now, func(pid int) ([]string, error) {
		if args, ok := argv[pid]; ok {
			return args, nil
		}
		return nil, os.ErrNotExist
	})
	want := []hostProcess{
		{pid: 101, sessionID: "s-1", start: "a", age: 26 * time.Hour},
		{pid: 102, sessionID: "s-2", start: "b"},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("hosts = %+v, want %+v", got, want)
	}
}

func TestStillRunning(t *testing.T) {
	ids := map[int]procmem.Identity{10: {Start: "a"}, 11: {Start: "b"}, 12: {}, 13: {Start: "d"}}
	providers := map[int]string{
		10: "a", // the same process
		11: "x", // the pid now belongs to another process
		12: "c", // its identity can no longer be read
		13: "",  // its identity could not be read when it was captured
		14: "e", // gone
	}
	if got, want := stillRunning(ids, providers), []int{10, 12, 13}; !slices.Equal(got, want) {
		t.Fatalf("running = %v, want %v", got, want)
	}
}
