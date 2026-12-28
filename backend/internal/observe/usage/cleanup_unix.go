//go:build !windows

package usage

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

type cleanupFile struct {
	file *os.File
	root *os.Root
	name string
}

func openCleanupFile(artifactPath string) (*cleanupFile, error) {
	dir := filepath.Dir(artifactPath)
	name := filepath.Base(artifactPath)
	dirInfo, err := os.Lstat(dir)
	if err != nil {
		return nil, err
	}
	if !dirInfo.Mode().IsDir() {
		return nil, os.ErrInvalid
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	file, err := root.OpenFile(name, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		_ = root.Close()
		return nil, err
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		_ = file.Close()
		_ = root.Close()
		if err != nil {
			return nil, err
		}
		return nil, os.ErrInvalid
	}
	return &cleanupFile{file: file, root: root, name: name}, nil
}

func (c *cleanupFile) removeVerified(committedOffset int64, committed transcriptSnapshot) error {
	unchanged, err := transcriptSnapshotUnchanged(c.file, committedOffset, committed)
	if err != nil {
		return err
	}
	if !unchanged {
		return errCleanupSnapshotChanged
	}
	fileInfo, err := c.file.Stat()
	if err != nil {
		return err
	}
	pathInfo, err := c.root.Lstat(c.name)
	if err != nil {
		return err
	}
	if !pathInfo.Mode().IsRegular() || !os.SameFile(fileInfo, pathInfo) ||
		pathInfo.Size() != committed.size || !pathInfo.ModTime().Equal(committed.modTime) {
		return errCleanupSnapshotChanged
	}
	return c.root.Remove(c.name)
}

func (c *cleanupFile) close() {
	_ = c.file.Close()
	_ = c.root.Close()
}

func removeEmptyDirOnly(parentDir, name string) error {
	dirFile, err := os.OpenFile(parentDir, os.O_RDONLY|unix.O_DIRECTORY, 0)
	if err != nil {
		return err
	}
	defer func() { _ = dirFile.Close() }()
	raw, err := dirFile.SyscallConn()
	if err != nil {
		return err
	}
	var unlinkErr error
	if err := raw.Control(func(fd uintptr) {
		unlinkErr = unix.Unlinkat(int(fd), name, unix.AT_REMOVEDIR)
	}); err != nil {
		return err
	}
	switch {
	case errors.Is(unlinkErr, unix.ENOENT):
		return os.ErrNotExist
	case errors.Is(unlinkErr, unix.ENOTEMPTY), errors.Is(unlinkErr, unix.EEXIST):
		return syscall.ENOTEMPTY
	case errors.Is(unlinkErr, unix.ENOTDIR), errors.Is(unlinkErr, unix.EINVAL):
		return syscall.ENOTDIR
	default:
		return unlinkErr
	}
}
