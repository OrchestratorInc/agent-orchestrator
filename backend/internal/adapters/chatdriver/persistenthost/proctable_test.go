package persistenthost

import (
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestHostProcesses(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const data = "/Users/me/.ao/data"
	argv := map[int][]string{
		101: {"/Applications/Agent Orchestrator.app/Contents/Resources/daemon/ao-chat-host", "s-1", data, "/w", "--", "codex", "app-server"},
		102: {exe, "chat-host", "s-2", data, "/w", "acp", "fp", "--", "node", "agent.js"},
		// Not hosts of data: arguments that only look like a host's, another
		// executable's subcommand, and a data dir that only begins with data,
		// which ps prints the same as data followed by another argument.
		103: {"/usr/bin/python3", "tool.py", "chat-host", "s-3", data, "/w"},
		104: {"/usr/local/bin/other", "chat-host", "s-4", data, "/w"},
		105: {"/usr/local/bin/ao-chat-host", "s-5", data + " other", "/w", "--", "codex"},
		// This process, and pid 1.
		106: {"/usr/local/bin/ao-chat-host", "s-6", data, "/w", "--", "codex"},
		1:   {"/usr/local/bin/ao-chat-host", "s-7", data, "/w", "--", "codex"},
	}
	var procs []process
	for _, pid := range []int{101, 102, 103, 104, 105, 106, 1, 107} {
		procs = append(procs, process{pid: pid, ppid: 1, age: time.Duration(pid) * time.Second})
	}

	got := hostProcesses(procs, data, 106, func(pid int) ([]string, error) {
		if args, ok := argv[pid]; ok {
			return args, nil
		}
		return nil, os.ErrNotExist // 107 exited, or belongs to another user.
	})
	want := []hostProcess{
		{pid: 101, sessionID: "s-1", age: 101 * time.Second},
		{pid: 102, sessionID: "s-2", age: 102 * time.Second},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("hosts = %+v, want %+v", got, want)
	}
}

func TestParsePS(t *testing.T) {
	got := parsePS("  101     1 1-02:03:04\n  102   101      05:07\n  103   101   bogus\nnot a process line\n")
	want := []process{
		{pid: 101, ppid: 1, age: 26*time.Hour + 3*time.Minute + 4*time.Second},
		{pid: 102, ppid: 101, age: 5*time.Minute + 7*time.Second},
		{pid: 103, ppid: 101},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("processes = %+v, want %+v", got, want)
	}
}

func TestParseProcStat(t *testing.T) {
	// Fields 5 to 21 are zero; field 22, the start time, is 12345 ticks.
	stat := "4242 (ao chat (host)) S 4100" + strings.Repeat(" 0", 17) + " 12345 0 0\n"
	got, ok := parseProcStat(4242, []byte(stat), 200)
	want := process{pid: 4242, ppid: 4100, age: 76550 * time.Millisecond}
	if !ok || got != want {
		t.Fatalf("process = %+v ok=%v, want %+v", got, ok, want)
	}
	if _, ok := parseProcStat(1, []byte("1 (init) S 0 0"), 200); ok {
		t.Fatal("parsed a stat line that has no start time")
	}
}
