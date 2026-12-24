package store

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/gen"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

// UpdateFindingInbox gives update a project's whole findings inbox and saves what it changed, in one transaction, so
// two callers never decide on the same state. An error from update saves nothing.
func (s *Store) UpdateFindingInbox(ctx context.Context, projectID domain.ProjectID, update func(*orchestratorfindings.Inbox) error) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, "update findings", func(q *gen.Queries) error {
		rows, err := q.ListOrchestratorFindings(ctx, string(projectID))
		if err != nil {
			return errors.Errorf("list findings of %s: %w", projectID, err)
		}
		kindRows, err := q.ListOrchestratorFindingKinds(ctx, string(projectID))
		if err != nil {
			return errors.Errorf("list finding kinds of %s: %w", projectID, err)
		}
		inbox := orchestratorfindings.Inbox{Findings: make([]orchestratorfindings.Finding, len(rows)), Kinds: make([]orchestratorfindings.Kind, len(kindRows))}
		stored := make(map[string]gen.UpsertOrchestratorFindingParams, len(rows))
		for i, row := range rows {
			if inbox.Findings[i], err = findingFromGen(row); err != nil {
				return err
			}
			if stored[row.ID], err = findingParams(projectID, inbox.Findings[i]); err != nil {
				return err
			}
		}
		storedKinds := make(map[string]gen.UpsertOrchestratorFindingKindParams, len(kindRows))
		for i, row := range kindRows {
			inbox.Kinds[i] = orchestratorfindings.Kind{
				Kind: row.Kind, Mode: orchestratorfindings.Mode(row.Mode), Dismissals: int(row.Dismissals), ChangedAt: row.ChangedAt,
			}
			storedKinds[row.Kind] = findingKindParams(projectID, inbox.Kinds[i])
		}
		if err := update(&inbox); err != nil {
			return err
		}
		for _, f := range inbox.Findings {
			params, err := findingParams(projectID, f)
			if err != nil {
				return err
			}
			old, known := stored[f.ID]
			delete(stored, f.ID)
			if known && old == params {
				continue
			}
			if err := q.UpsertOrchestratorFinding(ctx, params); err != nil {
				return errors.Errorf("save finding %s: %w", f.ID, err)
			}
		}
		for id := range stored {
			if err := q.DeleteOrchestratorFinding(ctx, id); err != nil {
				return errors.Errorf("delete finding %s: %w", id, err)
			}
		}
		for _, k := range inbox.Kinds {
			if params := findingKindParams(projectID, k); storedKinds[k.Kind] != params {
				if err := q.UpsertOrchestratorFindingKind(ctx, params); err != nil {
					return errors.Errorf("save finding kind %s: %w", k.Kind, err)
				}
			}
		}
		return nil
	})
}

func findingParams(projectID domain.ProjectID, f orchestratorfindings.Finding) (gen.UpsertOrchestratorFindingParams, error) {
	kinds, err := json.Marshal(append([]string{}, f.Kinds...))
	if err != nil {
		return gen.UpsertOrchestratorFindingParams{}, errors.Errorf("encode kinds of finding %s: %w", f.ID, err)
	}
	facts, err := json.Marshal(append([]string{}, f.Facts...))
	if err != nil {
		return gen.UpsertOrchestratorFindingParams{}, errors.Errorf("encode facts of finding %s: %w", f.ID, err)
	}
	return gen.UpsertOrchestratorFindingParams{
		ID: f.ID, ProjectID: string(projectID), Source: f.Source, Fingerprint: f.Fingerprint(), Kinds: string(kinds),
		Title: f.Title, Detail: f.Detail, Severity: string(f.Severity), URL: f.URL, Action: f.Action, Facts: string(facts),
		Status: string(f.Status), HeldReason: string(f.HeldReason), WorkerSessionID: f.WorkerID, WorkerHost: f.WorkerHost,
		FirstSeenAt: f.FirstSeenAt.UTC(), LastSeenAt: f.LastSeenAt.UTC(), TimesSeen: int64(f.TimesSeen),
		ProposedAt: nullTime(f.ProposedAt.UTC()), ClosedAt: nullTime(f.ClosedAt.UTC()), ClosedBy: f.ClosedBy, ClosedReason: f.ClosedReason,
	}, nil
}

func findingFromGen(r gen.OrchestratorFinding) (orchestratorfindings.Finding, error) {
	f := orchestratorfindings.Finding{
		ID: r.ID, Source: r.Source,
		Report: orchestratorfindings.Report{
			Key: strings.TrimPrefix(r.Fingerprint, r.Source+":"), Title: r.Title, Detail: r.Detail,
			Severity: orchestratorfindings.Severity(r.Severity), URL: r.URL, Action: r.Action,
		},
		Status: orchestratorfindings.Status(r.Status), HeldReason: orchestratorfindings.HeldReason(r.HeldReason),
		WorkerID: r.WorkerSessionID, WorkerHost: r.WorkerHost,
		FirstSeenAt: r.FirstSeenAt, LastSeenAt: r.LastSeenAt, TimesSeen: int(r.TimesSeen), ProposedAt: timeFromNull(r.ProposedAt),
		ClosedAt: timeFromNull(r.ClosedAt), ClosedBy: r.ClosedBy, ClosedReason: r.ClosedReason,
	}
	if err := json.Unmarshal([]byte(r.Kinds), &f.Kinds); err != nil {
		return orchestratorfindings.Finding{}, errors.Errorf("decode kinds of finding %s: %w", r.ID, err)
	}
	if err := json.Unmarshal([]byte(r.Facts), &f.Facts); err != nil {
		return orchestratorfindings.Finding{}, errors.Errorf("decode facts of finding %s: %w", r.ID, err)
	}
	return f, nil
}

func findingKindParams(projectID domain.ProjectID, k orchestratorfindings.Kind) gen.UpsertOrchestratorFindingKindParams {
	return gen.UpsertOrchestratorFindingKindParams{
		ProjectID: string(projectID), Kind: k.Kind, Mode: string(k.Mode), Dismissals: int64(k.Dismissals), ChangedAt: k.ChangedAt.UTC(),
	}
}
