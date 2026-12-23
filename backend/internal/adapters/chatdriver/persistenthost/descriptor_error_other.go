//go:build !windows

package persistenthost

func isDescriptorSharingViolation(error) bool {
	return false
}

// isDescriptorReplaceBusy is always false: a POSIX rename replaces an open file.
func isDescriptorReplaceBusy(error) bool { return false }
