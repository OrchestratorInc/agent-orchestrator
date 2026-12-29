package sessionmanager

import (
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

func forkHandleAt(parent *os.File, name string, access, options uint32) (windows.Handle, error) {
	path, err := windows.NewNTUnicodeString(name)
	if err != nil {
		return 0, err
	}
	attrs := windows.OBJECT_ATTRIBUTES{RootDirectory: windows.Handle(parent.Fd()), ObjectName: path}
	attrs.Length = uint32(unsafe.Sizeof(attrs))
	var status windows.IO_STATUS_BLOCK
	var handle windows.Handle
	err = windows.NtCreateFile(&handle, access, &attrs, &status, nil, 0,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		windows.FILE_OPEN, windows.FILE_OPEN_REPARSE_POINT|options, 0, 0)
	return handle, err
}

func removeForkClaimDir(parent *os.File, name string) {
	handle, err := forkHandleAt(parent, name, windows.DELETE, windows.FILE_DIRECTORY_FILE|windows.FILE_DELETE_ON_CLOSE)
	if err == nil {
		_ = windows.CloseHandle(handle)
	}
}

func openForkFileAt(parent *os.File, name string) *os.File {
	handle, err := forkHandleAt(parent, name, windows.FILE_GENERIC_READ, windows.FILE_NON_DIRECTORY_FILE|windows.FILE_SYNCHRONOUS_IO_NONALERT)
	if err != nil {
		return nil
	}
	var info windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &info) != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		_ = windows.CloseHandle(handle)
		return nil
	}
	return os.NewFile(uintptr(handle), name)
}
