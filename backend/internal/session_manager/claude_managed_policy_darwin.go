//go:build darwin

package sessionmanager

import (
	"context"
	"io"
	"os"
	"os/user"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

const (
	claudeManagedPrefsDir      = "/Library/Managed Preferences"
	claudeManagedPlistFileName = "com.anthropic.claudecode.plist"
	claudePlutilPath           = "/usr/bin/plutil"
	claudePlutilTimeout        = 5 * time.Second
)

var (
	claudeManagedPlistPaths = defaultClaudeManagedPlistPaths
	managedPrefUserOnce     sync.Once
	managedPrefUsername     string
)

func currentManagedPrefUsername() string {
	managedPrefUserOnce.Do(func() {
		if u, err := user.Current(); err == nil && isSafeManagedPrefUsername(u.Username) {
			managedPrefUsername = u.Username
		}
	})
	return managedPrefUsername
}

func defaultClaudeManagedPlistPaths() []string {
	if _, err := os.Stat(claudeManagedPrefsDir); errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
		return nil
	}
	paths := make([]string, 0, 2)
	if username := currentManagedPrefUsername(); username != "" {
		paths = append(paths, filepath.Join(claudeManagedPrefsDir, username, claudeManagedPlistFileName))
	}
	paths = append(paths, filepath.Join(claudeManagedPrefsDir, claudeManagedPlistFileName))
	return paths
}

func isSafeManagedPrefUsername(name string) bool {
	if name == "" || name == "." || name == ".." {
		return false
	}
	for i := range len(name) {
		b := name[i]
		if b == '/' || b < 0x20 || b == 0x7f {
			return false
		}
	}
	return true
}

func readOSClaudeManagedPolicy(ctx context.Context) (admin, userPolicy claudeManagedPolicyDoc) {
	for _, path := range claudeManagedPlistPaths() {
		if ctx.Err() != nil {
			return claudeManagedPolicyDoc{}, claudeManagedPolicyDoc{}
		}
		doc, present := readClaudeManagedPlist(ctx, path)
		if !present {
			continue
		}
		if doc.unreadable || doc.hasPolicyContent {
			return doc, claudeManagedPolicyDoc{}
		}
	}
	return claudeManagedPolicyDoc{}, claudeManagedPolicyDoc{}
}

func readClaudeManagedPlist(ctx context.Context, path string) (claudeManagedPolicyDoc, bool) {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
			return claudeManagedPolicyDoc{}, false
		}
		return claudeManagedPolicyDoc{unreadable: true}, true
	}
	if !info.Mode().IsRegular() {
		return claudeManagedPolicyDoc{unreadable: true}, true
	}
	runCtx, cancel := context.WithTimeout(ctx, claudePlutilTimeout)
	defer cancel()
	cmd := aoprocess.CommandContext(runCtx, claudePlutilPath, "-convert", "json", "-o", "-", "--", path)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return claudeManagedPolicyDoc{unreadable: true}, true
	}
	if err := cmd.Start(); err != nil {
		if ctx.Err() != nil {
			return claudeManagedPolicyDoc{}, false
		}
		return claudeManagedPolicyDoc{unreadable: true}, true
	}
	raw, readErr := io.ReadAll(io.LimitReader(stdout, claudeManagedPolicyMaxBytes+1))
	oversize := len(raw) > claudeManagedPolicyMaxBytes
	if oversize {
		cancel()
	}
	waitErr := cmd.Wait()
	if ctx.Err() != nil {
		return claudeManagedPolicyDoc{}, false
	}
	if readErr != nil || oversize || waitErr != nil {
		if _, statErr := os.Stat(path); errors.Is(statErr, os.ErrNotExist) || errors.Is(statErr, syscall.ENOTDIR) {
			return claudeManagedPolicyDoc{}, false
		}
		return claudeManagedPolicyDoc{unreadable: true}, true
	}
	return parseClaudeManagedPolicyJSON(raw, true), true
}
