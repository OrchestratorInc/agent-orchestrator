package orchestratorevent

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestReportsBecomeEventsOnlyInV2(t *testing.T) {
	rec := domain.ReportRecord{ID: "rpt_1", SessionID: "worker-1", ProjectID: "proj", State: domain.ReportStuck, Note: "blocked"}
	for _, tc := range []struct {
		mode   domain.OrchestratorMode
		events int
	}{{domain.OrchestratorModeV2, 1}, {domain.OrchestratorModeV1, 0}, {"", 0}} {
		var events []domain.OrchestratorEvent
		var v1 int
		New(Deps{
			Mode:     func(context.Context) domain.OrchestratorMode { return tc.mode },
			Sink:     func(_ context.Context, e domain.OrchestratorEvent) { events = append(events, e) },
			V1Report: func(context.Context, domain.ReportRecord) { v1++ },
		}).ReportCreated(context.Background(), rec)
		if len(events) != tc.events || v1 != 1-tc.events {
			t.Fatalf("mode %q: events = %+v, v1 = %d", tc.mode, events, v1)
		}
		if tc.events == 1 && (events[0].Kind != domain.OrchestratorEventStuck || events[0].ProjectID != "proj") {
			t.Fatalf("event = %+v", events[0])
		}
	}
}
