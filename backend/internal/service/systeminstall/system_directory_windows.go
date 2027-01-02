//go:build windows

package systeminstall

import "golang.org/x/sys/windows"

var windowsSystemDirectory = func() string {
	dir, err := windows.GetSystemDirectory()
	if err != nil {
		return ""
	}
	return dir
}
