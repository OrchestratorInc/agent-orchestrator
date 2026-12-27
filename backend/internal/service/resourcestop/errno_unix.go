//go:build !windows

package resourcestop

import "syscall"

const errDiskQuota = syscall.EDQUOT
