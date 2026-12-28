package fspath

import (
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

// RenameNoReplace renames source to target in one step, and fails when target exists.
func RenameNoReplace(source, target string) error {
	from, err := windows.UTF16PtrFromString(source)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	// No MOVEFILE_REPLACE_EXISTING: an unrelated target must never be replaced.
	return windows.MoveFileEx(from, to, 0)
}

// RenameNoReplaceAt moves a single basename between open directories without overwriting it.
func RenameNoReplaceAt(from, to *os.File, name string) error {
	file, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return err
	}
	attrs := windows.OBJECT_ATTRIBUTES{RootDirectory: windows.Handle(from.Fd()), ObjectName: file}
	attrs.Length = uint32(unsafe.Sizeof(attrs))
	var status windows.IO_STATUS_BLOCK
	var handle windows.Handle
	err = windows.NtCreateFile(&handle, windows.DELETE, &attrs, &status, nil, 0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		windows.FILE_OPEN, windows.FILE_OPEN_REPARSE_POINT, 0, 0)
	if err != nil {
		return err
	}
	defer func() { _ = windows.CloseHandle(handle) }()
	var rename struct {
		ReplaceIfExists uint32
		RootDirectory   windows.Handle
		FileNameLength  uint32
		FileName        [windows.MAX_PATH]uint16
	}
	if len(file.Slice()) > len(rename.FileName) {
		return windows.ERROR_FILENAME_EXCED_RANGE
	}
	rename.RootDirectory = windows.Handle(to.Fd())
	rename.FileNameLength = uint32(file.Length)
	copy(rename.FileName[:], file.Slice())
	size := uint32(unsafe.Offsetof(rename.FileName)) + rename.FileNameLength
	return windows.NtSetInformationFile(handle, &status, (*byte)(unsafe.Pointer(&rename)), size, windows.FileRenameInformation)
}
