package store_test

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

func TestUpdateFindingInboxSavesWhatChanged(t *testing.T) {
	s := newTestStore(t)
	seedProject(t, s, "acme")
	seedProject(t, s, "other")
	at := time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC)
	full := orchestratorfindings.Finding{
		ID: "fnd_1", Source: "prs",
		Report: orchestratorfindings.Report{Key: "acme/web#1:x", Kinds: []string{"pr.conflict", "pr.inactive"}, Title: "Title", Detail: "Detail",
			Severity: orchestratorfindings.High, URL: "https://github.com/acme/web/pull/1", Action: "Do it", Facts: []string{"a"}},
		Status: orchestratorfindings.Dismissed, WorkerID: "acme-2", WorkerHost: "cloud", FirstSeenAt: at, LastSeenAt: at.Add(time.Hour), TimesSeen: 3, ProposedAt: at,
		ClosedAt: at.Add(2 * time.Hour), ClosedBy: "user", ClosedReason: "No",
	}
	bare := orchestratorfindings.Finding{ID: "fnd_2", Source: "orchestrator",
		Report: orchestratorfindings.Report{Key: "k", Kinds: []string{"a.b"}, Title: "T", Severity: orchestratorfindings.Low, Facts: []string{}},
		Status: orchestratorfindings.Held, HeldReason: orchestratorfindings.HeldDaily, FirstSeenAt: at, LastSeenAt: at, TimesSeen: 1}
	kind := orchestratorfindings.Kind{Kind: "a.b", Mode: orchestratorfindings.Observe, Dismissals: 2, ChangedAt: at}
	update := func(change func(*orchestratorfindings.Inbox) error) error {
		return s.UpdateFindingInbox(t.Context(), "acme", change)
	}
	read := func() (got orchestratorfindings.Inbox) {
		t.Helper()
		if err := update(func(b *orchestratorfindings.Inbox) error { got = *b; return nil }); err != nil {
			t.Fatal(err)
		}
		return got
	}
	if err := update(func(b *orchestratorfindings.Inbox) error {
		b.Findings, b.Kinds = append(b.Findings, full, bare), append(b.Kinds, kind)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	want := orchestratorfindings.Inbox{Findings: []orchestratorfindings.Finding{full, bare}, Kinds: []orchestratorfindings.Kind{kind}}
	if got := read(); !reflect.DeepEqual(got, want) {
		t.Fatalf("read back\n%+v\nwant\n%+v", got, want)
	}

	failure := errors.New("refused")
	if err := update(func(b *orchestratorfindings.Inbox) error { b.Findings[0].Title = "Changed"; return failure }); !errors.Is(err, failure) {
		t.Fatalf("error = %v", err)
	}
	if got := read(); got.Findings[0].Title != "Title" {
		t.Fatal("a refused update was saved")
	}

	bare.Status, bare.HeldReason, bare.ProposedAt = orchestratorfindings.Open, "", at
	if err := update(func(b *orchestratorfindings.Inbox) error {
		b.Findings = []orchestratorfindings.Finding{bare}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if got := read(); !reflect.DeepEqual(got.Findings, []orchestratorfindings.Finding{bare}) {
		t.Fatalf("after a delete and a change: %+v", got.Findings)
	}
	if err := s.UpdateFindingInbox(t.Context(), "other", func(b *orchestratorfindings.Inbox) error {
		if len(b.Findings) != 0 || len(b.Kinds) != 0 {
			t.Errorf("another project's inbox: %+v", b)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}
