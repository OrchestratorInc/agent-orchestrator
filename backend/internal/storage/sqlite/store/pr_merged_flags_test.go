package store_test

import (
	"context"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// GitHub's REST API reports a merged PR as closed. Whichever write path records
// it first, the row reads back as merged only: never closed, never a draft.
func TestFirstWriteOfAMergedPRIsNeitherClosedNorDraft(t *testing.T) {
	for _, tc := range []struct {
		name  string
		write func(context.Context, *sqlite.Store, domain.PullRequest) error
	}{
		{"observation", func(ctx context.Context, s *sqlite.Store, pr domain.PullRequest) error {
			return s.WriteSCMObservation(ctx, pr, nil, nil, nil, nil, ports.ReviewWritePreserve)
		}},
		{"legacy", func(ctx context.Context, s *sqlite.Store, pr domain.PullRequest) error {
			return s.WritePR(ctx, pr, nil, nil)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := newTestStore(t)
			ctx := context.Background()
			seedProject(t, s, "mer")
			r, err := s.CreateSession(ctx, sampleRecord("mer"))
			if err != nil {
				t.Fatal(err)
			}
			now := time.Now().UTC().Truncate(time.Second)
			pr := domain.PullRequest{
				URL: "https://github.com/acme/repo/pull/12", SessionID: r.ID, Number: 12,
				Merged: true, Closed: true, Draft: true,
				Provider: "github", Host: "github.com", Repo: "acme/repo",
				UpdatedAt: now, ObservedAt: now,
			}
			if err := tc.write(ctx, s, pr); err != nil {
				t.Fatal(err)
			}
			got, ok, err := s.GetPR(ctx, pr.URL)
			if err != nil || !ok {
				t.Fatalf("GetPR: ok=%v err=%v", ok, err)
			}
			if !got.Merged || got.Closed || got.Draft {
				t.Fatalf("merged=%v closed=%v draft=%v, want merged only", got.Merged, got.Closed, got.Draft)
			}
		})
	}
}
