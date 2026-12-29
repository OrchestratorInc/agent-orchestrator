//go:build windows

package sessionartifacts

import (
	"io/fs"
	"math"

	"golang.org/x/sys/windows"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// quickIdentity is the volume and NTFS file index of the file at path. The
// index's top 16 bits count how often its record was reused, so it names one
// file for good; other filesystems give no such count, and their files are not
// identified. The creation time is left out: a file renamed to
// a name that was just deleted takes the deleted file's. The handle asks for no
// access and shares everything, so it never blocks the agent's own writes.
func quickIdentity(path string, _ fs.FileInfo) domain.FileIdentity {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return domain.FileIdentity{}
	}
	handle, err := windows.CreateFile(name, 0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return domain.FileIdentity{}
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	return handleIdentity(uintptr(handle), nil)
}

func handleIdentity(fd uintptr, _ fs.FileInfo) domain.FileIdentity {
	handle := windows.Handle(fd)
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return domain.FileIdentity{}
	}
	index := uint64(info.FileIndexHigh)<<32 | uint64(info.FileIndexLow)
	if index>>48 == 0 || index == math.MaxUint64 || !onNTFS(handle) {
		return domain.FileIdentity{}
	}
	return domain.FileIdentity{Dev: uint64(info.VolumeSerialNumber), Ino: index, Generation: index >> 48}
}

func onNTFS(handle windows.Handle) bool {
	var name [windows.MAX_PATH + 1]uint16
	err := windows.GetVolumeInformationByHandle(handle, nil, 0, nil, nil, nil, &name[0], uint32(len(name)))
	return err == nil && windows.UTF16ToString(name[:]) == "NTFS"
}

func fullIdentity(path string, info fs.FileInfo) domain.FileIdentity {
	return quickIdentity(path, info)
}
