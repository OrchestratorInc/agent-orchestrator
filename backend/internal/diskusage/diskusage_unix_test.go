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

func TestDirCountsHardlinksWhoseLinksAreAllInside(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, bytes.Repeat([]byte("x"), 64*1024), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(file, filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(file)
	if err != nil {
		t.Fatal(err)
	}
	dirInfo, err := os.Lstat(dir)
	if err != nil {
		t.Fatal(err)
	}
	want := info.Sys().(*syscall.Stat_t).Blocks*512 + dirInfo.Sys().(*syscall.Stat_t).Blocks*512
	got, err := Dir(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Fatalf("Dir() = %d, want %d for a file whose two links are both inside the directory", got, want)
	}
}

func TestSumHardlinkBlocksExcludesGroupsWithChangedLinkCount(t *testing.T) {
	hardlinks := map[any]hardlinkStat{}
	recordHardlink(hardlinks, "inode", 3, 65536)
	recordHardlink(hardlinks, "inode", 2, 65536)
	if got := sumHardlinkBlocks(hardlinks); got != 0 {
		t.Fatalf("sumHardlinkBlocks() = %d, want 0 for an inode whose link count changed during the walk", got)
	}

	stable := map[any]hardlinkStat{}
	recordHardlink(stable, "inode", 2, 65536)
	recordHardlink(stable, "inode", 2, 65536)
	if got := sumHardlinkBlocks(stable); got != 65536 {
		t.Fatalf("sumHardlinkBlocks() = %d, want 65536 for a stable group", got)
	}

	single := map[any]hardlinkStat{}
	recordHardlink(single, "inode", 1, 4096)
	if got := sumHardlinkBlocks(single); got != 4096 {
		t.Fatalf("sumHardlinkBlocks() = %d, want 4096 for a stable single-link file", got)
	}
}
