package chat_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type cardDetail struct {
	Event      string `json:"event"`
	ReportCard struct {
		Question    string   `json:"question"`
		Options     []string `json:"options"`
		Recommended string   `json:"recommended"`
		Reason      string   `json:"reason"`
	} `json:"reportCard"`
}

func cardRows(t *testing.T, h *harness) []cardDetail {
	t.Helper()
	snapshot, err := h.st.LoadConversationSnapshot(context.Background(), h.ctrl.ConversationID())
	if err != nil {
		t.Fatal(err)
	}
	var rows []cardDetail
	for _, a := range snapshot.Activities {
		var d cardDetail
		if a.Kind == domain.ActivityKindSystem && json.Unmarshal(a.Detail, &d) == nil && d.Event == "report.card" {
			rows = append(rows, d)
		}
	}
	return rows
}

func TestRecordReportedCardShowsAStrongCardInTheRunningTurn(t *testing.T) {
	h, _ := steerHarness(t)
	err := h.svc.RecordReportedCard(context.Background(), testSession, domain.ReportCard{
		Question: " Ship it? ", Options: []string{"Yes", "yes", " ", "No"}, Recommended: "yes", Reason: "Tests pass",
	})
	if err != nil {
		t.Fatal(err)
	}
	rows := cardRows(t, h)
	if len(rows) != 1 {
		t.Fatalf("rows = %+v", rows)
	}
	c := rows[0].ReportCard
	if c.Question != "Ship it?" || len(c.Options) != 2 || c.Options[0] != "Yes" || c.Options[1] != "No" || c.Recommended != "Yes" || c.Reason != "Tests pass" {
		t.Fatalf("card = %+v", c)
	}
}

func TestRecordReportedCardRejectsAWeakCardOncePerTurn(t *testing.T) {
	h, _ := steerHarness(t)
	ctx := context.Background()
	weak := domain.ReportCard{Question: "Which one?", Options: []string{"Only"}}

	var weakErr *domain.WeakCardError
	if err := h.svc.RecordReportedCard(ctx, testSession, weak); !errors.As(err, &weakErr) || weakErr.Reason == "" {
		t.Fatalf("first weak card err = %v", err)
	}
	if rows := cardRows(t, h); len(rows) != 0 {
		t.Fatalf("a rejected card was shown: %+v", rows)
	}
	if err := h.svc.RecordReportedCard(ctx, testSession, weak); err != nil {
		t.Fatalf("second attempt in the same turn err = %v", err)
	}
	if rows := cardRows(t, h); len(rows) != 1 || rows[0].ReportCard.Question != "Which one?" {
		t.Fatalf("rows = %+v", rows)
	}
}
