//go:build linux || darwin

package desktopauth

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestPrivateSocket(t *testing.T) {
	home, err := os.MkdirTemp("/tmp", "ao-auth-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(home)
	t.Setenv("HOME", filepath.Join(home, strings.Repeat("deep", 40)))
	dir := filepath.Join(home, strings.Repeat("long", 40))
	path, err := socketPath(dir)
	other, _ := socketPath(dir + "2")
	if err != nil || len(path) >= 104 || path == other {
		t.Fatalf("invalid socket paths %q %q: %v", path, other, err)
	}
	l, err := listen(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(filepath.Dir(path))
	defer l.Close()
	if _, err := listen(dir); !errors.Is(err, syscall.EADDRINUSE) {
		t.Fatalf("live socket replaced: %v", err)
	}
	if ownedBy(path, os.ModeSocket, os.Geteuid()+1) {
		t.Fatal("accepted a foreign owner")
	}
	for _, p := range []string{path, filepath.Dir(path)} {
		info, err := os.Lstat(p)
		if err != nil {
			t.Fatal(err)
		}
		expected := os.FileMode(0o600)
		if info.IsDir() {
			expected = 0o700
		}
		if info.Mode().Perm() != expected {
			t.Fatalf("%s has mode %v", p, info.Mode())
		}
		if err := os.Chmod(p, expected|0o040); err != nil {
			t.Fatal(err)
		}
		if _, err := dial(t.Context(), dir); !errors.Is(err, os.ErrPermission) {
			t.Fatalf("dial accepted non-private %s: %v", p, err)
		}
		if err := os.Chmod(p, expected); err != nil {
			t.Fatal(err)
		}
	}
}

func TestStaleSocket(t *testing.T) {
	dir := t.TempDir()
	l, err := listen(dir)
	if err != nil {
		t.Fatal(err)
	}
	l.(*net.UnixListener).SetUnlinkOnClose(false)
	if err := l.Close(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if c := Lookup(ctx, dir, Request{CloudURL: "https://cloud.example.com"}); c != (Credential{}) || ctx.Err() != nil {
		t.Fatal("stale socket did not fail fast")
	}
	restarted, err := listen(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer restarted.Close()
}
