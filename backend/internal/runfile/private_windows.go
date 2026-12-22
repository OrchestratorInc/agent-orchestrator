package runfile

import (
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

func owned(path string, info os.FileInfo) bool {
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer func() { _ = file.Close() }()
	handle := windows.Handle(file.Fd())
	var attrs windows.ByHandleFileInformation
	if windows.GetFileInformationByHandle(handle, &attrs) != nil || attrs.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || !info.IsDir() && attrs.NumberOfLinks != 1 {
		return false
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return false
	}
	security, err := windows.GetSecurityInfo(handle, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION|windows.DACL_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	owner, _, err := security.Owner()
	if err != nil || owner == nil || !owner.Equals(user.User.Sid) {
		return false
	}
	acl, _, err := security.DACL()
	if err != nil || acl == nil {
		return false
	}
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var rule *windows.ACCESS_ALLOWED_ACE
		if windows.GetAce(acl, i, &rule) != nil || rule == nil {
			return false
		}
		if rule.Header.AceType == windows.ACCESS_DENIED_ACE_TYPE {
			continue
		}
		if rule.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return false
		}
		sid := (*windows.SID)(unsafe.Pointer(&rule.SidStart))
		if !sid.IsValid() || !sid.Equals(user.User.Sid) && !sid.IsWellKnown(windows.WinLocalSystemSid) && !sid.IsWellKnown(windows.WinBuiltinAdministratorsSid) && !sid.IsWellKnown(windows.WinCreatorOwnerSid) {
			return false
		}
	}
	return true
}
