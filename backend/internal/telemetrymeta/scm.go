package telemetrymeta

// SCMPollSummaryEvent reports the SCM observer's poll and provider request
// durations, aggregated over a window.
const SCMPollSummaryEvent = "ao.scm_polls.summarized"

// SCMRequestStages are the SCM observer's provider request kinds. Each one
// prefixes its own keys on SCMPollSummaryEvent, so the export allowlist and the
// emitter share one fixed vocabulary.
var SCMRequestStages = []string{
	"commit_checks_guard",
	"fetch_branch_history",
	"fetch_check_run_failures",
	"fetch_commit_checks",
	"fetch_failed_check_log",
	"fetch_pull_requests",
	"fetch_review_threads",
	"fetch_review_threads_by_id",
	"list_open_prs",
	"refresh_session_pull_requests",
	"repo_pr_list_guard",
}

// SCMPollSummaryKeys lists every payload key of SCMPollSummaryEvent.
func SCMPollSummaryKeys() []string {
	keys := make([]string, 0, 7+4*len(SCMRequestStages))
	keys = append(keys, "window_ms", "tick_ms", "polls", "slow_polls", "p50_ms", "p95_ms", "max_ms")
	for _, stage := range SCMRequestStages {
		keys = append(keys, stage+"_requests", stage+"_errors", stage+"_p95_ms", stage+"_max_ms")
	}
	return keys
}
