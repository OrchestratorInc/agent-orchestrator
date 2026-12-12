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
			out, err := exec.CommandContext(t.Context(), "cmd", "/c", "mklink", "/J", current, tc.release).CombinedOutput()
			if err != nil {
				t.Fatalf("create junction: %v: %s", err, out)
			}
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
