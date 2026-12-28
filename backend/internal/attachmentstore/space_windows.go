package attachmentstore

import "golang.org/x/sys/windows"

func freeSpace(path string) (int64, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	var available uint64
	if err := windows.GetDiskFreeSpaceEx(name, &available, nil, nil); err != nil {
		return 0, err
	}
	return int64(available), nil //nolint:gosec // A volume holds fewer than 2^63 bytes.
}
