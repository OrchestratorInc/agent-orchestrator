package orchestratorv2

// ReportRefusal is why a V2 worker's report is not taken.
type ReportRefusal struct {
	Code    string
	Message string
}

// WorkerReportState applies V2's report states to a worker reporting to its orchestrator: done, blocked and waiting
// are kept, needs_input and stuck become blocked, and free-form text and checkpoints are refused.
func WorkerReportState(state string) (string, *ReportRefusal) {
	switch state {
	case "":
		return "", &ReportRefusal{"REPORT_STATE_REQUIRED", "Report with --done, --blocked or --waiting and --note; free-form reports are not taken"}
	case "checkpoint":
		return "", &ReportRefusal{"REPORT_CHECKPOINT_REMOVED", "Checkpoints are not taken: keep working, and report --done when finished, --blocked when you have a question or cannot proceed, or --waiting while you wait on CI or a long job"}
	case "needs_input", "stuck":
		return "blocked", nil
	}
	return state, nil
}
