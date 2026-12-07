//go:build windows

package hookutil

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// A reader that opens the hook file without FILE_SHARE_DELETE blocks its
// replacement until it closes; the write waits it out instead of failing.
func TestAtomicWriteFileWaitsOutAReaderHoldingTheTarget(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "hooks.json")
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil,
		windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatalf("open target: %v", err)
	}
	released := false
	release := func() {
		if !released {
			released = true
			_ = windows.CloseHandle(handle)
		}
	}
	t.Cleanup(release)

	// The error a held target really produces is one the retry treats as
	// transient.
	probe := filepath.Join(dir, "probe")
	if err := os.WriteFile(probe, []byte("probe"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(probe, path); err == nil || !isTransientRenameError(err) {
		t.Fatalf("rename over held target = %v; want a transient sharing error", err)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		time.Sleep(150 * time.Millisecond)
		release()
	}()
	err = AtomicWriteFile(path, []byte("new"), 0o600)
	<-done
	if err != nil {
		t.Fatalf("AtomicWriteFile: %v", err)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "new" {
		t.Fatalf("target = %q, %v; want new contents", data, err)
	}
}
