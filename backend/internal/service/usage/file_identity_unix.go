//go:build !windows

package usage

import (
	"fmt"
	"os"
	"syscall"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

func sourceFileID(file *os.File) (string, error) {
	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", errors.Errorf("unsupported file identity metadata")
	}
	return fmt.Sprintf("unix:%x:%x", stat.Dev, stat.Ino), nil
}
