package githubci

import (
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// Check is one provider check; Workflow includes its event and is empty without complete run metadata.
type Check struct {
	Name, Workflow string
	Run, Attempt   float64
	State          contract.PRCheckStatus
	Stale          bool
}

// Board reports CI while keeping an observed failure visible immediately.
func Board(checks []Check, fallback contract.CIState, incomplete bool) contract.CIState {
	return summary(checks, fallback, incomplete, false)
}

// Finished waits for every readable check and a complete list.
func Finished(checks []Check, fallback contract.CIState, incomplete bool) contract.CIState {
	return summary(checks, fallback, incomplete, true)
}

func summary(checks []Check, fallback contract.CIState, incomplete, waitForAll bool) contract.CIState {
	if waitForAll && incomplete {
		return contract.CIUnknown
	}
	current := Current(checks)
	if len(current) == 0 {
		return fallback
	}
	var pending, failed, passing, unknown bool
	for _, i := range current {
		check := checks[i]
		switch check.State {
		case contract.PRCheckFailed, contract.PRCheckCancelled:
			if !waitForAll && (!incomplete || check.Workflow == "") {
				return contract.CIFailing
			}
			failed = true
		case contract.PRCheckQueued, contract.PRCheckInProgress:
			pending = true
		case contract.PRCheckPassed:
			passing = true
		case contract.PRCheckSkipped:
			passing = passing || !check.Stale
		case contract.PRCheckUnknown:
			unknown = true
		}
	}
	if incomplete {
		return contract.CIUnknown
	}
	switch {
	case pending:
		return contract.CIPending
	case failed:
		return contract.CIFailing
	case unknown:
		return contract.CIUnknown
	case passing:
		return contract.CIPassing
	default:
		return contract.CIUnknown
	}
}

// Current returns indices of checks not superseded by a newer run or attempt.
// A cancelled check is also superseded while a newer run of its workflow is unfinished.
func Current(checks []Check) []int {
	newest := map[[2]string]int{}
	for i, check := range checks {
		if check.Workflow == "" {
			continue
		}
		key := [2]string{check.Workflow, check.Name}
		j, found := newest[key]
		before := checks[j]
		if !found || check.Run > before.Run || check.Run == before.Run && check.Attempt > before.Attempt {
			newest[key] = i
		}
	}
	unfinished := map[string]float64{}
	for _, i := range newest {
		check := checks[i]
		if check.State == contract.PRCheckQueued || check.State == contract.PRCheckInProgress {
			unfinished[check.Workflow] = max(unfinished[check.Workflow], check.Run)
		}
	}
	out := make([]int, 0, len(checks))
	for i, check := range checks {
		if check.State == contract.PRCheckCancelled && check.Run < unfinished[check.Workflow] {
			continue
		}
		before := checks[newest[[2]string{check.Workflow, check.Name}]]
		if check.Workflow == "" || check.Run == before.Run && check.Attempt == before.Attempt {
			out = append(out, i)
		}
	}
	return out
}

// Status normalizes a check run or commit status.
func Status(kind, status, conclusion string) contract.PRCheckStatus {
	if kind == "StatusContext" {
		switch strings.ToUpper(strings.TrimSpace(conclusion)) {
		case "SUCCESS":
			return contract.PRCheckPassed
		case "FAILURE", "ERROR":
			return contract.PRCheckFailed
		case "PENDING", "EXPECTED":
			return contract.PRCheckInProgress
		default:
			return contract.PRCheckUnknown
		}
	}
	conclusion = strings.ToUpper(strings.TrimSpace(conclusion))
	status = strings.ToUpper(strings.TrimSpace(status))
	switch conclusion {
	case "SUCCESS", "NEUTRAL":
		return contract.PRCheckPassed
	case "FAILURE":
		return contract.PRCheckFailed
	case "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE":
		return contract.PRCheckFailed
	case "CANCELLED":
		return contract.PRCheckCancelled
	case "SKIPPED", "STALE":
		return contract.PRCheckSkipped
	}
	switch status {
	case "QUEUED", "PENDING", "REQUESTED", "WAITING":
		return contract.PRCheckQueued
	case "IN_PROGRESS":
		return contract.PRCheckInProgress
	case "COMPLETED":
		return contract.PRCheckUnknown
	}
	return contract.PRCheckUnknown
}

// RollupState normalizes a GitHub status rollup state.
func RollupState(s string) contract.CIState {
	switch strings.ToUpper(strings.TrimSpace(s)) {
	case "SUCCESS":
		return contract.CIPassing
	case "FAILURE", "ERROR":
		return contract.CIFailing
	case "PENDING", "EXPECTED":
		return contract.CIPending
	default:
		return contract.CIUnknown
	}
}
