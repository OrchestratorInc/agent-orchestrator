//go:build !windows

package diskusage

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func blocks(t *testing.T, path string) int64 {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info.Sys().(*syscall.Stat_t).Blocks * 512
}

func TestDirCountsAFileWhoseHardLinksAreAllInside(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, bytes.Repeat([]byte("x"), 64*1024), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(file, filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}

	got, err := Dir(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	want := blocks(t, file) + blocks(t, dir)
	if got != want {
		t.Fatalf("Dir() = %d, want %d (the file's blocks plus the directory's)", got, want)
	}
}

func TestDirLeavesOutAFileWithAHardLinkOutside(t *testing.T) {
	dir := t.TempDir()
	outside := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, bytes.Repeat([]byte("x"), 64*1024), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(file, filepath.Join(outside, "link")); err != nil {
		t.Fatal(err)
	}

	got, err := Dir(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	want := blocks(t, dir)
	if got != want {
		t.Fatalf("Dir() = %d, want %d (the directory's blocks only)", got, want)
	}
}

func TestDirCountsOneFileWithASingleLinkOnce(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, bytes.Repeat([]byte("x"), 64*1024), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := Dir(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	want := blocks(t, file) + blocks(t, dir)
	if got != want {
		t.Fatalf("Dir() = %d, want %d", got, want)
	}
}

func TestDirCountsThreeLinksInsideOnce(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, bytes.Repeat([]byte("x"), 64*1024), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"second", "third"} {
		if err := os.Link(file, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}

	got, err := Dir(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	want := blocks(t, file) + blocks(t, dir)
	if got != want {
		t.Fatalf("Dir() = %d, want %d (the blocks counted once)", got, want)
	}
}
