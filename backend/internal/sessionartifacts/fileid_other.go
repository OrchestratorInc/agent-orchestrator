//go:build !linux && !darwin && !windows

package sessionartifacts

import (
	"io/fs"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// quickIdentity reports nothing on this platform, so a rename here is seen
// as a delete and a new file.
func quickIdentity(string, fs.FileInfo) domain.FileIdentity { return domain.FileIdentity{} }

func fullIdentity(path string, info fs.FileInfo) domain.FileIdentity {
	return quickIdentity(path, info)
}

func handleIdentity(_ uintptr, info fs.FileInfo) domain.FileIdentity {
	return quickIdentity("", info)
}
