package automation

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

const (
	dueScanLimit      = 100
	dispatchScanLimit = 100
	spawnLease        = 2 * time.Minute
	maxRunErrorBytes  = 512

	unfinishedRunMessage      = "Did not finish before the next scheduled run"
	failedTurnMessage         = "The agent turn failed"
	heldContinuedQueueMessage = "Could not continue session: its queue is held behind a failed turn"
)

var (
	acpErrorPrefix   = regexp.MustCompile(`^ACP(?:\s+[^:\n]+)?:\s*`)
	nodeRuntimeNoise = regexp.MustCompile(`^\(node:\d+\)|^\(Use ` + "`" + `node --trace-`)
)

// SessionSpawner is the existing user-facing session launch boundary.
type SessionSpawner interface {
	Spawn(context.Context, ports.SpawnConfig) (domain.Session, int, int, error)
	// RequestAutomationKill returns once the controller is closed and termination is
	// durable. Untimed cleanup commands continue on background workers, which
	// hold the session's operation guard, so Tick and Reconcile never wait on them.
	// The scheduler has no blocking Kill, so no close path can wait on cleanup.
	RequestAutomationKill(context.Context, domain.SessionID, string) (sessionmanager.KillResult, error)
	ResumeAutomationAgent(context.Context, domain.SessionID, string) error
	ResumeAfterQuitPending(domain.SessionID) bool
	SendAutomationPrompt(ctx context.Context, id domain.SessionID, message, clientMessageID, automationName, ownerID string) error
}

// schedulerStore is deliberately separate from CRUD Store so focused CRUD
// tests and alternate read adapters need not implement daemon-only operations.
type schedulerStore interface {
	ListDueAutomations(context.Context, time.Time, int64) ([]domain.Automation, error)
	MaterializeAutomationRuns(context.Context, domain.AutomationID, time.Time, []domain.AutomationRun, time.Time, time.Time, time.Time) (bool, error)
	AutomationSessionReadyToComplete(context.Context, domain.SessionID, domain.AutomationRunID, bool, time.Time) (bool, error)
	LatestAutomationRunSessionID(context.Context, domain.AutomationID) (domain.SessionID, bool, error)
	ClaimNextAutomationRun(context.Context, time.Time, time.Time) (domain.AutomationRun, bool, error)
	ListActiveAutomationRuns(context.Context) ([]domain.AutomationRun, error)
	GetSessionByAutomationRunID(context.Context, domain.AutomationRunID) (domain.SessionRecord, bool, error)
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	MarkAutomationRunRunning(context.Context, domain.AutomationRunID, domain.SessionID, time.Time) (bool, error)
	RecordAutomationRunOutcome(context.Context, domain.AutomationRunID, string, time.Time) (bool, error)
	CompleteAutomationRun(context.Context, domain.AutomationRunID, time.Time) (bool, error)
	FailAutomationRun(context.Context, domain.AutomationRunID, string, time.Time) (bool, error)
	FailAutomationRunIfTurnFailed(context.Context, domain.AutomationRunID, domain.SessionID, bool, time.Time, func(string) string) (string, bool, error)
	ReleaseAutomationRun(context.Context, domain.AutomationRunID, string, time.Time) (bool, error)
}

func (s *Service) schedulerStore() (schedulerStore, error) {
	store, ok := s.store.(schedulerStore)
	if !ok {
		return nil, errors.Errorf("automation scheduler storage is unavailable")
	}
	return store, nil
}

// Tick performs one bounded materialization, lifecycle projection, claim, and
// dispatch pass. One bad definition is joined into the returned diagnostic but
// does not prevent other definitions from progressing.
func (s *Service) Tick(ctx context.Context, at time.Time) error {
	store, err := s.schedulerStore()
	if err != nil {
		return err
	}
	now := at.UTC()
	var problems []error
	if err := s.completeAndAdoptActive(ctx, store, now); err != nil {
		problems = append(problems, err)
	}
	due, err := store.ListDueAutomations(ctx, now, dueScanLimit)
	if err != nil {
		problems = append(problems, err)
	} else {
		for _, definition := range due {
			if err := s.materializeDefinition(ctx, store, definition, now); err != nil {
				problems = append(problems, errors.Errorf("automation %s: %w", definition.ID, err))
			}
		}
	}

	// Claim the batch before launching anything. Each spawning claim blocks its
	// siblings, which guarantees at most one dispatch per definition this poll.
	claims := make([]domain.AutomationRun, 0)
	for len(claims) < dispatchScanLimit && ctx.Err() == nil {
		run, ok, claimErr := store.ClaimNextAutomationRun(ctx, now, now.Add(spawnLease))
		if claimErr != nil {
			problems = append(problems, claimErr)
			break
		}
		if !ok {
			break
		}
		claims = append(claims, run)
	}
	for _, run := range claims {
		if err := s.dispatch(ctx, store, run, now); err != nil {
			problems = append(problems, errors.Errorf("automation run %s: %w", run.ID, err))
		} else {
			s.wake()
		}
	}
	if ctx.Err() != nil {
		problems = append(problems, ctx.Err())
	}
	return errors.Join(problems...)
}

func (s *Service) materializeDefinition(ctx context.Context, store schedulerStore, definition domain.Automation, now time.Time) error {
	if !definition.Enabled || definition.NextRunAt.After(now) {
		return nil
	}
	// A schedule is a request for current work, not a replay of every missed
	// interval. Materialize only the newest due occurrence after downtime.
	last, err := latestOccurrence(definition.RRuleText, definition.Timezone, now)
	if err != nil {
		return err
	}
	if last.Before(definition.NextRunAt) {
		return errors.Errorf("latest occurrence precedes schedule cursor")
	}
	occurrence, err := NextOccurrence(definition.RRuleText, definition.Timezone, last)
	if err != nil {
		return err
	}
	runs := []domain.AutomationRun{{
		ID: domain.AutomationRunID("automation-run-" + s.newID()), AutomationID: definition.ID,
		ScheduledFor: last, Status: domain.AutomationRunPending,
		CreatedAt: now, UpdatedAt: now,
	}}
	_, err = store.MaterializeAutomationRuns(ctx, definition.ID, definition.NextRunAt, runs, last, occurrence, now)
	return err
}

func (s *Service) dispatch(ctx context.Context, store schedulerStore, run domain.AutomationRun, now time.Time) error {
	// The settings alone: a failed read here fails the run, so skip the run projections.
	definition, err := s.definition(ctx, run.AutomationID)
	if err != nil {
		message := runError(err)
		_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, message, now)
		return errors.Join(err, markErr)
	}
	if s.spawner == nil {
		err := errors.Errorf("session spawner is unavailable")
		_, releaseErr := store.ReleaseAutomationRun(context.WithoutCancel(ctx), run.ID, runError(err), now)
		return errors.Join(err, releaseErr)
	}
	prompt := definition.Prompt
	if run.Prompt != "" {
		prompt = run.Prompt
	}
	if id, ok, held, holdErr := s.lastRunSession(ctx, store, definition, now); holdErr != nil {
		_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, runError(holdErr), now)
		return errors.Join(holdErr, markErr)
	} else if held {
		_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, heldContinuedQueueMessage, now)
		return markErr
	} else if ok {
		turnID, state, sendErr := s.sendAutomationPrompt(ctx, id, prompt, string(run.ID), definition.DisplayName, definition.OwnerID)
		if sendErr != nil {
			_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, runError(sendErr), now)
			return errors.Join(sendErr, markErr)
		}
		if state == ports.MessageDeliveryAccepted && turnID != "" {
			if q, ok := store.(queueHoldReader); ok {
				turn, err := q.TurnByID(ctx, turnID)
				if err != nil {
					_, releaseErr := store.ReleaseAutomationRun(context.WithoutCancel(ctx), run.ID, runError(err), now)
					return errors.Join(err, releaseErr)
				}
				if turn.State == domain.TurnStateCancelled {
					_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, heldContinuedQueueMessage, now)
					return markErr
				}
			}
		}
		if state == ports.MessageDeliveryQueued && turnID != "" {
			if held, err := s.continuedSessionQueueHeld(ctx, store, id, now); err == nil && held {
				cancelled, cancelErr := s.cancelQueuedAutomationTurnIfHeld(context.WithoutCancel(ctx), store, id, turnID, now)
				if cancelErr == nil && cancelled {
					_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, heldContinuedQueueMessage, now)
					return markErr
				}
				if cancelErr != nil {
					_, markErr := store.MarkAutomationRunRunning(context.WithoutCancel(ctx), run.ID, id, now)
					return errors.Join(cancelErr, markErr)
				}
			}
		}
		_, err = store.MarkAutomationRunRunning(context.WithoutCancel(ctx), run.ID, id, now)
		return err
	}
	if definition.Kind == domain.KindOrchestrator {
		if err := s.closeLastRunOrchestrator(ctx, store, definition); err != nil {
			if run.Manual && ctx.Err() == nil {
				_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, runError(err), now)
				return errors.Join(err, markErr)
			}
			_, releaseErr := store.ReleaseAutomationRun(context.WithoutCancel(ctx), run.ID, runError(err), now)
			return errors.Join(err, releaseErr)
		}
	}
	session, _, _, spawnErr := s.spawner.Spawn(ctx, ports.SpawnConfig{
		ProjectID: definition.ProjectID, Kind: definition.Kind, Harness: definition.Harness,
		AgentConfig:    ports.AgentConfig{Model: definition.Model, Mode: definition.Mode, Effort: definition.Effort},
		EffortOverride: definition.Model != "" || definition.Effort != "",
		Prompt:         prompt, DisplayName: definition.DisplayName, DisplayNameExplicit: definition.DisplayName != "", AutomationRunID: &run.ID,
		AutomationID: definition.ID, ManualStart: run.Manual,
		AutomationOwnerID:   definition.OwnerID,
		AutomationOwnerName: definition.OwnerName,
	})
	if spawnErr != nil {
		var apiError *apierr.Error
		if session, ok, lookupErr := store.GetSessionByAutomationRunID(context.WithoutCancel(ctx), run.ID); lookupErr != nil {
			return errors.Join(spawnErr, lookupErr)
		} else if ok {
			if session.AutomationLaunchCompleted {
				_, markErr := store.MarkAutomationRunRunning(context.WithoutCancel(ctx), run.ID, session.ID, now)
				return errors.Join(spawnErr, markErr)
			}
			if !session.IsTerminated && !ownerChanged(definition, session) {
				_, killErr := s.spawner.RequestAutomationKill(context.WithoutCancel(ctx), session.ID, definition.OwnerID)
				if killErr != nil {
					return errors.Join(spawnErr, killErr)
				}
			}
			_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, runError(spawnErr), now)
			return errors.Join(spawnErr, markErr)
		}
		// A paused project fails this occurrence rather than re-queueing it: the
		// pause holds until a person starts a session or changes its settings.
		permanent := errors.As(spawnErr, &apiError) && (apiError.Kind == apierr.KindInvalid || apiError.Kind == apierr.KindNotFound || apiError.Code == "AUTO_SPAWN_PAUSED")
		// A Run now ends on its first launch error, which stays on the run: its
		// failures never count toward the automatic-start pause and it is never
		// superseded, so a retry would repeat every pass and hold back the
		// schedule. Only a scheduler that is stopping hands it back.
		if run.Manual && ctx.Err() == nil {
			permanent = true
		}
		if permanent {
			_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, runError(spawnErr), now)
			return errors.Join(spawnErr, markErr)
		}
		_, releaseErr := store.ReleaseAutomationRun(context.WithoutCancel(ctx), run.ID, runError(spawnErr), now)
		return errors.Join(spawnErr, releaseErr)
	}
	_, err = store.MarkAutomationRunRunning(context.WithoutCancel(ctx), run.ID, session.ID, now)
	return err
}

func (s *Service) lastRunSession(ctx context.Context, store schedulerStore, definition domain.Automation, now time.Time) (domain.SessionID, bool, bool, error) {
	if !definition.ContinueSession {
		return "", false, false, nil
	}
	id, found, err := store.LatestAutomationRunSessionID(ctx, definition.ID)
	if err != nil || !found {
		return "", false, false, nil
	}
	session, found, err := store.GetSession(ctx, id)
	if err != nil || !found {
		return "", false, false, nil
	}
	if keep, err := s.continuable(ctx, definition, session); err != nil || !keep || ownerChanged(definition, session) {
		return "", false, false, nil
	}
	if held, err := s.continuedSessionQueueHeld(ctx, store, id, now); err != nil {
		return "", false, false, err
	} else if held {
		return "", false, true, nil
	}
	if session.Activity.State == domain.ActivityExited {
		if err := s.spawner.ResumeAutomationAgent(ctx, id, definition.OwnerID); err != nil {
			s.logger.Warn("automation run starts a new session: resume failed", "automation", definition.ID, "session", id, "err", err)
			return "", false, false, nil
		}
	}
	return id, true, false, nil
}

type automationPromptStateSender interface {
	SendAutomationPromptState(context.Context, domain.SessionID, string, string, string, string) (string, ports.MessageDeliveryState, error)
}

func (s *Service) sendAutomationPrompt(ctx context.Context, id domain.SessionID, message, clientMessageID, automationName, ownerID string) (string, ports.MessageDeliveryState, error) {
	if sender, ok := s.spawner.(automationPromptStateSender); ok {
		return sender.SendAutomationPromptState(ctx, id, message, clientMessageID, automationName, ownerID)
	}
	return "", "", s.spawner.SendAutomationPrompt(ctx, id, message, clientMessageID, automationName, ownerID)
}

type queueHoldReader interface {
	ConversationForSession(context.Context, domain.SessionID) (domain.ConversationRecord, error)
	ConversationQueueHeld(context.Context, string, time.Time) (bool, error)
	ConversationQueueHeldByFailedTurn(context.Context, string) (bool, error)
	ListVisibleRunningTurnProviderIDs(context.Context, string) ([]string, error)
	NextQueuedTurn(context.Context, string) (domain.QueuedTurn, error)
	TurnByID(context.Context, string) (domain.ConversationTurn, error)
	CancelQueuedTurnIfQueueHeld(context.Context, string, string, time.Time) (bool, error)
}

func (s *Service) chatDrainPending(sessionID domain.SessionID) bool {
	checker, ok := s.spawner.(chatDrainPendingChecker)
	return ok && checker.ChatDrainPending(sessionID)
}

func (s *Service) continuedSessionQueueHeld(ctx context.Context, store schedulerStore, sessionID domain.SessionID, now time.Time) (bool, error) {
	if s.chatDrainPending(sessionID) {
		return false, nil
	}
	q, ok := store.(queueHoldReader)
	if !ok {
		return false, nil
	}
	conv, err := q.ConversationForSession(ctx, sessionID)
	if errors.Is(err, domain.ErrNoConversation) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	running, err := q.ListVisibleRunningTurnProviderIDs(ctx, conv.ID)
	if err != nil || len(running) > 0 {
		return false, err
	}
	if held, err := q.ConversationQueueHeld(ctx, conv.ID, now); err != nil || held {
		return held, err
	}
	if _, err := q.NextQueuedTurn(ctx, conv.ID); errors.Is(err, domain.ErrNoQueuedTurn) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	return q.ConversationQueueHeldByFailedTurn(ctx, conv.ID)
}

func (s *Service) cancelQueuedAutomationTurnIfHeld(ctx context.Context, store schedulerStore, sessionID domain.SessionID, turnID string, now time.Time) (bool, error) {
	q, ok := store.(queueHoldReader)
	if !ok {
		return false, errors.New("queue store unavailable")
	}
	cancel := func() (bool, error) {
		conv, err := q.ConversationForSession(ctx, sessionID)
		if err != nil {
			return false, err
		}
		return q.CancelQueuedTurnIfQueueHeld(ctx, conv.ID, turnID, now)
	}
	if fence, ok := s.spawner.(chatDrainFence); ok {
		return fence.WithChatDrainFence(sessionID, cancel)
	}
	if s.chatDrainPending(sessionID) {
		return false, nil
	}
	return cancel()
}

func (s *Service) closeLastRunOrchestrator(ctx context.Context, store schedulerStore, definition domain.Automation) error {
	sessionID, found, err := store.LatestAutomationRunSessionID(ctx, definition.ID)
	if err != nil || !found {
		return err
	}
	session, found, err := store.GetSession(ctx, sessionID)
	if err != nil || !found || session.IsTerminated || session.Kind != domain.KindOrchestrator || ownerChanged(definition, session) {
		return err
	}
	if session.Activity.State != domain.ActivityIdle && session.Activity.State != domain.ActivityExited {
		return nil
	}
	if _, err := s.spawner.RequestAutomationKill(ctx, sessionID, definition.OwnerID); err != nil {
		return errors.Errorf("close automation orchestrator %s: %w", sessionID, err)
	}
	return nil
}

func (s *Service) continuable(ctx context.Context, definition domain.Automation, session domain.SessionRecord) (bool, error) {
	if !definition.ContinueSession || session.IsTerminated || session.Kind != definition.Kind || domain.NormalizeSessionMode(session.Mode) != domain.SessionModeChat {
		return false, nil
	}
	harness := definition.Harness
	if harness == "" {
		project, ok, err := s.store.GetProject(ctx, string(definition.ProjectID))
		if err != nil || !ok {
			return false, err
		}
		harness = project.Config.Worker.Harness
		if definition.Kind == domain.KindOrchestrator {
			harness = project.Config.Orchestrator.Harness
		}
	}
	return harness == "" || session.Harness == harness, nil
}

// Reconcile repairs crash-interrupted claims, projects durable completion, and
// materializes a bounded startup catch-up. Dispatch begins in the observer's
// immediate Tick after reconciliation.
func (s *Service) Reconcile(ctx context.Context) error {
	store, err := s.schedulerStore()
	if err != nil {
		return err
	}
	now := s.clock().UTC()
	var problems []error
	if err := s.completeAndAdoptActive(ctx, store, now); err != nil {
		problems = append(problems, err)
	}
	due, err := store.ListDueAutomations(ctx, now, dueScanLimit)
	if err != nil {
		problems = append(problems, err)
	} else {
		for _, definition := range due {
			if err := s.materializeDefinition(ctx, store, definition, now); err != nil {
				problems = append(problems, err)
			}
		}
	}
	return errors.Join(problems...)
}

func ownerChanged(definition domain.Automation, session domain.SessionRecord) bool {
	return definition.OwnerID != "" && session.OwnerID != definition.OwnerID
}

func (s *Service) completeAndAdoptActive(ctx context.Context, store schedulerStore, now time.Time) error {
	runs, err := store.ListActiveAutomationRuns(ctx)
	if err != nil {
		return err
	}
	var problems []error
	for _, run := range runs {
		if run.Status == domain.AutomationRunSpawning {
			session, ok, lookupErr := store.GetSessionByAutomationRunID(ctx, run.ID)
			if lookupErr != nil {
				problems = append(problems, lookupErr)
			} else if ok && session.AutomationLaunchCompleted {
				_, lookupErr = store.MarkAutomationRunRunning(ctx, run.ID, session.ID, now)
				if lookupErr != nil {
					problems = append(problems, lookupErr)
				} else if session.IsTerminated {
					if _, lookupErr = store.CompleteAutomationRun(ctx, run.ID, now); lookupErr != nil {
						problems = append(problems, lookupErr)
					}
				}
			} else if ok && run.LeaseExpiresAt != nil && !run.LeaseExpiresAt.After(now) {
				if lookupErr = s.rollbackIncompleteLaunch(ctx, store, run, session, now); lookupErr != nil {
					problems = append(problems, lookupErr)
				}
			} else if !ok && run.LeaseExpiresAt != nil && !run.LeaseExpiresAt.After(now) {
				// The daemon died between claiming and session creation, and
				// startup reconciliation ran before the lease expired. Release
				// the claim so later occurrences are not blocked forever.
				if _, lookupErr = store.ReleaseAutomationRun(ctx, run.ID, "Recovered expired spawn claim", now); lookupErr != nil {
					problems = append(problems, lookupErr)
				}
			}
			continue
		}
		var session domain.SessionRecord
		var ok bool
		if run.SessionID != nil {
			session, ok, err = store.GetSession(ctx, *run.SessionID)
		} else {
			session, ok, err = store.GetSessionByAutomationRunID(ctx, run.ID)
		}
		if err != nil {
			problems = append(problems, err)
			continue
		}
		if !ok {
			_, failErr := store.FailAutomationRun(ctx, run.ID, "Linked session is missing", now)
			if failErr != nil {
				problems = append(problems, failErr)
			}
			continue
		}
		if run.SessionID == nil {
			if _, err := store.MarkAutomationRunRunning(ctx, run.ID, session.ID, now); err != nil {
				problems = append(problems, err)
			}
		}
		if !session.IsTerminated && run.Manual && session.Activity.State == domain.ActivityExited && s.spawner != nil && s.spawner.ResumeAfterQuitPending(session.ID) {
			continue
		}
		var definition domain.Automation
		var haveDefinition bool
		var keep bool
		var haveKeep bool
		if !session.IsTerminated && (session.Activity.State == domain.ActivityIdle || session.Activity.State == domain.ActivityExited) {
			var found bool
			definition, found, err = s.store.GetAutomation(ctx, run.AutomationID)
			if err != nil {
				problems = append(problems, err)
			} else if found {
				haveDefinition = true
				keep, err = s.continuable(ctx, definition, session)
				if err != nil {
					problems = append(problems, err)
				} else {
					haveKeep = true
				}
			}
			if haveDefinition && haveKeep {
				if session.Activity.State == domain.ActivityIdle && (session.Kind == domain.KindWorker || (run.Manual && keep)) {
					ready, readyErr := store.AutomationSessionReadyToComplete(ctx, session.ID, run.ID, keep, now)
					if readyErr != nil {
						problems = append(problems, readyErr)
						continue
					}
					if ready && (keep || ownerChanged(definition, session)) {
						if _, err := store.CompleteAutomationRun(ctx, run.ID, now); err != nil {
							problems = append(problems, err)
						}
						continue
					}
					if ready && s.spawner != nil {
						// Keep the active run's non-overlap fence until its controller
						// is closed. A failed kill must never release the next run.
						if _, err := s.spawner.RequestAutomationKill(ctx, session.ID, definition.OwnerID); err != nil {
							problems = append(problems, errors.Errorf("close finished automation session %s: %w", session.ID, err))
							continue
						}
						session.IsTerminated = true
					}
				}
				if !session.IsTerminated {
					failed, failErr := s.failRunOnTerminalTurn(ctx, store, run, session, keep, now)
					if failErr != nil {
						problems = append(problems, failErr)
						continue
					}
					if failed {
						continue
					}
				}
			} else if !(run.Manual && session.Kind == domain.KindWorker && session.Activity.State == domain.ActivityExited) {
				continue
			}
		}
		if session.IsTerminated {
			// An outcome recorded before an interrupted close still decides the run.
			if run.ErrorMessage != "" {
				_, err = store.FailAutomationRun(ctx, run.ID, run.ErrorMessage, now)
			} else {
				_, err = store.CompleteAutomationRun(ctx, run.ID, now)
			}
			if err != nil {
				problems = append(problems, err)
			}
			continue
		}
		if run.Manual && session.Activity.State == domain.ActivityExited {
			if err := s.failExitedManualRun(ctx, store, run, session, now); err != nil {
				problems = append(problems, err)
			}
			continue
		}
		if session.Activity.State != domain.ActivityIdle && session.Activity.State != domain.ActivityExited {
			continue
		}
		// Otherwise a run holds the slot only until a newer occurrence is due.
		// A worker without completion evidence keeps its session open. An idle
		// orchestrator may be waiting on its workers, so it is closed only now,
		// because the project's next orchestrator cannot start while it lives.
		if !haveDefinition || definition.LastRunAt == nil || !definition.LastRunAt.After(run.ScheduledFor) {
			continue
		}
		if session.Kind == domain.KindOrchestrator && s.spawner != nil {
			finished, err := store.AutomationSessionReadyToComplete(ctx, session.ID, run.ID, keep, now)
			if err != nil {
				problems = append(problems, err)
				continue
			}
			// Readiness needs a live, idle session, so record it before closing.
			// A later pass reads it if this one ends the session but not the run.
			failure := ""
			if !finished {
				failure = unfinishedRunMessage
			}
			if recorded, err := store.RecordAutomationRunOutcome(ctx, run.ID, failure, now); err != nil || !recorded {
				if err != nil {
					problems = append(problems, err)
				}
				continue
			}
			if !keep && !ownerChanged(definition, session) {
				if _, err := s.spawner.RequestAutomationKill(ctx, session.ID, definition.OwnerID); err != nil {
					problems = append(problems, errors.Errorf("close automation orchestrator %s: %w", session.ID, err))
					continue
				}
			}
			if finished {
				if _, err := store.CompleteAutomationRun(ctx, run.ID, now); err != nil {
					problems = append(problems, err)
				}
				continue
			}
		}
		if _, err := store.FailAutomationRun(ctx, run.ID, unfinishedRunMessage, now); err != nil {
			problems = append(problems, err)
		}
	}
	return errors.Join(problems...)
}

func (s *Service) failExitedManualRun(ctx context.Context, store schedulerStore, run domain.AutomationRun, session domain.SessionRecord, now time.Time) error {
	if session.Kind == domain.KindOrchestrator && s.spawner != nil {
		definition, found, err := s.store.GetAutomation(ctx, run.AutomationID)
		if err != nil || !found {
			return err
		}
		keep, err := s.continuable(ctx, definition, session)
		if err != nil {
			return err
		}
		if !keep && !ownerChanged(definition, session) {
			if recorded, err := store.RecordAutomationRunOutcome(ctx, run.ID, exitedBeforeDoneMessage, now); err != nil || !recorded {
				return err
			}
			if _, err := s.spawner.RequestAutomationKill(ctx, session.ID, definition.OwnerID); err != nil {
				return errors.Errorf("close automation orchestrator %s: %w", session.ID, err)
			}
		}
	}
	_, err := store.FailAutomationRun(ctx, run.ID, exitedBeforeDoneMessage, now)
	return err
}

func (s *Service) rollbackIncompleteLaunch(ctx context.Context, store schedulerStore, run domain.AutomationRun, session domain.SessionRecord, now time.Time) error {
	definition, found, err := s.store.GetAutomation(ctx, run.AutomationID)
	if err != nil || !found {
		return err
	}
	if ownerChanged(definition, session) {
		_, err = store.FailAutomationRun(ctx, run.ID, "Recovered incomplete session launch", now)
		return err
	}
	if s.spawner == nil {
		return errors.Errorf("cannot roll back incomplete automation session %s: session spawner is unavailable", session.ID)
	}
	if _, err := s.spawner.RequestAutomationKill(ctx, session.ID, definition.OwnerID); err != nil {
		return errors.Errorf("roll back incomplete automation session %s: %w", session.ID, err)
	}
	_, err = store.FailAutomationRun(ctx, run.ID, "Recovered incomplete session launch", now)
	return err
}

type chatDrainPendingChecker interface {
	ChatDrainPending(domain.SessionID) bool
}

type chatDrainFence interface {
	WithChatDrainFence(domain.SessionID, func() (bool, error)) (bool, error)
}

func (s *Service) failRunOnTerminalTurn(ctx context.Context, store schedulerStore, run domain.AutomationRun, session domain.SessionRecord, keep bool, now time.Time) (bool, error) {
	if session.IsTerminated || (session.Kind != domain.KindWorker && !keep) || domain.NormalizeSessionMode(session.Mode) != domain.SessionModeChat {
		return false, nil
	}
	if session.Activity.State != domain.ActivityIdle && session.Activity.State != domain.ActivityExited {
		return false, nil
	}
	if s.spawner != nil && s.spawner.ResumeAfterQuitPending(session.ID) {
		return false, nil
	}
	fail := func() (bool, error) {
		_, failed, err := store.FailAutomationRunIfTurnFailed(ctx, run.ID, session.ID, keep, now, formatTurnFailureMessage)
		return failed, err
	}
	if fence, ok := s.spawner.(chatDrainFence); ok {
		return fence.WithChatDrainFence(session.ID, fail)
	}
	if checker, ok := s.spawner.(chatDrainPendingChecker); ok && checker.ChatDrainPending(session.ID) {
		return false, nil
	}
	return fail()
}

func runError(err error) string {
	return truncateRunError(err.Error())
}

func truncateRunError(raw string) string {
	message := strings.Join(strings.Fields(raw), " ")
	if len(message) <= maxRunErrorBytes {
		return message
	}
	cut := maxRunErrorBytes
	for cut > 0 && !utf8.RuneStart(message[cut]) {
		cut--
	}
	return message[:cut]
}

func formatTurnFailureMessage(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return failedTurnMessage
	}
	withoutPrefix := strings.TrimSpace(acpErrorPrefix.ReplaceAllString(trimmed, ""))
	if obj, end, ok := leadingJSONObject(withoutPrefix); ok {
		summary := jsonErrorSummary(obj)
		if summary == "" {
			trailing := strings.TrimPrefix(strings.TrimSpace(withoutPrefix[end:]), ":")
			var lines []string
			for _, line := range strings.Split(trailing, "\n") {
				line = strings.TrimSpace(line)
				if line != "" && !nodeRuntimeNoise.MatchString(line) {
					lines = append(lines, line)
				}
			}
			summary = strings.TrimSpace(strings.TrimSuffix(strings.Join(lines, " "), ":"))
		}
		if summary != "" {
			return truncateRunError(summary)
		}
	}
	return truncateRunError(trimmed)
}

func leadingJSONObject(text string) (map[string]any, int, bool) {
	if !strings.HasPrefix(text, "{") {
		return nil, 0, false
	}
	decoder := json.NewDecoder(strings.NewReader(text))
	var obj map[string]any
	if err := decoder.Decode(&obj); err != nil || obj == nil {
		return nil, 0, false
	}
	return obj, int(decoder.InputOffset()), true
}

func jsonErrorSummary(obj map[string]any) string {
	summary := trimmedStringField(obj, "message")
	if rest, ok := strings.CutPrefix(summary, "Internal error:"); ok {
		summary = strings.TrimSpace(rest)
	} else if summary == "Internal error" || summary == "Request failed" {
		summary = ""
	}
	if summary != "" {
		return summary
	}
	if data, ok := obj["data"].(map[string]any); ok {
		if value := errorFieldsSummary(data); value != "" {
			return value
		}
		if providerData, ok := data["providerData"].(map[string]any); ok {
			if value := errorFieldsSummary(providerData); value != "" {
				return value
			}
		}
	}
	if value := trimmedStringField(obj, "error"); value != "" {
		return value
	}
	if nested, ok := obj["error"].(map[string]any); ok {
		return errorFieldsSummary(nested)
	}
	return ""
}

func errorFieldsSummary(obj map[string]any) string {
	for _, key := range []string{"details", "message", "error"} {
		if value := trimmedStringField(obj, key); value != "" {
			return value
		}
	}
	return ""
}

func trimmedStringField(obj map[string]any, key string) string {
	value, _ := obj[key].(string)
	return strings.TrimSpace(value)
}
