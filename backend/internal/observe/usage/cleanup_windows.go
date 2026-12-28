//go:build windows

package usage

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

type claimedFile struct {
	file *os.File
}

type fileDispositionInfo struct {
	DeleteFile uint8
}

func openClaimedFile(claimDir, name string) (*claimedFile, error) {
	path := filepath.Join(claimDir, name)
	pathPtr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	handle, err := windows.CreateFile(
		pathPtr,
		windows.GENERIC_READ|windows.DELETE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return nil, mapCleanupPathError(err)
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		_ = windows.CloseHandle(handle)
		return nil, err
	}
	if info.FileAttributes&(windows.FILE_ATTRIBUTE_DIRECTORY|windows.FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
		_ = windows.CloseHandle(handle)
		return nil, os.ErrInvalid
	}
	return &claimedFile{file: os.NewFile(uintptr(handle), path)}, nil
}

func (c *claimedFile) removeVerified() error {
	raw, err := c.file.SyscallConn()
	if err != nil {
		return err
	}
	var setErr error
	if err := raw.Control(func(fd uintptr) {
		info := fileDispositionInfo{DeleteFile: 1}
		setErr = windows.SetFileInformationByHandle(
			windows.Handle(fd),
			windows.FileDispositionInfo,
			(*byte)(unsafe.Pointer(&info)),
			uint32(unsafe.Sizeof(info)),
		)
	}); err != nil {
		return err
	}
	return mapCleanupPathError(setErr)
}

func (c *claimedFile) close() {
	_ = c.file.Close()
}

func removeEmptyDirOnly(parentDir, name string) error {
	path := filepath.Join(parentDir, name)
	pathPtr, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	handle, err := windows.CreateFile(
		pathPtr,
		windows.DELETE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT,
		0,
	)
	if err != nil {
		return mapCleanupPathError(err)
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return err
	}
	if info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY == 0 ||
		info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return syscall.ENOTDIR
	}
	disposition := fileDispositionInfo{DeleteFile: 1}
	return mapCleanupPathError(windows.SetFileInformationByHandle(
		handle,
		windows.FileDispositionInfo,
		(*byte)(unsafe.Pointer(&disposition)),
		uint32(unsafe.Sizeof(disposition)),
	))
}

func restoreClaimedEntry(claimDir, claimPath, artifactPath string) bool {
	srcPtr, err := windows.UTF16PtrFromString(claimPath)
	if err != nil {
		return false
	}
	dstPtr, err := windows.UTF16PtrFromString(artifactPath)
	if err != nil {
		return false
	}
	if err := windows.MoveFileEx(srcPtr, dstPtr, 0); err != nil {
		return false
	}
	_ = removeEmptyDirOnly(filepath.Dir(claimDir), filepath.Base(claimDir))
	return true
}

func mapCleanupPathError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, windows.ERROR_FILE_NOT_FOUND), errors.Is(err, windows.ERROR_PATH_NOT_FOUND):
		return os.ErrNotExist
	case errors.Is(err, windows.ERROR_DIR_NOT_EMPTY):
		return syscall.ENOTEMPTY
	default:
		return err
	}
}
