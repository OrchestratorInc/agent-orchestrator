package report

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestGroupStuckDeliveriesSeparatesTerminalAndGroupsByCause(t *testing.T) {
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	rows := []domain.ReportRecord{
		{
			ID: "rpt_2", SessionID: "w-2", ProjectID: "ao", DeliveryState: domain.ReportPending,
			DeliveryAttempts: 12, CreatedAt: now.Add(-90 * time.Minute), LastError: "project ao has no active orchestrator",
		},
		{
			ID: "rpt_1", SessionID: "w-1", ProjectID: "ao", DeliveryState: domain.ReportPending,
			DeliveryAttempts: 15, CreatedAt: now.Add(-2 * time.Hour), LastError: "project ao has no active orchestrator",
		},
		{
			ID: "rpt_fail", SessionID: "w-3", ProjectID: "ao", DeliveryState: domain.ReportFailed,
			DeliveryAttempts: 3, CreatedAt: now.Add(-3 * time.Hour), LastError: "prompt submission was not observed",
		},
	}

	groups := GroupStuckDeliveries(rows, map[domain.ProjectID]string{}, now)
	if len(groups) != 2 {
		t.Fatalf("len(groups) = %d, want 2: %+v", len(groups), groups)
	}
	live := groups[0]
	if live.Terminal || live.CauseClass != "no_active_orchestrator" || live.Deliveries != 2 || live.Attempts != 15 || live.ReportID != "rpt_1" || live.Recipient != "no active orchestrator" || len(live.SessionIDs) != 2 {
		t.Fatalf("live group = %+v", live)
	}
	failed := groups[1]
	if !failed.Terminal || failed.CauseClass != "unacknowledged_delivery" || failed.Deliveries != 1 || failed.ReportID != "rpt_fail" {
		t.Fatalf("failed group = %+v", failed)
	}
}

type fakeDiagnosticsStore struct {
	Store
	candidates []domain.ReportRecord
	summary    domain.ReportDeliverySummary
	events     []domain.ReportDeliveryEvent
	sessions   []domain.SessionRecord
	lastFilter domain.ReportDeliveryEventFilter
}

func (f *fakeDiagnosticsStore) ListStuckReportCandidates(context.Context, int64, time.Time, time.Time) ([]domain.ReportRecord, error) {
	return f.candidates, nil
}

func (f *fakeDiagnosticsStore) GetReportDeliverySummary(context.Context, time.Time, int) (domain.ReportDeliverySummary, error) {
	return f.summary, nil
}

func (f *fakeDiagnosticsStore) ListReportDeliveryEvents(_ context.Context, filter domain.ReportDeliveryEventFilter) ([]domain.ReportDeliveryEvent, error) {
	f.lastFilter = filter
	return f.events, nil
}

func (f *fakeDiagnosticsStore) ListSessions(context.Context, domain.ProjectID) ([]domain.SessionRecord, error) {
	return f.sessions, nil
}

func TestServiceListStuckDeliveriesAndEvents(t *testing.T) {
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	st := &fakeDiagnosticsStore{
		candidates: []domain.ReportRecord{{
			ID: "rpt_9", SessionID: "ao-4", ProjectID: "ao", DeliveryState: domain.ReportPending,
			DeliveryAttempts: 11, CreatedAt: now.Add(-2 * time.Hour), LastError: "orchestrator is busy",
		}},
		summary: domain.ReportDeliverySummary{WindowDays: 7, Total: 5, Acknowledged: 4, Pending: 1},
		sessions: []domain.SessionRecord{
			{ID: "ao-1", ProjectID: "ao", Kind: domain.KindOrchestrator},
		},
		events: []domain.ReportDeliveryEvent{{ID: 1, ReportID: "rpt_9", Cause: domain.DeliveryCauseEmitted}},
	}
	svc := New(Deps{Store: st, Now: func() time.Time { return now }})

	groups, summary, err := svc.ListStuckDeliveries(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(groups) != 1 || groups[0].Recipient != "ao-1" || groups[0].CauseClass != "orchestrator_busy" || summary.Acknowledged != 4 {
		t.Fatalf("groups=%+v summary=%+v", groups, summary)
	}

	events, err := svc.ListDeliveryEvents(context.Background(), domain.ReportDeliveryEventFilter{ReportID: "rpt_9", Limit: 9999})
	if err != nil {
		t.Fatal(err)
	}
	if len(events) != 1 || st.lastFilter.Limit != MaxDeliveryEventsLimit {
		t.Fatalf("events=%+v lastFilter=%+v", events, st.lastFilter)
	}
	if got := ClassifyDeliveryCause(domain.ReportRecord{LastError: "orchestrator cannot take reports right now: session: composer has an unsent draft"}); got != "orchestrator_busy" {
		t.Fatalf("ClassifyDeliveryCause(unsent draft) = %q, want orchestrator_busy", got)
	}
}
