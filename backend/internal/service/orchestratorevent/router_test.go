package orchestratorevent

import (
	"context"
	"errors"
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
			Sink:     func(_ context.Context, e domain.OrchestratorEvent) error { events = append(events, e); return nil },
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

func TestFailedV2ReportFallsBackToV1Path(t *testing.T) {
	var v1 int
	New(Deps{
		Mode:     func(context.Context) domain.OrchestratorMode { return domain.OrchestratorModeV2 },
		Sink:     func(context.Context, domain.OrchestratorEvent) error { return errors.New("store down") },
		V1Report: func(context.Context, domain.ReportRecord) { v1++ },
	}).ReportCreated(context.Background(), domain.ReportRecord{ID: "rpt_1", SessionID: "w", ProjectID: "p", State: domain.ReportNeedsInput, Note: "n"})
	if v1 != 1 {
		t.Fatalf("V1 path ran %d times, want 1 so the coordinator still wakes", v1)
	}
}

func TestAReportLeftToAnOrchestratorElsewhereIsNoEventHere(t *testing.T) {
	for _, mode := range []domain.OrchestratorMode{domain.OrchestratorModeV1, domain.OrchestratorModeV2} {
		New(Deps{
			Mode: func(context.Context) domain.OrchestratorMode { return mode },
			Sink: func(_ context.Context, e domain.OrchestratorEvent) error {
				t.Errorf("%s: event %+v", mode, e)
				return nil
			},
			V1Report: func(context.Context, domain.ReportRecord) { t.Errorf("%s: woke the V1 path", mode) },
		}).ReportCreated(context.Background(), domain.ReportRecord{ID: "rpt_1", SessionID: "w", ProjectID: "p", State: domain.ReportBlocked, Note: "n", DeliveryState: domain.ReportAbandoned})
	}
}
