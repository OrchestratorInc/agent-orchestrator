//go:build unix

package devin

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestImportOpensRefuseFIFOWithoutBlocking(t *testing.T) {
	dir := t.TempDir()
	if err := syscall.Mkfifo(filepath.Join(dir, "source"), 0o600); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = root.Close() }()
	for name, open := range map[string]func() (*os.File, error){
		"source":         func() (*os.File, error) { return openImportSourceFile(root, "source") },
		"account config": func() (*os.File, error) { return openImportConfig(filepath.Join(dir, "source")) },
	} {
		done := make(chan error, 1)
		go func() {
			f, err := open()
			if f != nil {
				_ = f.Close()
			}
			done <- err
		}()
		select {
		case err := <-done:
			if err == nil {
				t.Fatalf("%s: accepted FIFO", name)
			}
		case <-time.After(time.Second):
			t.Fatalf("%s: open blocked before type check", name)
		}
	}
}
