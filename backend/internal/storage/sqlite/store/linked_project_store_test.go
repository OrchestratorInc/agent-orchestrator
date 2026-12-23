package store_test

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func TestReportsFromBeforeAPlaceJoinedCountAsHandled(t *testing.T) {
	s, ctx := newTestStore(t), context.Background()
	seedProject(t, s, "web")
	now := time.Date(2027, 1, 2, 9, 0, 0, 0, time.UTC)
	report := func(place, id, report string) domain.SessionCard {
		return domain.SessionCard{ID: id, Place: place, LastReport: &domain.SessionCardReport{ID: report}}
	}
	link := domain.ProjectLink{ProjectID: "web", OrgID: "org", CloudProjectID: "P", Computers: []domain.ProjectComputer{{HostID: "h_b"}}, LinkedAt: now, SyncedAt: now}
	save := func(cards ...domain.SessionCard) {
		t.Helper()
		if err := s.SaveProjectLink(ctx, link, cards); err != nil {
			t.Fatal(err)
		}
	}
	want := func(want map[domain.SessionRef]string) {
		t.Helper()
		reports, err := s.HandledRemoteReports(ctx, "web")
		if err != nil {
			t.Fatal(err)
		}
		got := map[domain.SessionRef]string{}
		for ref, report := range reports {
			got[ref] = report.ID
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("handled %v, want %v", got, want)
		}
	}

	save(report("cloud", "s1", "r1"))
	want(map[domain.SessionRef]string{{Place: "cloud", SessionID: "s1"}: "r1"})

	link.Computers[0].LastSyncedAt = &now
	save(report("cloud", "s1", "r2"), report("cloud", "s2", "r3"), report("h_b", "web-1", "r4"))
	want(map[domain.SessionRef]string{{Place: "cloud", SessionID: "s1"}: "r1", {Place: "h_b", SessionID: "web-1"}: "r4"})

	save(report("h_b", "web-2", "r5"))
	want(map[domain.SessionRef]string{{Place: "cloud", SessionID: "s1"}: "r1", {Place: "h_b", SessionID: "web-1"}: "r4"})

	link.CloudProjectID = "P2"
	save(report("cloud", "s9", "r9"), report("h_b", "web-2", "r5"))
	want(map[domain.SessionRef]string{{Place: "cloud", SessionID: "s9"}: "r9", {Place: "h_b", SessionID: "web-2"}: "r5"})

	later := now.Add(time.Hour)
	if err := s.SetHandledRemoteReport(ctx, "web", domain.SessionCard{ID: "s9", Place: "cloud", LastReport: &domain.SessionCardReport{ID: "r10", State: "blocked", Text: "key?", At: now}}, later); err != nil {
		t.Fatal(err)
	}
	reports, err := s.HandledRemoteReports(ctx, "web")
	if got := reports[domain.SessionRef{Place: "cloud", SessionID: "s9"}]; err != nil || got != (domain.HandledRemoteReport{ID: "r10", State: domain.ReportBlocked, Text: "key?", At: now, HandledAt: later}) {
		t.Fatalf("handled %+v, %v", got, err)
	}

	if err := s.SaveProjectLink(ctx, link, nil); err != nil {
		t.Fatal(err)
	}
	if cards, err := s.RemoteSessionCards(ctx, "web"); err != nil || len(cards) != 2 || cards[0].ID != "s9" {
		t.Fatalf("an answer without a list changed the cards: %+v, %v", cards, err)
	}
	if err := s.DeleteProjectLink(ctx, "web"); err != nil {
		t.Fatal(err)
	}
	if err := s.SetHandledRemoteReport(ctx, "web", report("cloud", "s9", "r11"), later); err != nil {
		t.Fatalf("a report read just before the unlink: %v", err)
	}
	want(map[domain.SessionRef]string{})
	if cards, err := s.RemoteSessionCards(ctx, "web"); err != nil || len(cards) != 0 {
		t.Fatalf("cards left after an unlink: %+v, %v", cards, err)
	}
}

func TestLatestWorkerReportLeavesOutWhatOrchestratorWrote(t *testing.T) {
	s, ctx := newTestStore(t), context.Background()
	seedProject(t, s, "web")
	rec, err := s.CreateSession(ctx, sampleRecord("web"))
	if err != nil {
		t.Fatal(err)
	}
	if _, found, err := s.LatestWorkerReport(ctx, rec.ID); found || err != nil {
		t.Fatal(found, err)
	}
	at := time.Date(2027, 1, 2, 9, 0, 0, 0, time.UTC)
	for i, report := range []domain.ReportRecord{{ID: "old", State: domain.ReportBlocked}, {ID: "new", State: domain.ReportNeedsInput}, {ID: "silent", State: domain.ReportSilent}} {
		report.SessionID, report.ProjectID, report.Note, report.RepeatCount, report.DeliveryState = rec.ID, "web", "note", 1, domain.ReportPending
		report.CreatedAt = at.Add(time.Duration(i) * time.Minute)
		report.AvailableAt = report.CreatedAt
		if _, err := s.CreateReport(ctx, report); err != nil {
			t.Fatal(err)
		}
	}
	if got, found, err := s.LatestWorkerReport(ctx, rec.ID); !found || err != nil || got.ID != "new" {
		t.Fatalf("latest = %q, %v, %v", got.ID, found, err)
	}
}

func TestParentElsewhereAndQueuedMessagesOfASession(t *testing.T) {
	s, ctx := newTestStore(t), context.Background()
	seedProject(t, s, "web")
	at := time.Date(2027, 1, 2, 9, 0, 0, 0, time.UTC)
	rec, err := s.CreateSession(ctx, sampleRecord("web"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []*domain.SessionRef{nil, {Place: "h_b", SessionID: "site-1"}, {Place: "cloud", SessionID: "s1"}} {
		if want != nil {
			if err := s.SetSessionParentElsewhere(ctx, rec.ID, *want); err != nil {
				t.Fatal(err)
			}
		}
		if got, err := s.SessionParentElsewhere(ctx, rec.ID); err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("parent = %+v, %v, want %+v", got, err, want)
		}
	}

	queued := func(want bool) {
		t.Helper()
		if got, err := s.HasQueuedTurn(ctx, rec.ID); err != nil || got != want {
			t.Fatalf("queued = %v, %v, want %v", got, err, want)
		}
	}
	queued(false)
	if _, err := s.CreateConversation(ctx, "conv", domain.ConversationScopeSession, "web", rec.ID, at); err != nil {
		t.Fatal(err)
	}
	queued(false)
	if _, err := s.AppendUserMessage(ctx, "conv", rec.ID, "gen", domain.ConversationMessage{ID: "m", Text: "next", ClientMessageID: "m", Origin: domain.MessageOriginHuman}, "t", at); err != nil {
		t.Fatal(err)
	}
	queued(true)
	if err := s.BindTurnToProvider(ctx, "t", "p", at); err != nil {
		t.Fatal(err)
	}
	queued(false)
}

func TestReportsLeftToAnotherPlace(t *testing.T) {
	s, ctx := newTestStore(t), context.Background()
	seedProject(t, s, "web")
	at := time.Date(2027, 1, 2, 9, 0, 0, 0, time.UTC)
	add := func(id string, state domain.ReportState, delivery domain.ReportDeliveryState, change func(*domain.SessionRecord, *domain.ReportRecord)) {
		t.Helper()
		rec, report := sampleRecord("web"), domain.ReportRecord{ID: id, ProjectID: "web", State: state, Note: "note", CreatedAt: at, AvailableAt: at, RepeatCount: 1, DeliveryState: delivery}
		if change != nil {
			change(&rec, &report)
		}
		rec, err := s.CreateSession(ctx, rec)
		if err != nil {
			t.Fatal(err)
		}
		report.SessionID = rec.ID
		if _, err := s.CreateReport(ctx, report); err != nil {
			t.Fatal(err)
		}
	}
	add("open", domain.ReportBlocked, domain.ReportAbandoned, nil)
	add("done", domain.ReportDone, domain.ReportAbandoned, func(_ *domain.SessionRecord, r *domain.ReportRecord) { r.SettlementDeadline = at })
	add("checkpoint", domain.ReportCheckpoint, domain.ReportAbandoned, nil)
	add("waits here", domain.ReportBlocked, domain.ReportPending, nil)
	add("for a session here", domain.ReportBlocked, domain.ReportAbandoned, func(_ *domain.SessionRecord, r *domain.ReportRecord) { r.TargetSessionID = "web-1" })
	add("ended", domain.ReportBlocked, domain.ReportAbandoned, func(rec *domain.SessionRecord, _ *domain.ReportRecord) { rec.IsTerminated = true })
	for _, want := range []bool{true, false} {
		reports, err := s.ListReportsLeftElsewhere(ctx)
		if err != nil {
			t.Fatal(err)
		}
		got := map[string]bool{}
		for _, report := range reports {
			got[report.ID] = true
		}
		if open := map[string]bool{"done": true, "open": true}; (want && !reflect.DeepEqual(got, open)) || (!want && !reflect.DeepEqual(got, map[string]bool{"done": true})) {
			t.Fatalf("left to another place = %v", got)
		}
		if reopened, err := s.ReopenReport(ctx, "open"); err != nil || reopened != want {
			t.Fatalf("reopened = %v, %v, want %v", reopened, err, want)
		}
	}
	if got, _, err := s.GetReport(ctx, "open"); err != nil || got.DeliveryState != domain.ReportPending {
		t.Fatalf("report = %+v, %v", got, err)
	}
	old, err := s.ListRetainableReportIDs(ctx, "web", at.Add(time.Hour), 10)
	if want := []string{"checkpoint", "done", "ended"}; err != nil || !reflect.DeepEqual(old, want) {
		t.Fatalf("old reports to delete = %v, %v, want %v", old, err, want)
	}
	if n, err := s.DeleteDeliveredReports(ctx, []string{"done", "open", "for a session here"}); err != nil || n != 1 {
		t.Fatalf("deleted %d, %v, want only the one left to another place", n, err)
	}
}
