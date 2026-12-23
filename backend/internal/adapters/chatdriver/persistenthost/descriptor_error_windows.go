//go:build windows

package persistenthost

import (
	"errors"

	"golang.org/x/sys/windows"
)

func isDescriptorSharingViolation(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION)
}

// isDescriptorReplaceBusy reports that a rename over host.json failed because
// another process has the old file open. Windows gives "access denied" for a
// rename over an open file, and a sharing violation in some cases.
func isDescriptorReplaceBusy(err error) bool {
	return errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_SHARING_VIOLATION)
}
