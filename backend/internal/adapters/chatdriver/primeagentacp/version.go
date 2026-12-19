package primeagentacp

import (
	"context"
	"regexp"
	"strconv"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

// minimumVersion is the oldest Prime Agent probed to advertise session/load
// over ACP. Older builds start a Chat that cannot be resumed after a restart.
const minimumVersion = "0.10.8"

var versionPattern = regexp.MustCompile(`\b(\d+)\.(\d+)\.(\d+)\b`)

func versionProbe(ctx context.Context, bin string) error {
	// A failed --version run is left to the launch itself to report.
	out, _ := aoprocess.CommandContext(ctx, bin, "--version").Output()
	return checkVersion(string(out))
}

// checkVersion refuses only a recognized version older than the minimum, so an
// unexpected --version format does not block a working install.
func checkVersion(output string) error {
	found, ok := parseVersion(output)
	if !ok {
		return nil
	}
	minimum, _ := parseVersion(minimumVersion)
	for i := range found {
		if found[i] != minimum[i] {
			if found[i] < minimum[i] {
				return errors.Errorf("Prime Agent Chat requires prime-agent %s or newer, which can resume a Chat after a restart (found %d.%d.%d); upgrade it",
					minimumVersion, found[0], found[1], found[2])
			}
			return nil
		}
	}
	return nil
}

func parseVersion(text string) ([3]int, bool) {
	match := versionPattern.FindStringSubmatch(text)
	if match == nil {
		return [3]int{}, false
	}
	var v [3]int
	for i := range v {
		v[i], _ = strconv.Atoi(match[i+1])
	}
	return v, true
}
