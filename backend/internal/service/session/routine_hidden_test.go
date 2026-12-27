package session

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestRoutineWorkersStayHiddenExceptForQuit(t *testing.T) {
	routine := domain.SessionRecord{ID: "r-1", Kind: domain.KindWorker, RequestedOutput: domain.RequestedOutputRoutine}
	worker := domain.SessionRecord{ID: "w-1", Kind: domain.KindWorker}
	for _, filter := range []ListFilter{{}, {Kind: domain.KindWorker}} {
		if matchesSessionFilter(routine, filter) || !matchesSessionFilter(worker, filter) {
			t.Fatalf("filter %+v: routine listed %v, worker listed %v", filter, matchesSessionFilter(routine, filter), matchesSessionFilter(worker, filter))
		}
	}
	active := true
	if !matchesSessionFilter(routine, ListFilter{Active: &active, IncludeRoutines: true}) {
		t.Fatal("quit omitted a live routine worker")
	}
	if domain.RequestedOutputRoutine.Valid() {
		t.Fatal("the API accepts a routine output, so a client could start a hidden session")
	}
}
