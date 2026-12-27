package museacp

import (
	"context"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// minimumMuseVersion is the first release listed by the ACP registry.
const minimumMuseVersion = "1.4.24"

var versionPattern = regexp.MustCompile(`\b(\d+)\.(\d+)\.(\d+)\b`)

func versionProbe(ctx context.Context, bin string) error {
	cmd := aoprocess.CommandContext(ctx, bin, "--version")
	cmd.Env = append(os.Environ(), "MUSE_NO_AUTO_UPDATE=1")
	output, err := cmd.CombinedOutput()
	if err != nil {
		return errors.Errorf("read Muse Code version: %w", err)
	}
	return validateVersionOutput(string(output))
}

func validateVersionOutput(output string) error {
	installed, ok := parseVersion(output)
	if !ok {
		return errors.Errorf("unrecognized Muse Code version %q (Orchestrator requires %s or newer)",
			strings.TrimSpace(output), minimumMuseVersion)
	}
	minimum, _ := parseVersion(minimumMuseVersion)
	if installed.less(minimum) {
		return errors.WithStack(&ports.ChatAgentVersionError{Harness: domain.HarnessMuse, Product: "Muse Code", Installed: installed.String(), Minimum: minimumMuseVersion})
	}
	return nil
}

type version [3]int

func parseVersion(output string) (version, bool) {
	match := versionPattern.FindStringSubmatch(output)
	if len(match) != 4 {
		return version{}, false
	}
	var parsed version
	for i := range parsed {
		value, err := strconv.Atoi(match[i+1])
		if err != nil {
			return version{}, false
		}
		parsed[i] = value
	}
	return parsed, true
}

func (v version) less(other version) bool {
	for i := range v {
		if v[i] != other[i] {
			return v[i] < other[i]
		}
	}
	return false
}

func (v version) String() string {
	return fmt.Sprintf("%d.%d.%d", v[0], v[1], v[2])
}
