package githubcitest

import "github.com/aoagents/agent-orchestrator/backend/pkg/contract"

// Case is a CI rollup both provider adapters must summarize alike.
type Case struct {
	Name            string
	Rollup          map[string]any
	Board, Finished contract.CIState
}

// Cases covers current runs and unfinished checks.
func Cases() []Case {
	failed := run("lint", "FAILURE", 1, 1)
	failedAgain := run("lint", "FAILURE", 2, 1)
	passed := run("lint", "SUCCESS", 2, 1)
	running := run("build", "", 1, 1)
	running["status"], running["isRequired"] = "IN_PROGRESS", false
	cancelledGate := run("ci-ok", "CANCELLED", 1, 1)
	replacement := run("build", "", 2, 1)
	replacement["status"] = "IN_PROGRESS"
	unkeyedFailure := run("lint", "FAILURE", 1, 1)
	delete(unkeyedFailure, "checkSuite")
	unkeyedRunning := run("build", "", 1, 1)
	unkeyedRunning["status"] = "IN_PROGRESS"
	delete(unkeyedRunning, "checkSuite")
	return []Case{
		{"optional check running", rollup("FAILURE", failed, running), contract.CIFailing, contract.CIPending},
		{"new run passed", rollup("FAILURE", failed, passed), contract.CIPassing, contract.CIPassing},
		{"new attempt passed", rollup("FAILURE", failed, run("lint", "SUCCESS", 1, 2)), contract.CIPassing, contract.CIPassing},
		{"cancelled check, new run unfinished", rollup("FAILURE", cancelledGate, replacement), contract.CIPending, contract.CIPending},
		{"cancelled check, new run failed", rollup("FAILURE", cancelledGate, replacement, failedAgain), contract.CIFailing, contract.CIPending},
		{"cancelled check, unfinished run replaced by one without it", rollup("FAILURE", cancelledGate, replacement, run("build", "SUCCESS", 3, 1)), contract.CIFailing, contract.CIFailing},
		{"cancelled check, new run finished without it", rollup("FAILURE", cancelledGate, passed), contract.CIFailing, contract.CIFailing},
		{"source refused, readable failure", rollup("", unkeyedFailure), contract.CIFailing, contract.CIFailing},
		{"source refused, readable running", rollup("", unkeyedFailure, unkeyedRunning), contract.CIFailing, contract.CIPending},
	}
}

func rollup(state string, checks ...map[string]any) map[string]any {
	nodes := make([]any, len(checks))
	for i, check := range checks {
		nodes[i] = check
	}
	return map[string]any{"state": state, "contexts": map[string]any{
		"nodes": nodes, "pageInfo": map[string]any{"hasNextPage": false},
	}}
}

func run(name, conclusion string, number, attempt int) map[string]any {
	return map[string]any{
		"__typename": "CheckRun", "name": name, "status": "COMPLETED", "conclusion": conclusion,
		"checkSuite": map[string]any{"workflowRun": map[string]any{
			"event": "pull_request", "runNumber": number, "runAttempt": attempt,
			"workflow": map[string]any{"databaseId": 1},
		}},
	}
}
