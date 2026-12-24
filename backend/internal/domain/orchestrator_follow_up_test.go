package domain

import "testing"

// A report that names one follow-up answers only that one: --done --follow-up fu_ci
// ("CI passes") must not also fire the "A is done" watch or a timer on the same worker.
func TestReportNamingAFollowUpAnswersOnlyThatOne(t *testing.T) {
	ci := OrchestratorFollowUp{ID: "fu_ci", Kind: FollowUpEventWatch, TargetSessionID: "a", MatchState: FollowUpMatchAny}
	done := OrchestratorFollowUp{ID: "fu_done", Kind: FollowUpEventWatch, TargetSessionID: "a", MatchState: string(ReportDone)}
	timer := OrchestratorFollowUp{ID: "fu_timer", Kind: FollowUpTimer, TargetSessionID: "a"}
	named := ReportRecord{SessionID: "a", State: ReportDone, FollowUpID: "fu_ci"}
	if !ci.Matches(named) {
		t.Fatal("the named watch did not fire")
	}
	if done.Matches(named) {
		t.Fatal("a report naming fu_ci also fired the done watch")
	}
	if timer.TimerMatches(named) {
		t.Fatal("a report naming fu_ci also satisfied the timer")
	}

	namedTimer := ReportRecord{SessionID: "a", State: ReportDone, FollowUpID: "fu_timer"}
	if !timer.TimerMatches(namedTimer) || done.Matches(namedTimer) {
		t.Fatal("a report naming the timer should answer only the timer")
	}

	plain := ReportRecord{SessionID: "a", State: ReportDone}
	if !done.Matches(plain) || !timer.TimerMatches(plain) || ci.Matches(plain) {
		t.Fatal("a plain done should fire the done watch and timer, not the conditional watch")
	}
}
