package githubcitest

import "github.com/aoagents/agent-orchestrator/backend/pkg/contract"

// Case is a CI rollup both provider adapters must summarize alike.
type Case struct {
	Name            string
	Rollup          map[string]any
	Board, Finished contract.CIState
}

// Cases covers current runs, unfinished checks and incomplete lists.
func Cases() []Case {
	failed := run("lint", "FAILURE", 1, 1)
	passed := run("lint", "SUCCESS", 2, 1)
	running := run("build", "", 1, 1)
	running["status"], running["isRequired"] = "IN_PROGRESS", false
	legacy := map[string]any{"__typename": "StatusContext", "context": "external", "state": "FAILURE"}
	return []Case{
		{"optional check running", rollup(false, failed, running), contract.CIFailing, contract.CIPending},
		{"new run passed", rollup(false, failed, passed), contract.CIPassing, contract.CIPassing},
		{"new attempt passed", rollup(false, failed, run("lint", "SUCCESS", 1, 2)), contract.CIPassing, contract.CIPassing},
		{"partial workflow checks", rollup(true, failed), contract.CIUnknown, contract.CIUnknown},
		{"partial external failure", rollup(true, legacy), contract.CIFailing, contract.CIUnknown},
	}
}

func rollup(more bool, checks ...map[string]any) map[string]any {
	nodes := make([]any, len(checks))
	for i, check := range checks {
		nodes[i] = check
	}
	return map[string]any{"state": "FAILURE", "contexts": map[string]any{
		"nodes": nodes, "pageInfo": map[string]any{"hasNextPage": more},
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
