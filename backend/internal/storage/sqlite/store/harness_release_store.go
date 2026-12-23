package store

import (
	"context"
	"database/sql"
	"fmt"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/gen"
)

// SetManagedHarnessRelease records the AO-managed release new launches of
// harness start from. Every later launch records it as the release it runs.
func (s *Store) SetManagedHarnessRelease(ctx context.Context, harness domain.AgentHarness, release string, at time.Time) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.SetManagedHarnessRelease(ctx, gen.SetManagedHarnessReleaseParams{
		Harness: string(harness), Release: release, UpdatedAt: at,
	}); err != nil {
		return errors.Errorf("record managed release of %s: %w", harness, err)
	}
	return nil
}

// ListHarnessReleasesInUse lists the managed releases of harness that a live
// session's current launch still runs.
func (s *Store) ListHarnessReleasesInUse(ctx context.Context, harness domain.AgentHarness) ([]string, error) {
	releases, err := s.qr.ListHarnessReleasesInUse(ctx, string(harness))
	if err != nil {
		return nil, errors.Errorf("list releases of %s in use: %w", harness, err)
	}
	return releases, nil
}

// PruneSessionHarnessReleases forgets launches that are no longer current.
func (s *Store) PruneSessionHarnessReleases(ctx context.Context) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	if err := s.qw.PruneSessionHarnessReleases(ctx); err != nil {
		return errors.Errorf("prune session harness releases: %w", err)
	}
	return nil
}

// ClaimLiveChatControllerGeneration claims generation for a Chat that
// reconnected to its still-running provider. In the same transaction it
// carries the release the replaced generation ran, its stale-release mark
// and its orchestrator prompt to the new one: the provider process is the same, and no cleanup can
// prune the old generation's row between the claim and the carry.
func (s *Store) ClaimLiveChatControllerGeneration(ctx context.Context, id domain.SessionID, generation string) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.inTx(ctx, fmt.Sprintf("claim live chat controller generation for %s", id), func(q *gen.Queries) error {
		previous, err := q.GetChatControllerGeneration(ctx, id)
		if errors.Is(err, sql.ErrNoRows) {
			return errors.New("chat session not found")
		}
		if err != nil {
			return err
		}
		rows, err := q.ClaimChatControllerGeneration(ctx, gen.ClaimChatControllerGenerationParams{
			ControllerGeneration: generation,
			ID:                   id,
		})
		if err != nil {
			return err
		}
		if rows == 0 {
			return errors.New("chat session not found")
		}
		if previous == "" || previous == generation {
			return nil
		}
		if err := q.CarryHarnessReleaseToLaunch(ctx, gen.CarryHarnessReleaseToLaunchParams{
			NewLaunch: generation, SessionID: string(id), OldLaunch: previous,
		}); err != nil {
			return errors.Errorf("carry release: %w", err)
		}
		if _, err := q.CarryStaleBinaryToLaunch(ctx, gen.CarryStaleBinaryToLaunchParams{
			NewLaunch: generation, SessionID: id, OldLaunch: previous,
		}); err != nil {
			return errors.Errorf("carry stale release mark: %w", err)
		}
		if err := q.CarryOrchestratorPromptLaunch(ctx, gen.CarryOrchestratorPromptLaunchParams{
			NewGeneration: generation, SessionID: string(id), OldGeneration: previous,
		}); err != nil {
			return errors.Errorf("carry orchestrator prompt: %w", err)
		}
		return nil
	})
}
