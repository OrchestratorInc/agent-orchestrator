//go:build !windows

package persistenthost

import (
	"strconv"
	"strings"
	"time"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// processIdentitySkew absorbs ps' whole-second etime rounding and the command
// latency before a recycled pid can be rejected.
const processIdentitySkew = 3 * time.Second

// processStartedAt derives pid's creation time from ps' elapsed time. Rounded
// to the second, it is only used to reject a recycled pid whose creation is
// later than the descriptor, so the rounding is harmless.
func processStartedAt(pid int) (time.Time, bool) {
	if pid <= 0 {
		return time.Time{}, false
	}
	out, err := aoprocess.Command("ps", "-o", "etime=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return time.Time{}, false
	}
	elapsed, ok := parsePSETime(strings.TrimSpace(string(out)))
	if !ok {
		return time.Time{}, false
	}
	return time.Now().Add(-elapsed).UTC(), true
}

func parsePSETime(value string) (time.Duration, bool) {
	if value == "" {
		return 0, false
	}
	days := 0
	if i := strings.IndexByte(value, '-'); i >= 0 {
		n, err := strconv.Atoi(value[:i])
		if err != nil {
			return 0, false
		}
		days = n
		value = value[i+1:]
	}
	parts := strings.Split(value, ":")
	if len(parts) < 2 || len(parts) > 3 {
		return 0, false
	}
	var total time.Duration
	for _, part := range parts {
		n, err := strconv.Atoi(part)
		if err != nil {
			return 0, false
		}
		total = total*60 + time.Duration(n)*time.Second
	}
	return time.Duration(days)*24*time.Hour + total, true
}
