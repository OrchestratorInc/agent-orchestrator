package lifecycle

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// The PR observer runs reactions only when a PR's facts change, so a merge
// conflict first seen while a session's agent was stopped got no nudge, and
// neither did it once a person resumed the agent: nothing about the PR had
// changed by then. SweepMergeConflicts closes that gap from stored facts.

// allSessionsLister is the store capability the sweep reads sessions through.
type allSessionsLister interface {
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
}

// conflictResumeAttempts bounds how often the sweep starts a stopped agent
// for the same conflict: one that will not stay up is left for a person.
const conflictResumeAttempts = 3

// conflictResumes counts the sweep's resumes per session and conflict.
type conflictResumes struct {
	mu    sync.Mutex
	tries map[string]int
}

// take reports whether another resume is allowed for this session's conflict
// signature, and counts it.
func (c *conflictResumes) take(id domain.SessionID, sig string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.tries == nil {
		c.tries = map[string]int{}
	}
	key := string(id) + "\x00" + sig
	if c.tries[key] >= conflictResumeAttempts {
		return false
	}
	c.tries[key]++
	return true
}

// SweepMergeConflicts makes sure each live session's conflicting PR reaches
// its agent, under the same rules as the conflict reaction: the session's
// "Automatically fix CI failures" switch is on and the PR is not stacked on
// another open PR. A stopped (exited) agent is started again with resume and
// is nudged on a later pass once it is back; any other agent is nudged unless
// it already was about the conflict on this head. Once the agent was told, the
// sweep leaves the conflict alone, including starting it again.
func (m *Manager) SweepMergeConflicts(ctx context.Context, resume func(context.Context, domain.SessionID) error) error {
	lister, ok := m.store.(allSessionsLister)
	if !ok || m.guard == nil {
		return nil
	}
	recs, err := lister.ListAllSessions(ctx)
	if err != nil {
		return fmt.Errorf("sweep merge conflicts: list sessions: %w", err)
	}
	var errs []error
	for _, rec := range recs {
		if rec.IsTerminated || rec.IsTaskPreparation {
			continue
		}
		prs, err := m.store.ListPRsBySession(ctx, rec.ID)
		if err != nil {
			errs = append(errs, fmt.Errorf("sweep merge conflicts %s: %w", rec.ID, err))
			continue
		}
		for _, pr := range prs {
			if err := m.sweepMergeConflict(ctx, rec, pr, resume); err != nil {
				errs = append(errs, fmt.Errorf("sweep merge conflict %s %s: %w", rec.ID, pr.URL, err))
			}
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) sweepMergeConflict(ctx context.Context, rec domain.SessionRecord, pr domain.PullRequest, resume func(context.Context, domain.SessionID) error) error {
	if pr.Merged || pr.Closed || pr.Draft || pr.Mergeability != domain.MergeConflicting {
		return nil
	}
	// The switch is read as the conflict reaction reads it.
	if policy, found, err := m.store.GetPR(ctx, pr.URL); err != nil || !found || !policy.AutoInjectCI {
		return err
	}
	if blocked, err := m.prBlockedByOpenParent(ctx, rec.ID, pr.URL); err != nil || blocked {
		return err
	}
	key, sig := mergeConflictKey(pr.URL), mergeConflictSignature(domain.MergeConflicting, pr.HeadSHA)
	due, _, err := m.nudgeDue(ctx, pr.URL, key, sig, 0)
	if err != nil || !due {
		return err
	}
	if rec.Activity.State == domain.ActivityExited {
		if resume == nil || !m.conflictResumes.take(rec.ID, sig) {
			return nil
		}
		return resume(ctx, rec.ID)
	}
	ident := prIdentity(ports.PRObservation{URL: pr.URL, Number: pr.Number, Title: pr.Title, SourceBranch: pr.SourceBranch, TargetBranch: pr.TargetBranch})
	_, err = m.sendOnce(ctx, rec.ID, pr.URL, key, sig, mergeConflictMessage(ident, pr.URL), 0, true)
	return err
}
