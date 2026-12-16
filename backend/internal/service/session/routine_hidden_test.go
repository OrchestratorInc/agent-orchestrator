package session

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func TestRoutineWorkersAreNeverListed(t *testing.T) {
	routine := domain.SessionRecord{ID: "r-1", Kind: domain.KindWorker, RequestedOutput: domain.RequestedOutputRoutine}
	worker := domain.SessionRecord{ID: "w-1", Kind: domain.KindWorker}
	for _, filter := range []ListFilter{{}, {Kind: domain.KindWorker}} {
		if matchesSessionFilter(routine, filter) || !matchesSessionFilter(worker, filter) {
			t.Fatalf("filter %+v: routine listed %v, worker listed %v", filter, matchesSessionFilter(routine, filter), matchesSessionFilter(worker, filter))
		}
	}
	if domain.RequestedOutputRoutine.Valid() {
		t.Fatal("the API accepts a routine output, so a client could start a hidden session")
	}
}
