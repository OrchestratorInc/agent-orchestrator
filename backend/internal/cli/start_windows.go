//go:build windows

package cli

import "golang.org/x/sys/windows/registry"

func windowsRegistryInstallDirs() []string {
	var dirs []string
	for _, root := range []registry.Key{registry.CURRENT_USER, registry.LOCAL_MACHINE} {
		k, err := registry.OpenKey(root, windowsInstallRegistryKey, registry.QUERY_VALUE)
		if err != nil {
			continue
		}
		if dir, _, err := k.GetStringValue("InstallLocation"); err == nil && dir != "" {
			dirs = append(dirs, dir)
		}
		_ = k.Close()
	}
	return dirs
}
