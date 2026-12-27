package autohandacp

import (
	"context"
	"fmt"
	"os/exec"
	"regexp"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// minimumAutohandVersion is the oldest Autohand Code CLI tested with AO Chat:
// its `--acp` server accepts the durable account sign-in and advertises the
// default, plan, yolo and automode session modes. `--acp` itself shipped in
// 0.8.0; releases before 0.9.8 have not been verified.
const minimumAutohandVersion = "0.9.8"

var versionPattern = regexp.MustCompile(`\b(\d+)\.(\d+)\.(\d+)\b`)

func versionProbe(ctx context.Context, bin string) error {
	output, err := aoprocess.CommandContext(ctx, bin, "--version").Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && len(exitErr.Stderr) > 0 {
			return errors.Errorf("read Autohand version: %w (%s)", err, strings.TrimSpace(string(exitErr.Stderr)))
		}
		return errors.Errorf("read Autohand version: %w", err)
	}
	return validateVersionOutput(string(output))
}

// validateVersionOutput reads the first x.y.z in `autohand --version` output,
// such as "0.9.14 (9516cb5f)", and rejects one older than the tested minimum.
func validateVersionOutput(output string) error {
	installed, ok := parseVersion(output)
	if !ok {
		return errors.Errorf("unrecognized Autohand version %q (Orchestrator requires %s or newer)",
			strings.TrimSpace(output), minimumAutohandVersion)
	}
	minimum, _ := parseVersion(minimumAutohandVersion)
	if installed.less(minimum) {
		return errors.Errorf("installed Autohand %s is older than Orchestrator's tested minimum %s; update Autohand to use Chat",
			installed, minimumAutohandVersion)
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
