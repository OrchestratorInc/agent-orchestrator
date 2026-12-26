//go:build !windows

package processalive

import (
	"errors"
	"strconv"
	"strings"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// psStartLayout is the fixed C-locale format of `ps -o lstart=`.
const psStartLayout = "Mon Jan _2 15:04:05 2006"

// psStartTime asks ps when the live process pid started, to one second.
func psStartTime(pid int) (time.Time, error) {
	if pid <= 0 {
		return time.Time{}, errors.New("invalid pid")
	}
	cmd := aoprocess.Command("ps", "-o", "lstart=", "-p", strconv.Itoa(pid))
	cmd.Env = append(cmd.Environ(), "LC_ALL=C")
	out, err := cmd.Output()
	if err != nil {
		return time.Time{}, err
	}
	return parsePSStart(string(out))
}

func parsePSStart(out string) (time.Time, error) {
	fields := strings.Fields(out)
	if len(fields) != 5 {
		return time.Time{}, errors.New("unexpected ps start time")
	}
	return time.ParseInLocation(psStartLayout, strings.Join(fields, " "), time.Local)
}
