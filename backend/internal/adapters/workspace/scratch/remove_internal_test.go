package scratch

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// An AO entry replaced between scan and removal is someone else's now: it is
// kept and reported dirty, and the marker that claimed it stays too.
func TestRemovePreservesEntryReplacedAfterScan(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, ".gitignore"), hookutil.GitignoreSentinel+"\n/.gitignore\n/node_modules/\n")
	nested := filepath.Join(root, "node_modules", botRecord)
	writeFile(t, nested, `{"repos":[],"files":[]}`)

	contents, err := scanScratchContents(root, false, false)
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	if contents.userWork {
		t.Fatal("scan saw user work in an AO-only folder")
	}
	if err := os.Remove(nested); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(nested, "notes.md"), "mine\n")

	if err := contents.remove(root); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("remove err = %v, want ErrWorkspaceDirty", err)
	}
	for _, kept := range []string{filepath.Join(nested, "notes.md"), filepath.Join(root, ".gitignore")} {
		if _, err := os.Stat(kept); err != nil {
			t.Fatalf("%s was not preserved: %v", kept, err)
		}
	}
}

// A directory AO lists is emptied file by file, never removed whole, so a file
// written into it after the scan is kept and reported dirty.
func TestRemovePreservesFileWrittenIntoListedDirectoryAfterScan(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, ".gitignore"), hookutil.GitignoreSentinel+"\n/.gitignore\n/__pycache__/\n")
	writeFile(t, filepath.Join(root, "__pycache__", "ao_activity.pyc"), "bytecode\n")

	contents, err := scanScratchContents(root, false, false)
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	if contents.userWork {
		t.Fatal("scan saw user work in an AO-only folder")
	}
	late := filepath.Join(root, "__pycache__", "late.txt")
	writeFile(t, late, "mine\n")

	if err := contents.remove(root); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("remove err = %v, want ErrWorkspaceDirty", err)
	}
	if _, err := os.Stat(late); err != nil {
		t.Fatalf("file written after the scan was not preserved: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "__pycache__", "ao_activity.pyc")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("AO file seen by the scan was not removed: %v", err)
	}
}

func TestRemovePreservesBotRecordReplacedBeforeQueueing(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, botRecord)
	const record = `{"repos":[],"files":[]}`
	writeFile(t, path, record)
	bot := readBotOwnership(root)
	tmp := filepath.Join(root, "replacement")
	writeFile(t, tmp, record)
	if err := os.Rename(tmp, path); err != nil {
		t.Fatal(err)
	}
	file, ok := bot.homeFile(path)
	if !ok {
		t.Fatal("bot record not recognized")
	}
	contents := scratchContents{files: []managedFile{file}}
	if err := contents.remove(root); !errors.Is(err, ports.ErrWorkspaceDirty) {
		t.Fatalf("remove err = %v, want ErrWorkspaceDirty", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("replacement lost: %v", err)
	}
}

func TestRemovePreservesRewrittenBotFiles(t *testing.T) {
	for _, name := range []string{botRecord, "REPOS.md", "OBJECTIVE.md"} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeFile(t, filepath.Join(root, botRecord), `{"repos":[],"files":[],"reposFile":true,"objectiveFile":true}`)
			writeFile(t, filepath.Join(root, "REPOS.md"), "# Repos\n\nOrchestrator keeps this list current. Do not edit it.\n")
			writeFile(t, filepath.Join(root, "OBJECTIVE.md"), "# Objective\n\nTest\nOrchestrator keeps this file current. Do not edit it.\n")
			contents, err := scanScratchContents(root, false, true)
			if err != nil || contents.userWork {
				t.Fatalf("scan: userWork=%v, err=%v", contents.userWork, err)
			}
			path := filepath.Join(root, name)
			writeFile(t, path, "user notes")
			if err := contents.remove(root); !errors.Is(err, ports.ErrWorkspaceDirty) {
				t.Fatalf("remove err = %v, want ErrWorkspaceDirty", err)
			}
			if got, err := os.ReadFile(path); err != nil || string(got) != "user notes" {
				t.Fatalf("rewrite lost: %q, %v", got, err)
			}
		})
	}
}

func TestErrorOriginStack(t *testing.T) {
	_, err := New(Options{})
	errorstest.RequireOriginStack(t, err, "adapters/workspace/scratch")
}
