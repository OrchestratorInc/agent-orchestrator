package systeminstall

import (
	"os"
	"path/filepath"
	"strings"
)

// Omarchy's own dispatcher skips every PATH match under this directory.
const omarchyAccountScripts = "/omarchy/agent-accounts/bin/"

func isAccountScript(path string) bool {
	return strings.Contains(filepath.ToSlash(path), omarchyAccountScripts)
}

// installedCLI returns the executable an Omarchy account script at path launches, or path itself when it is not one.
func installedCLI(path string) (string, bool) {
	if !isAccountScript(path) {
		return path, true
	}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		candidate := filepath.Join(dir, filepath.Base(path))
		if !filepath.IsAbs(candidate) || isAccountScript(candidate) {
			continue
		}
		if info, err := os.Stat(candidate); err == nil && info.Mode().IsRegular() && info.Mode()&0o111 != 0 {
			return candidate, true
		}
	}
	return "", false
}

// launchesAccountScript reports whether an AO-managed copy would replace the Omarchy script sessions launch.
func (s *Service) launchesAccountScript(target Target) bool {
	command, ok := vendorUpdateCommands[target]
	if !ok {
		return false
	}
	if _, managed := s.readManagedRecord(target); managed {
		return false
	}
	path, err := s.executables.LookPath(command[0])
	return err == nil && isAccountScript(path)
}
