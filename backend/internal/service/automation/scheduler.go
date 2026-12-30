package automation

import (
	"context"
	"maps"
	"strings"
	"sync"
	"time"

	"github.com/rivo/uniseg"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

var errOrchestratorMoved = errors.New("Waiting for the project orchestrator to close or return to the original account")

const (
	dueScanLimit      = 100
	dispatchScanLimit = 100
	spawnLease        = 2 * time.Minute
	maxRunErrorBytes  = 512
	// Launches run beside the scheduler pass, so one that hangs holds one slot.
	maxConcurrentLaunches = 4
	// Matches the base budget of an API spawn; Setup steps extend both.
	launchBudget = 2 * time.Minute
	// How often a claimed run waiting for a launch slot looks for a pause.
	pausedClaimInterval = 5 * time.Second

	unfinishedRunMessage = "Did not finish before the next scheduled run"
)

var errPausedBeforeLaunch = errors.New("paused before launch")

// SessionSpawner is the existing user-facing session launch boundary.
type SessionSpawner interface {
	Spawn(context.Context, ports.SpawnConfig) (domain.Session, int, int, error)
	// RequestAutomationKill returns once the controller is closed and termination is
	// durable. Untimed cleanup commands continue on background workers, which
	// hold the session's operation guard, so Tick and Reconcile never wait on them.
	// The scheduler has no blocking Kill, so no close path can wait on cleanup.
	RequestAutomationKill(context.Context, domain.SessionID, string) (sessionmanager.KillResult, error)
	ResumeAutomationAgent(context.Context, domain.SessionID, string) error
	// SetAutomationModel moves an open chat to the definition's model for the turn
	// clientMessageID will start. It changes nothing once that turn was delivered.
	SetAutomationModel(ctx context.Context, id domain.SessionID, model, effort, clientMessageID, ownerID string) error
	SendAutomationPrompt(ctx context.Context, id domain.SessionID, message, clientMessageID, automationName, ownerID string) error
}

// schedulerStore is deliberately separate from CRUD Store so focused CRUD
// tests and alternate read adapters need not implement daemon-only operations.
type schedulerStore interface {
	WaitForAutomationLogin(context.Context, domain.AutomationRunID, string, time.Time) error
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
	ReleaseAutomationRun(context.Context, domain.AutomationRunID, string, time.Time) (bool, error)
}

func (s *Service) schedulerStore() (schedulerStore, error) {
	store, ok := s.store.(schedulerStore)
	if !ok {
		return nil, errors.Errorf("automation scheduler storage is unavailable")
	}
	return store, nil
}

// StartTick performs one bounded materialization, lifecycle projection, and
// claim pass, then launches the claimed runs without waiting for them. One bad
// definition is joined into the returned diagnostic but does not prevent other
// definitions from progressing. wait blocks until the launches this pass started
// have settled and returns their errors; it is never nil. Passes must not overlap.
func (s *Service) StartTick(ctx context.Context, at time.Time) (wait func() error, err error) {
	store, err := s.schedulerStore()
	if err != nil {
		return func() error { return nil }, err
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
	// Claims are oldest first, so claiming only what can launch now would let runs
	// that keep being released hold back every newer one.
	claims := make([]domain.AutomationRun, 0)
	for free := dispatchScanLimit - len(s.launchingRuns()); len(claims) < free && ctx.Err() == nil; {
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
	var launches sync.WaitGroup
	launchErrs := make([]error, len(claims))
	for i, run := range claims {
		s.markLaunching(run.ID, 1)
		launches.Go(func() {
			defer sentryobs.RecoverBackground()
			err := s.dispatchWhenFree(ctx, store, run, now)
			s.markLaunching(run.ID, -1)
			if errors.Is(err, errOrchestratorMoved) {
				return
			}
			if err != nil {
				launchErrs[i] = errors.Errorf("automation run %s: %w", run.ID, err)
				return
			}
			s.wake()
		})
	}
	if ctx.Err() != nil {
		problems = append(problems, ctx.Err())
	}
	return func() error {
		launches.Wait()
		return errors.Join(launchErrs...)
	}, errors.Join(problems...)
}

func (s *Service) dispatchWhenFree(ctx context.Context, store schedulerStore, run domain.AutomationRun, now time.Time) error {
	holdsSlot := false
	for !holdsSlot && ctx.Err() == nil {
		select {
		case s.launchSlots <- struct{}{}:
			holdsSlot = true
		case <-ctx.Done():
		case <-time.After(pausedClaimInterval):
			if err := s.admitLaunch(ctx, run); errors.Is(err, errPausedBeforeLaunch) {
				return releaseRefusedRun(ctx, store, run, err, now)
			}
		}
	}
	if holdsSlot {
		defer func() { <-s.launchSlots }()
	}
	if err := ctx.Err(); err != nil {
		_, releaseErr := store.ReleaseAutomationRun(context.WithoutCancel(ctx), run.ID, "Scheduler stopped before launch", now)
		return errors.Join(err, releaseErr)
	}
	return s.dispatch(ctx, store, run, now)
}

// admitLaunch refuses a scheduled run whose automation was paused after the claim.
func (s *Service) admitLaunch(ctx context.Context, run domain.AutomationRun) error {
	if run.Manual {
		return nil
	}
	definition, err := s.definition(ctx, run.AutomationID)
	if err == nil && !definition.Enabled {
		err = errPausedBeforeLaunch
	}
	return err
}

// releaseRefusedRun returns a run to pending. A pause is not reported as an error.
func releaseRefusedRun(ctx context.Context, store schedulerStore, run domain.AutomationRun, refusal error, now time.Time) error {
	_, err := store.ReleaseAutomationRun(context.WithoutCancel(ctx), run.ID, runError(refusal), now)
	if errors.Is(refusal, errPausedBeforeLaunch) {
		return err
	}
	return errors.Join(refusal, err)
}

// markLaunching counts attempts, because a released run can be claimed again
// before the attempt that released it has cleared its own mark.
func (s *Service) markLaunching(id domain.AutomationRunID, change int) {
	s.launchMu.Lock()
	defer s.launchMu.Unlock()
	s.launching[id] += change
	if s.launching[id] == 0 {
		delete(s.launching, id)
	}
}

func (s *Service) launchingRuns() map[domain.AutomationRunID]int {
	s.launchMu.Lock()
	defer s.launchMu.Unlock()
	return maps.Clone(s.launching)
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
	if !definition.Enabled && !run.Manual {
		return releaseRefusedRun(ctx, store, run, errPausedBeforeLaunch, now)
	}
	launchCtx, timedOut, release := ports.NewSpawnRequestContext(ctx, launchBudget)
	defer release()
	prompt := definition.Prompt
	if run.Prompt != "" {
		prompt = run.Prompt
	}
	previous, reuse := s.lastRunSession(launchCtx, store, definition)
	id := previous.ID
	accountID := run.LoginAccountID
	park := func() error { return store.WaitForAutomationLogin(context.WithoutCancel(ctx), run.ID, accountID, now) }
	accountMoved := false
	if reuse && s.login != nil {
		var waiting bool
		accountID, waiting = s.login(launchCtx, id, previous.Harness, run.LoginAccountID)
		accountMoved = run.LoginAccountID != "" && run.LoginAccountID != accountID
		if accountMoved {
			reuse = false
		} else if waiting && accountID != "" {
			return park()
		}
	}
	if reuse && previous.Activity.State == domain.ActivityExited {
		if err := s.spawner.ResumeAutomationAgent(launchCtx, id, definition.OwnerID); err != nil {
			if accountID != "" && loginRequired(err) {
				return park()
			}
			s.logger.Warn("automation run starts a new session: resume failed", "automation", definition.ID, "session", id, "err", err)
			reuse = false
		}
	}
	if reuse && definition.Model != "" {
		if err := s.spawner.SetAutomationModel(launchCtx, id, definition.Model, definition.Effort, string(run.ID), definition.OwnerID); err != nil {
			if accountID != "" && loginRequired(err) {
				return park()
			}
			s.logger.Warn("automation run starts a new session: model change failed", "automation", definition.ID, "session", id, "err", err)
			reuse = false
		}
	}
	if reuse {
		if err := s.admitLaunch(ctx, run); err != nil {
			return releaseRefusedRun(ctx, store, run, err, now)
		}
		if err := s.spawner.SendAutomationPrompt(launchCtx, id, prompt, string(run.ID), definition.DisplayName, definition.OwnerID); err != nil {
			if accountID != "" && loginRequired(err) {
				return park()
			}
			_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, runError(err), now)
			return errors.Join(err, markErr)
		}
		_, err = store.MarkAutomationRunRunning(context.WithoutCancel(ctx), run.ID, id, now)
		return err
	}
	if s.login != nil {
		harness := definition.Harness
		if harness == "" {
			if project, ok, err := s.store.GetProject(launchCtx, string(definition.ProjectID)); err == nil && ok {
				harness = project.Config.Worker.Harness
				if definition.Kind == domain.KindOrchestrator {
					harness = project.Config.Orchestrator.Harness
				}
			}
		}
		var waiting bool
		accountID, waiting = s.login(launchCtx, "", harness, run.LoginAccountID)
		if waiting && accountID != "" {
			return park()
		}
	}
	if definition.Kind == domain.KindOrchestrator {
		if accountMoved {
			_, err := store.ReleaseAutomationRun(context.WithoutCancel(ctx), run.ID, errOrchestratorMoved.Error(), now)
			if err != nil {
				return err
			}
			return errOrchestratorMoved
		}
		if err := s.closeLastRunOrchestrator(launchCtx, store, definition); err != nil {
			if (run.Manual || timedOut()) && ctx.Err() == nil {
				_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, runError(err), now)
				return errors.Join(err, markErr)
			}
			_, releaseErr := store.ReleaseAutomationRun(context.WithoutCancel(ctx), run.ID, runError(err), now)
			return errors.Join(err, releaseErr)
		}
	}
	session, _, _, spawnErr := s.spawner.Spawn(launchCtx, ports.SpawnConfig{
		ProjectID: definition.ProjectID, Kind: definition.Kind, Harness: definition.Harness, AgentAccountID: accountID,
		AgentConfig:    ports.AgentConfig{Model: definition.Model, Mode: definition.Mode, Effort: definition.Effort},
		EffortOverride: definition.Model != "" || definition.Effort != "",
		Prompt:         prompt, DisplayName: definition.DisplayName, DisplayNameExplicit: definition.DisplayName != "", AutomationRunID: &run.ID,
		AutomationID: definition.ID, ManualStart: run.Manual,
		Admit:               func(ctx context.Context) error { return s.admitLaunch(ctx, run) },
		AutomationOwnerID:   definition.OwnerID,
		AutomationOwnerName: definition.OwnerName,
	})
	if errors.Is(spawnErr, errPausedBeforeLaunch) {
		return releaseRefusedRun(ctx, store, run, spawnErr, now)
	}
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
			if !ownerChanged(definition, session) && accountID != "" && loginRequired(spawnErr) {
				return park()
			}
			_, markErr := store.FailAutomationRun(context.WithoutCancel(ctx), run.ID, runError(spawnErr), now)
			return errors.Join(spawnErr, markErr)
		}
		if accountID != "" && loginRequired(spawnErr) {
			return park()
		}
		// A paused project fails this occurrence rather than re-queueing it: the
		// pause holds until a person starts a session or changes its settings.
		permanent := errors.As(spawnErr, &apiError) && (apiError.Kind == apierr.KindInvalid || apiError.Kind == apierr.KindNotFound || apiError.Code == "AUTO_SPAWN_PAUSED")
		// A Run now ends on its first launch error, which stays on the run: its
		// failures never count toward the automatic-start pause and it is never
		// superseded, so a retry would repeat every pass and hold back the
		// schedule. A launch that ran out of time would likely hang again, so it
		// ends too. Only a scheduler that is stopping hands either back.
		// An extended budget ends the spawn just before timedOut reports it.
		spawnTimedOut := timedOut() || (apiError != nil && apiError.Code == "SPAWN_TIMEOUT")
		if (run.Manual || spawnTimedOut) && ctx.Err() == nil {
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

func loginRequired(err error) bool {
	var apiError *apierr.Error
	if errors.As(err, &apiError) {
		switch apiError.Code {
		case "AGENT_AUTH_REQUIRED", "CHAT_AUTH_REQUIRED", "AGENT_ACCOUNT_SIGNED_OUT", "AGENT_ACCOUNT_DEFAULT_UNUSABLE":
			return true
		}
	}
	return ports.NeedsAgentLogin(err)
}

func (s *Service) lastRunSession(ctx context.Context, store schedulerStore, definition domain.Automation) (domain.SessionRecord, bool) {
	if !definition.ContinueSession {
		return domain.SessionRecord{}, false
	}
	id, found, err := store.LatestAutomationRunSessionID(ctx, definition.ID)
	if err != nil || !found {
		return domain.SessionRecord{}, false
	}
	session, found, err := store.GetSession(ctx, id)
	if err != nil || !found {
		return domain.SessionRecord{}, false
	}
	if keep, err := s.continuable(ctx, definition, session); err != nil || !keep || ownerChanged(definition, session) {
		return domain.SessionRecord{}, false
	}
	return session, true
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
	// Read before the runs, so a launch that settles in between is only left
	// for the next pass and never recovered from a stale row.
	launching := s.launchingRuns()
	runs, err := store.ListActiveAutomationRuns(ctx)
	if err != nil {
		return err
	}
	var problems []error
	for _, run := range runs {
		if run.Status == domain.AutomationRunPending || launching[run.ID] > 0 {
			continue
		}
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
		if !session.IsTerminated && (session.Kind == domain.KindWorker || run.Manual) && session.Activity.State == domain.ActivityIdle {
			definition, found, err := s.store.GetAutomation(ctx, run.AutomationID)
			if err != nil {
				problems = append(problems, err)
				continue
			}
			if !found {
				continue
			}
			keep, err := s.continuable(ctx, definition, session)
			if err != nil {
				problems = append(problems, err)
				continue
			}
			if session.Kind == domain.KindWorker || keep {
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
		definition, found, err := s.store.GetAutomation(ctx, run.AutomationID)
		if err != nil {
			problems = append(problems, err)
			continue
		}
		if !found || definition.LastRunAt == nil || !definition.LastRunAt.After(run.ScheduledFor) {
			continue
		}
		if session.Kind == domain.KindOrchestrator && s.spawner != nil {
			keep, err := s.continuable(ctx, definition, session)
			if err != nil {
				problems = append(problems, err)
				continue
			}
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

func runError(err error) string {
	message := strings.Join(strings.Fields(err.Error()), " ")
	if len(message) > maxRunErrorBytes {
		graphemes := uniseg.NewGraphemes(message)
		for graphemes.Next() {
			start, end := graphemes.Positions()
			if end > maxRunErrorBytes {
				return message[:start]
			}
		}
	}
	return message
}
