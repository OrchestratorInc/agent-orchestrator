package resourcestop

import (
	"fmt"
	"strings"
	"syscall"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentexit"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

var (
	healthy  = Machine{}
	lowDisk  = Machine{DiskLow: true}
	fullDisk = Machine{DiskLow: true, DiskCritical: true}
	noMemory = Machine{MemoryCritical: true}
)

func nodeError(message string) string {
	code, _, _ := strings.Cut(message, ":")
	return "Error: " + message + ", write\n    at Object.writeSync (node:fs:930:3)\n    at main (/app/cli.js:12:500) {\n  errno: -28,\n  code: '" + code + "',\n  syscall: 'write'\n}\n\nNode.js v22.1.0"
}

func TestClassifyExit(t *testing.T) {
	crash := agentexit.Report{ExitCode: 1}
	for _, tc := range []struct {
		name   string
		report agentexit.Report
		output string
		m      Machine
		want   Cause
	}{
		{"node ENOSPC", crash, "Error: ENOSPC: no space left on device, write", lowDisk, CauseDisk},
		{"go or rust message", crash, "write /repo/a: No space left on device (os error 28)", lowDisk, CauseDisk},
		{"python errno", crash, "OSError: [Errno 28] while saving", lowDisk, CauseDisk},
		{"windows message", crash, "There is not enough space on the disk.", lowDisk, CauseDisk},
		{"agent's own sqlite", crash, "SqliteError: database or disk is full", lowDisk, CauseDisk},
		{"quota needs no low volume", crash, "EDQUOT: disk quota exceeded, write", healthy, CauseDisk},
		{"aborted by a failed write", agentexit.Report{Signal: 6}, "no space left on device", lowDisk, CauseDisk},
		{"no text, volume full", crash, "Error: write failed", fullDisk, CauseDisk},

		{"text only quoted, disk fine", crash, "the log says: no space left on device", healthy, CauseNone},
		{"spent file watchers", crash, "Error: ENOSPC: System limit for number of file watchers reached", lowDisk, CauseNone},
		{"spent file watchers, node's whole error", crash, nodeError("ENOSPC: System limit for number of file watchers reached"), lowDisk, CauseNone},
		{"spent file watchers on a full disk", crash, "Error: ENOSPC: System limit for number of file watchers reached", fullDisk, CauseNone},
		{"volume only low", crash, "Error: boom", lowDisk, CauseNone},
		{"volume full, signed out", crash, "Invalid API key. Please run /login", fullDisk, CauseNone},
		{"volume full, rate limit", crash, "429 rate limit reached", fullDisk, CauseNone},
		{"volume full, own memory limit", agentexit.Report{ExitCode: 134}, "FATAL ERROR: JavaScript heap out of memory", fullDisk, CauseNone},
		{"clean end on a full disk", agentexit.Report{}, "no space left on device", fullDisk, CauseNone},
		{"stopped with a signal on a full disk", agentexit.Report{Signal: 15}, "no space left on device", fullDisk, CauseNone},
		{"ctrl-c on a full disk", agentexit.Report{ExitCode: 130}, "no space left on device", fullDisk, CauseNone},
		{"terminal closed on a full disk", agentexit.Report{Signal: 1}, "", fullDisk, CauseNone},

		{"node's whole error", crash, nodeError("ENOSPC: no space left on device"), lowDisk, CauseDisk},
		{"node's whole error, over quota", crash, nodeError("EDQUOT: disk quota exceeded"), healthy, CauseDisk},
		{"rate limit, then the failed write", crash, "429 rate limit, retrying\nENOSPC: no space left on device, write", lowDisk, CauseDisk},
		{"only mentioned, then signed out", crash, "    want ENOSPC, got nil\nI'll look at the failing test.\nError: 401 Unauthorized. Please run /login", lowDisk, CauseNone},
		{"only mentioned, then a segfault", agentexit.Report{ExitCode: 139}, "  test('shows no space left on device')  ok\n\nSegmentation fault: 11", lowDisk, CauseNone},
		{"only mentioned, long before the end", crash, "no space left on device\n" + strings.Repeat("reading a file\n", 15) + "Error: boom", lowDisk, CauseNone},
		{"quota only mentioned, then signed out", crash, "docs: handle 'Disk quota exceeded'\nError: 401 Unauthorized. Please run /login", healthy, CauseNone},
		{"quota only mentioned, then an unknown error", crash, "docs: handle 'Disk quota exceeded'\nError: boom", healthy, CauseNone},
		{"memory only mentioned, then signed out", crash, "FAIL alloc_test: cannot allocate memory\nError: API key expired", noMemory, CauseNone},

		{"killed with memory critical", agentexit.Report{Signal: 9}, "", noMemory, CauseMemory},
		{"killed, shell exit code", agentexit.Report{ExitCode: 137}, "", noMemory, CauseMemory},
		{"killed and the kernel says so", agentexit.Report{Signal: 9}, "", Machine{OOMKill: true}, CauseMemory},
		{"allocation failed", crash, "fatal error: runtime: out of memory: cannot allocate memory", noMemory, CauseMemory},
		{"windows commit limit", agentexit.Report{ExitCode: 0xC000012D}, "", healthy, CauseMemory},
		{"macOS: swap had no disk left", agentexit.Report{Signal: 9}, "", Machine{MemoryCritical: true, DiskLow: true, DiskCritical: true, SwapOnDisk: true}, CauseDisk},
		{"killed by someone", agentexit.Report{Signal: 9}, "", healthy, CauseNone},
		{"killed by someone on a full disk", agentexit.Report{Signal: 9}, "no space left on device", fullDisk, CauseNone},
		{"crash with memory critical", crash, "Error: boom", noMemory, CauseNone},
		{"segfault with memory critical", agentexit.Report{Signal: 11}, "", noMemory, CauseNone},
		{"allocation failed, memory fine", crash, "cannot allocate memory", healthy, CauseNone},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := ClassifyExit(tc.report, tc.output, tc.m); got != tc.want {
				t.Fatalf("cause = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestClassifyFailure(t *testing.T) {
	for _, tc := range []struct {
		name string
		text string
		m    Machine
		want Cause
	}{
		{"disk", "Internal error: ENOSPC: no space left on device, open '/x'", lowDisk, CauseDisk},
		{"provider's words, disk fine", "upstream: no space left on device", healthy, CauseNone},
		{"agent under the adapter was killed", "Claude Code process terminated by signal SIGKILL", noMemory, CauseMemory},
		{"killed, memory fine", "Claude Code process terminated by signal SIGKILL", healthy, CauseNone},
		{"rate limit on a full disk", "429 rate_limit_error", fullDisk, CauseNone},
		{"unknown failure on a full disk", "something broke", fullDisk, CauseNone},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := ClassifyFailure(tc.text, tc.m); got != tc.want {
				t.Fatalf("cause = %q, want %q", got, tc.want)
			}
		})
	}
}

type dbError int

func (e dbError) Error() string { return "constraint failed or not" }
func (e dbError) Code() int     { return int(e) }

func TestOwnWriteFull(t *testing.T) {
	for _, err := range []error{
		errors.Errorf("write: %w", syscall.ENOSPC), errors.Errorf("write: %w", errDiskQuota),
		errors.Errorf("project event: %w", dbError(13)), fmt.Errorf("exec: database or disk is full (13)"),
	} {
		if !OwnWriteFull(err) {
			t.Errorf("%v is a full disk", err)
		}
	}
	for _, err := range []error{nil, dbError(5), dbError(10), dbError(19), syscall.EACCES, errors.New("context canceled")} {
		if OwnWriteFull(err) {
			t.Errorf("%v is not a full disk", err)
		}
	}
}
