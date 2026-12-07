package daemon

import (
	"context"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/hostinstall"
)

func TestAdoptHostInstallOnlyForReleasedApps(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no ao launcher on Windows")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("AO_APPIMAGE", "")
	dataDir := filepath.Join(home, ".ao", "data")
	for _, tc := range []struct{ owner, version, dataDir string }{
		{"", "1.2.3", dataDir},
		{"app", "1.2.3-dev", dataDir},
		{"app", "dev", dataDir},
		{"app", "1.2.3", filepath.Join(home, "lab")},
	} {
		t.Setenv("AO_OWNER", tc.owner)
		if err := adoptHostInstall(context.Background(), tc.version, tc.dataDir); err != nil {
			t.Fatal(err)
		}
		if rec, _ := hostinstall.ReadRecord(home); rec.Owner != "" {
			t.Fatalf("%+v adopted: %+v", tc, rec)
		}
	}
	t.Setenv("AO_OWNER", "persistent")
	if err := adoptHostInstall(context.Background(), "1.2.3", dataDir); err != nil {
		t.Fatal(err)
	}
	if rec, _ := hostinstall.ReadRecord(home); rec.Owner != hostinstall.OwnerApp || rec.Version != "1.2.3" {
		t.Fatalf("record = %+v", rec)
	}
}
