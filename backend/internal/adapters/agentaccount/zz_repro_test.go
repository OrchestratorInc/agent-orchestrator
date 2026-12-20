package agentaccount

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReproMixedSQLite(t *testing.T) {
	dev, acct := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	os.MkdirAll(acct, 0o700)
	for _, n := range []string{"thread_history_1.sqlite", "thread_history_1.sqlite-wal", "thread_history_1.sqlite-shm"} {
		os.WriteFile(filepath.Join(dev, n), []byte("dev"), 0o600)
	}
	os.WriteFile(filepath.Join(acct, "thread_history_1.sqlite"), []byte("acct"), 0o600)
	c := &Codex{DeviceHome: dev}
	for i := 0; i < 2; i++ {
		if err := c.Prepare(acct); err != nil { t.Fatal(err) }
	}
	for _, n := range []string{"thread_history_1.sqlite", "thread_history_1.sqlite-wal", "thread_history_1.sqlite-shm"} {
		fi, _ := os.Lstat(filepath.Join(acct, n))
		t.Logf("%s symlink=%v", n, fi != nil && fi.Mode()&os.ModeSymlink != 0)
	}
}
