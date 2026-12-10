package memcode

import (
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/terminalui"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

func memcodeRestoreCrash(output string) error {
	lines := strings.Split(terminalui.PlainTerminalText(output), "\n")
	start := 0
	for i, line := range lines {
		if strings.TrimSpace(line) == "○ idle" {
			start = i + 1
		}
	}
	for _, line := range lines[start:] {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "panic:") || strings.HasPrefix(line, "fatal error:") ||
			strings.HasPrefix(line, "github.com/memcode-ai/vaxis/") ||
			strings.HasPrefix(line, "github.com/memcode-ai/memcode/internal/vxui.") {
			return errors.New("memcode native terminal crashed during restore")
		}
	}
	return nil
}
