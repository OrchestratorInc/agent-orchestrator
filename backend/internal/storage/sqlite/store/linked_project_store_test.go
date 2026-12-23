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
	if err := s.SetHandledRemoteReport(ctx, "web", domain.SessionCard{ID: "s9", Place: "cloud", LastReport: &domain.SessionCardReport{ID: "r10", State: "blocked", Text: "key?"}}, later); err != nil {
		t.Fatal(err)
	}
	reports, err := s.HandledRemoteReports(ctx, "web")
	if got := reports[domain.SessionRef{Place: "cloud", SessionID: "s9"}]; err != nil || got != (domain.HandledRemoteReport{ID: "r10", State: domain.ReportBlocked, Text: "key?", HandledAt: later}) {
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
