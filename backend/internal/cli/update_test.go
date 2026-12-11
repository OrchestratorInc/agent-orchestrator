package cli

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func TestUpdateRunsTheInstallerForAHostInstall(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the CLI installer supports macOS and Linux")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	release := filepath.Join(home, ".ao", "host", "releases", "20261211000000-1")
	daemonDir := filepath.Join(release, "resources", "daemon")
	if err := os.MkdirAll(daemonDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(daemonDir, "ao"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	current := filepath.Join(home, ".ao", "host", "current")
	if err := os.Symlink(release, current); err != nil {
		t.Fatal(err)
	}
	appAO := filepath.Join(home, "app-ao")
	if err := os.WriteFile(appAO, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	hostAO := filepath.Join(current, "resources", "daemon", "ao")

	for _, tc := range []struct {
		name, exe, version string
		want               []string
		wantErr            string
	}{
		{"stable", hostAO, "0.15.20", []string{"-c", updateScript, "ao-update", installScriptURL}, ""},
		{"nightly", hostAO, "0.15.20-nightly.202612110641", []string{"-c", updateScript, "ao-update", installScriptURL, "--nightly"}, ""},
		{"app", appAO, "0.15.20", nil, "update the app"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			old := Version
			Version = tc.version
			t.Cleanup(func() { Version = old })
			var got []string
			err := executeWithDeps(Deps{
				Out:        io.Discard,
				Err:        io.Discard,
				Executable: func() (string, error) { return tc.exe, nil },
				RunInteractiveCommand: func(_ context.Context, name, _ string, args []string, _ io.Reader, _, _ io.Writer) error {
					if name != "sh" {
						t.Errorf("ran %q, want sh", name)
					}
					got = args
					return nil
				},
			}, []string{"update"})
			if tc.wantErr == "" && err != nil {
				t.Fatal(err)
			}
			if tc.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantErr)) {
				t.Fatalf("err = %v, want %q", err, tc.wantErr)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("args = %q, want %q", got, tc.want)
			}
		})
	}
}
