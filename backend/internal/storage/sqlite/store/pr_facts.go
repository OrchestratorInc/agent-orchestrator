package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// GetDisplayPRFactsForSession returns the PR snapshot that should represent a
// session in derived display status: active PRs first, otherwise the newest
// historical PR. ok=false means the session has no associated PRs.
func (s *Store) GetDisplayPRFactsForSession(ctx context.Context, id domain.SessionID) (domain.PRFacts, bool, error) {
	r, err := s.qr.GetDisplayPRFactsBySession(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.PRFacts{}, false, nil
	}
	if err != nil {
		return domain.PRFacts{}, false, errors.Errorf("display pr facts for %s: %w", id, err)
	}
	return prFactsFromGen(r), true, nil
}

// ListPRFactsForSession returns the PR snapshot for every PR a session owns
// (open, merged, and closed), newest first. The status aggregator filters and
// builds stacks from these; an empty slice means the session has no PRs.
func (s *Store) ListPRFactsForSession(ctx context.Context, id domain.SessionID) ([]domain.PRFacts, error) {
	rows, err := s.qr.ListPRFactsBySession(ctx, id)
	if err != nil {
		return nil, errors.Errorf("list pr facts for %s: %w", id, err)
	}
	out := make([]domain.PRFacts, 0, len(rows))
	for _, r := range rows {
		out = append(out, prFactsFromListRow(r))
	}
	if err := s.addHeadCheckCounts(ctx, out); err != nil {
		return nil, err
	}
	return out, nil
}

// ListPRFactsForSessions batches ListPRFactsForSession for session-list reads.
// It returns every requested session id in the map, using an empty slice when
// a session owns no PRs.
func (s *Store) ListPRFactsForSessions(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID][]domain.PRFacts, error) {
	out := make(map[domain.SessionID][]domain.PRFacts, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, errors.Errorf("marshal session ids: %w", err)
	}
	rows, err := s.qr.ListPRFactsBySessions(ctx, string(encoded))
	if err != nil {
		return nil, errors.Errorf("list pr facts for sessions: %w", err)
	}
	for _, r := range rows {
		out[r.SessionID] = append(out[r.SessionID], prFactsFromListRow(gen.ListPRFactsBySessionRow(r)))
	}
	lists := make([][]domain.PRFacts, 0, len(ids))
	for _, id := range ids {
		if out[id] == nil {
			out[id] = []domain.PRFacts{}
		}
		lists = append(lists, out[id])
	}
	if err := s.addHeadCheckCounts(ctx, lists...); err != nil {
		return nil, err
	}
	return out, nil
}

// addHeadCheckCounts fills Checks on the open PRs in place. The others skip the
// read: no view counts the checks of a draft, merged or closed PR.
func (s *Store) addHeadCheckCounts(ctx context.Context, lists ...[]domain.PRFacts) error {
	byURL := map[string]*domain.PRFacts{}
	var urls []string
	for _, facts := range lists {
		for i := range facts {
			pr := &facts[i]
			if pr.Draft || pr.Merged || pr.Closed || byURL[pr.URL] != nil {
				continue
			}
			byURL[pr.URL] = pr
			urls = append(urls, pr.URL)
		}
	}
	if len(urls) == 0 {
		return nil
	}
	encoded, err := json.Marshal(urls)
	if err != nil {
		return errors.Errorf("marshal pr urls: %w", err)
	}
	rows, err := s.qr.CountHeadChecksByPRs(ctx, string(encoded))
	if err != nil {
		return errors.Errorf("count pr checks: %w", err)
	}
	for _, r := range rows {
		checks, total := &byURL[r.PRURL].Checks, int(r.Total)
		switch r.Status {
		case domain.PRCheckPassed:
			checks.Passed += total
		case domain.PRCheckFailed:
			checks.Failed += total
		case domain.PRCheckSkipped:
			checks.Skipped += total
		case domain.PRCheckCancelled:
			checks.Cancelled += total
		default:
			checks.Running += total
		}
	}
	return nil
}

// ListPRStateTimes maps each session owning a PR in state to when its newest
// such PR reached it: the recorded state change, or the PR's last update for a
// row stored before state changes were timed.
func (s *Store) ListPRStateTimes(ctx context.Context, state domain.PRState) (map[domain.SessionID]time.Time, error) {
	rows, err := s.qr.ListPRStateTimes(ctx, state)
	if err != nil {
		return nil, errors.Errorf("list pr state times: %w", err)
	}
	out := make(map[domain.SessionID]time.Time, len(rows))
	for _, r := range rows {
		at := r.UpdatedAt
		if r.StateChangedAt.Valid {
			at = r.StateChangedAt.Time
		}
		at = at.UTC()
		if prev, seen := out[r.SessionID]; !seen || at.After(prev) {
			out[r.SessionID] = at
		}
	}
	return out, nil
}

// prFactsFromListRow maps a PR-facts row. The batch query selects the same
// columns in the same order, so its rows convert to this type.
func prFactsFromListRow(r gen.ListPRFactsBySessionRow) domain.PRFacts {
	return domain.PRFacts{
		URL:                      r.URL,
		Number:                   int(r.Number),
		Draft:                    r.PRState == domain.PRStateDraft,
		Merged:                   r.PRState == domain.PRStateMerged,
		Closed:                   r.PRState == domain.PRStateClosed,
		CI:                       r.CIState,
		Review:                   r.ReviewDecision,
		Mergeability:             r.Mergeability,
		ReviewComments:           r.ReviewComments,
		SourceBranch:             r.SourceBranch,
		TargetBranch:             r.TargetBranch,
		HeadSHA:                  r.HeadSha,
		UpdatedAt:                r.UpdatedAt,
		StateChangedAt:           timeFromNull(r.StateChangedAt),
		CIChangedAt:              timeFromNull(r.CIObservedAt),
		LastReviewAt:             timeFromNull(r.LastReviewAt),
		ExternalComments:         r.ExternalComments,
		ExternalApproved:         r.ExternalApproved,
		ExternalChangesRequested: r.ExternalChangesRequested,
		StaleChangesRequested:    r.StaleChangesRequested != 0,
		StackParent:              int(r.StackParentNumber),
		Host:                     r.Host,
		Repo:                     r.Repo,
		Title:                    r.Title,
		Additions:                int(r.Additions),
		Deletions:                int(r.Deletions),
		ChangedFiles:             int(r.ChangedFiles),
	}
}

func prFactsFromGen(r gen.GetDisplayPRFactsBySessionRow) domain.PRFacts {
	state := r.PRState
	return domain.PRFacts{
		URL:            r.URL,
		Number:         int(r.Number),
		Draft:          state == domain.PRStateDraft,
		Merged:         state == domain.PRStateMerged,
		Closed:         state == domain.PRStateClosed,
		CI:             r.CIState,
		Review:         r.ReviewDecision,
		Mergeability:   r.Mergeability,
		ReviewComments: r.ReviewComments,
		HeadSHA:        r.HeadSha,
		UpdatedAt:      r.UpdatedAt,
	}
}
