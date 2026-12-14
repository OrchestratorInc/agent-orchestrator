//go:build windows

package session

import (
	"io/fs"
	"strconv"
	"syscall"
)

// fileIdentity names the file at path by its volume and file index, which a
// ref moved by renaming a lock file over it does not keep. It opens the file
// for no access, as os.SameFile does, so it does not block git's rename.
func fileIdentity(path string, _ fs.FileInfo) (string, bool) {
	name, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		return "", false
	}
	h, err := syscall.CreateFile(name, 0, syscall.FILE_SHARE_READ|syscall.FILE_SHARE_WRITE|syscall.FILE_SHARE_DELETE, nil, syscall.OPEN_EXISTING, syscall.FILE_FLAG_BACKUP_SEMANTICS, 0)
	if err != nil {
		return "", false
	}
	defer func() { _ = syscall.CloseHandle(h) }()
	var d syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(h, &d); err != nil {
		return "", false
	}
	return strconv.FormatUint(uint64(d.VolumeSerialNumber), 36) + "." + strconv.FormatUint(uint64(d.FileIndexHigh)<<32|uint64(d.FileIndexLow), 36), true
}
