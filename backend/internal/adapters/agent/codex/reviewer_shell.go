package codex

import "github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"

// ReviewerShellArgs preserves the AO reviewer identity and daemon location
// when Codex's shell environment policy does not inherit the process env.
// Pass the launch-scoped overlay, not the inherited process environment.
func ReviewerShellArgs(env map[string]string) []string {
	var args []string
	add := func(key, value string) {
		args = append(args, "-c", "shell_environment_policy.set."+key+"="+codexTOMLBasicString(value))
	}
	for _, key := range []string{"AO_PORT", "AO_DATA_DIR", "AO_RUN_FILE"} {
		if value := env[key]; value != "" {
			add(key, value)
		}
	}
	// Set even an empty worker so an inherited stale worker cannot be used.
	add("AO_REVIEW_WORKER_SESSION_ID", env["AO_REVIEW_WORKER_SESSION_ID"])
	add("AO_REVIEW_HARNESS", string(domain.ReviewerCodex))
	return args
}
