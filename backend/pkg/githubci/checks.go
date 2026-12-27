package githubci

import (
	"encoding/json"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

// Board reports CI while keeping an observed failure visible immediately.
func Board(rollup map[string]any) contract.CIState {
	return summary(rollup, false)
}

// Finished keeps unfinished or incomplete check lists from reporting final CI.
func Finished(rollup map[string]any) contract.CIState {
	return summary(rollup, true)
}

func summary(roll map[string]any, waitForAll bool) contract.CIState {
	if roll == nil {
		return contract.CIUnknown
	}
	contexts, _ := roll["contexts"].(map[string]any)
	incomplete := pageInfoHasMore(contexts)
	if waitForAll && incomplete {
		return contract.CIUnknown
	}
	rawNodes := Current(nodes(contexts["nodes"]))
	if len(rawNodes) == 0 {
		// GitHub returns a top-level "state" on the rollup even when the
		// nodes list is empty (e.g. SUCCESS / FAILURE / PENDING). Honor it
		// rather than returning CIUnknown for an otherwise-decided PR.
		return RollupState(str(roll["state"]))
	}
	var pending, failed, passing, skipped, unknown bool
	for _, n := range rawNodes {
		st := Status(n)
		switch st {
		case contract.PRCheckFailed, contract.PRCheckCancelled:
			if waitForAll {
				failed = true
				continue
			}
			if !incomplete {
				return contract.CIFailing
			}
			if key, _, _ := checkRunKey(n); key == "" {
				return contract.CIFailing
			}
		case contract.PRCheckQueued, contract.PRCheckInProgress:
			pending = true
		case contract.PRCheckPassed:
			passing = true
		case contract.PRCheckSkipped:
			// STALE shares the skipped status but means the check never
			// finished (GitHub marks it after 14 days), so it proves nothing.
			skipped = skipped || strings.EqualFold(strings.TrimSpace(str(n["conclusion"])), "SKIPPED")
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
	case passing, skipped:
		return contract.CIPassing
	default:
		return contract.CIUnknown
	}
}

// Current drops check runs superseded by a newer run or attempt.
func Current(in []map[string]any) []map[string]any {
	type runVersion struct{ number, attempt float64 }
	newest := map[string]runVersion{}
	for _, n := range in {
		if key, number, attempt := checkRunKey(n); key != "" {
			current := newest[key]
			if number > current.number || (number == current.number && attempt > current.attempt) {
				newest[key] = runVersion{number, attempt}
			}
		}
	}
	out := make([]map[string]any, 0, len(in))
	for _, n := range in {
		if key, number, attempt := checkRunKey(n); key != "" {
			current := newest[key]
			if number < current.number || (number == current.number && attempt < current.attempt) {
				continue
			}
		}
		out = append(out, n)
	}
	return out
}

func checkRunKey(n map[string]any) (string, float64, float64) {
	if str(n["__typename"]) != "CheckRun" {
		return "", 0, 0
	}
	suite, _ := n["checkSuite"].(map[string]any)
	run, _ := suite["workflowRun"].(map[string]any)
	workflow, _ := run["workflow"].(map[string]any)
	workflowID, number, attempt := num(workflow["databaseId"]), num(run["runNumber"]), num(run["runAttempt"])
	event := str(run["event"])
	if workflowID <= 0 || number <= 0 || attempt <= 0 || event == "" || str(n["name"]) == "" {
		return "", 0, 0
	}
	return strconv.FormatInt(int64(workflowID), 10) + "\x00" + event + "\x00" + str(n["name"]), number, attempt
}

// Status normalizes a GitHub check run or commit status.
func Status(n map[string]any) contract.PRCheckStatus {
	typ := str(n["__typename"])
	if typ == "StatusContext" {
		switch strings.ToUpper(strings.TrimSpace(str(n["state"]))) {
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
	conclusion := strings.ToUpper(strings.TrimSpace(str(n["conclusion"])))
	status := strings.ToUpper(strings.TrimSpace(str(n["status"])))
	switch conclusion {
	case "SUCCESS", "NEUTRAL":
		return contract.PRCheckPassed
	case "FAILURE":
		if boolv(n["cancelledGateFailure"]) && checkSuiteConclusion(n) == "CANCELLED" {
			return contract.PRCheckCancelled
		}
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
		// Completed without a conclusion is unusual but reachable — treat
		// it as unknown so the caller does not over-trust an absent state.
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

func checkSuiteConclusion(n map[string]any) string {
	suite, _ := n["checkSuite"].(map[string]any)
	return strings.ToUpper(strings.TrimSpace(str(suite["conclusion"])))
}

func pageInfoHasMore(contexts map[string]any) bool {
	pi, ok := contexts["pageInfo"].(map[string]any)
	if !ok {
		return false
	}
	return boolv(pi["hasNextPage"])
}

func nodes(v any) []map[string]any {
	a, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]map[string]any, 0, len(a))
	for _, item := range a {
		if m, ok := item.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func str(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func boolv(v any) bool {
	if b, ok := v.(bool); ok {
		return b
	}
	return false
}

func num(v any) float64 {
	switch t := v.(type) {
	case float64:
		return t
	case int:
		return float64(t)
	case int64:
		return float64(t)
	case json.Number:
		f, _ := t.Float64()
		return f
	default:
		return 0
	}
}
