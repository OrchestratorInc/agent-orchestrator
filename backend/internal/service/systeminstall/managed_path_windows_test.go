package systeminstall

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestManagedNPMOwnershipThroughWindowsJunction(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "codex")
	service := &Service{managedRoot: root}
	record := managedRecord{Method: "npm", Package: "@openai/codex", CLI: "codex", Version: "0.174.0", Dir: "v1", BinRel: "codex.cmd"}
	if err := os.MkdirAll(target, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(target, "managed.json"), mustJSON(record), 0o600); err != nil {
		t.Fatal(err)
	}
	plan := Plan{Target: TargetCodex, Method: "npm", Package: "@openai/codex"}
	suffix := filepath.Join("node_modules", "@openai", "codex", "node_modules",
		"@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe")

	for _, tc := range []struct {
		name    string
		release string
		want    bool
	}{
		{"managed release", filepath.Join(target, "versions", "v1"), true},
		{"external release", t.TempDir(), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			exe := filepath.Join(tc.release, suffix)
			if err := os.MkdirAll(filepath.Dir(exe), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(exe, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			current := filepath.Join(target, "current")
			makeTestWindowsJunction(t, current, tc.release)
			t.Cleanup(func() {
				if err := os.Remove(current); err != nil {
					t.Errorf("remove junction: %v", err)
				}
			})
			if got := service.methodOwnsBinary(t.Context(), plan, filepath.Join(current, suffix)); got != tc.want {
				t.Errorf("methodOwnsBinary = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestForgetReplacedBinaryAfterWindowsJunctionMoves(t *testing.T) {
	root := t.TempDir()
	versions := filepath.Join(root, "versions")
	current := filepath.Join(root, "current")
	suffix := filepath.Join("node_modules", "codex.exe")
	for _, name := range []string{"v1", "v2"} {
		path := filepath.Join(versions, name, suffix)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("binary"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	makeTestWindowsJunction(t, current, filepath.Join(versions, "v1"))
	path := filepath.Join(current, suffix)
	s := &Service{updateAdvisories: map[Target]UpdateAdvisory{
		TargetCodex: {binaryIdentity: identifyBinary(path)},
	}}
	s.forgetReplacedBinary(TargetCodex)
	if _, cached := s.updateAdvisories[TargetCodex]; !cached {
		t.Fatal("unchanged junction dropped the cached advisory")
	}

	if err := os.Remove(current); err != nil {
		t.Fatal(err)
	}
	makeTestWindowsJunction(t, current, filepath.Join(versions, "v2"))
	s.forgetReplacedBinary(TargetCodex)
	if _, cached := s.updateAdvisories[TargetCodex]; cached {
		t.Fatal("repointed junction kept the stale advisory")
	}
}

func makeTestWindowsJunction(t *testing.T, link, target string) {
	t.Helper()
	out, err := exec.CommandContext(t.Context(), "cmd", "/c", "mklink", "/J", link, target).CombinedOutput()
	if err != nil {
		t.Fatalf("create junction: %v: %s", err, out)
	}
}
