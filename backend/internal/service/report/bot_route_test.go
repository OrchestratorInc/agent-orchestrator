package report

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

type recordingBotReports struct{ got []CreateInput }

func (r *recordingBotReports) CreateBotReport(_ context.Context, session domain.SessionRecord, in CreateInput) (domain.ReportRecord, error) {
	r.got = append(r.got, in)
	return domain.ReportRecord{ID: "brpt-1", SessionID: session.ID, State: in.State, Note: in.Note, Outputs: in.Outputs}, nil
}

func TestBotWorkerReportsGoToTheBot(t *testing.T) {
	st := &fakeStore{ok: true, session: domain.SessionRecord{ID: "w-1", Kind: domain.KindWorker, BotID: "bot-1"}}
	bots := &recordingBotReports{}
	artifacts := &artifactCalls{}
	svc := New(Deps{Store: st, Bots: bots, Artifacts: artifacts})
	got, err := svc.Create(context.Background(), CreateInput{SessionID: "w-1", State: domain.ReportDone, Note: "Done",
		Outputs: []domain.ReportOutput{{Kind: domain.ReportOutputArtifact, Reference: "report.md"}}})
	if err != nil {
		t.Fatal(err)
	}
	if got.ID != "brpt-1" || len(bots.got) != 1 || st.created.ID != "" {
		t.Fatalf("bot report = %+v, bot calls %d, project report %+v", got, len(bots.got), st.created)
	}
	if len(*artifacts) != 1 {
		t.Fatalf("artifact not shown in the worker's thread: %v", *artifacts)
	}

	// Without bot reports wired, the report is refused, never stored as a
	// project report.
	st.created = domain.ReportRecord{}
	if _, err := New(Deps{Store: st}).Create(context.Background(), CreateInput{SessionID: "w-1", State: domain.ReportDone, Note: "Done"}); err == nil || st.created.ID != "" {
		t.Fatalf("err = %v, project report = %+v", err, st.created)
	}
}
