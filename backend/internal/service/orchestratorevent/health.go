package orchestratorevent

import (
	"context"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// Health loop timing.
const (
	HealthInterval = time.Minute
	// SilentStopAfter is how long a turn must be over, and the user quiet, before a stop counts as silent.
	SilentStopAfter = 10 * time.Minute
)

// HealthStore is what the health loop reads, with no model or network call.
type HealthStore interface {
	ListProjects(ctx context.Context) ([]domain.ProjectRecord, error)
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
	ListWorkerTurns(ctx context.Context) (map[domain.SessionID]domain.WorkerTurn, error)
	CreateReport(ctx context.Context, rec domain.ReportRecord) (domain.ReportRecord, error)
	GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
	ListPendingReportsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReportRecord, error)
	ListDueOrchestratorTimers(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error)
	ListTimedOutOrchestratorWatches(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error)
	NextFollowUpDueAt(ctx context.Context) (time.Time, bool, error)
	CloseOrchestratorFollowUp(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error)
	FireOrchestratorFollowUp(ctx context.Context, id, reportID string, at time.Time) (bool, error)
	ListRideAlongReportsCreatedBefore(ctx context.Context, cutoff time.Time) ([]domain.ReportRecord, error)
	RetireFilteredReport(ctx context.Context, id string, decision domain.ReportFilterDecision, reason string, at time.Time) (bool, error)
	ListWaitingDoneReports(ctx context.Context) ([]domain.ReportRecord, error)
	ListOrchestratorFollowUps(ctx context.Context, projectID domain.ProjectID) ([]domain.OrchestratorFollowUp, error)
	ListReportsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReportRecord, error)
	HoldPendingProjectReports(ctx context.Context, projectID domain.ProjectID) (int, error)
	ListHeldReports(ctx context.Context) ([]domain.ReportRecord, error)
	ListReportIDsByProjectSince(ctx context.Context, projectID domain.ProjectID, since time.Time) ([]string, error)
	ListOrchestratorRoutineRuns(ctx context.Context) ([]domain.OrchestratorRoutineRun, error)
	PutOrchestratorRoutineRun(ctx context.Context, run domain.OrchestratorRoutineRun) error
	PushReportToDigest(ctx context.Context, item domain.OrchestratorDigestItem) (bool, error)
	CreateOrchestratorDigestItem(ctx context.Context, item domain.OrchestratorDigestItem) (bool, error)
	ListOpenUserFollowUps(ctx context.Context) ([]domain.OrchestratorFollowUp, error)
	CloseOrchestratorFollowUpAttempt(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error)
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
}

// TickHook runs on every V2 health pass after the regular checks, such as the wake outcome sweep and report retention.
type TickHook interface {
	HealthTick(ctx context.Context, projects []domain.ProjectRecord, sessions []domain.SessionRecord, now time.Time) error
}

// HealthLoop turns silent stops, idle projects, due follow-ups, due routines and unpauses into events for the filter.
type HealthLoop struct {
	store  HealthStore
	handle func(context.Context, domain.OrchestratorEvent) error
	mode   func(context.Context) domain.OrchestratorMode
	now    func() time.Time
	loc    *time.Location
	logger *slog.Logger
	// wasPaused holds projects seen paused whose unpause wake has not gone out.
	wasPaused map[domain.ProjectID]bool
	poke      chan struct{}
	workers   RoutineWorkers
	// told holds, per routine worker, the waiting spell the orchestrator was woken for.
	told  map[domain.SessionID]time.Time
	hooks []TickHook
	// anyModeHooks run on every pass in V1 and V2, after hooks.
	anyModeHooks []TickHook
	// digest delivers a project's waiting digest before a routine that is a brief runs.
	digest func(ctx context.Context, projectID domain.ProjectID, why string) error
}

// AddTickHook runs hook on every V2 pass. Set it before Start.
func (h *HealthLoop) AddTickHook(hook TickHook) {
	h.hooks = append(h.hooks, hook)
}

// AddAnyModeTickHook runs hook on every pass in V1 and V2; in V2 it runs after the AddTickHook hooks. Set it before Start.
func (h *HealthLoop) AddAnyModeTickHook(hook TickHook) {
	h.anyModeHooks = append(h.anyModeHooks, hook)
}

// SetDigestDelivery lets a routine marked deliversDigest send the waiting digest. Set it before Start.
func (h *HealthLoop) SetDigestDelivery(deliver func(ctx context.Context, projectID domain.ProjectID, why string) error) {
	h.digest = deliver
}

// NewHealthLoop constructs a HealthLoop. now defaults to time.Now; logger to slog.Default.
func NewHealthLoop(store HealthStore, handle func(context.Context, domain.OrchestratorEvent) error, mode func(context.Context) domain.OrchestratorMode, now func() time.Time, logger *slog.Logger) *HealthLoop {
	if now == nil {
		now = time.Now
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &HealthLoop{store: store, handle: handle, mode: mode, now: now, loc: time.Local, logger: logger, wasPaused: map[domain.ProjectID]bool{}, poke: make(chan struct{}, 1), told: map[domain.SessionID]time.Time{}}
}

// SetLocation sets the time zone routine schedules are read in; the default is the machine's.
func (h *HealthLoop) SetLocation(loc *time.Location) {
	if loc != nil {
		h.loc = loc
	}
}

// Start runs a tick every HealthInterval until ctx ends, and returns its completion signal.
func (h *HealthLoop) Start(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			if err := h.Tick(ctx); err != nil && ctx.Err() == nil {
				h.logger.Warn("orchestrator health loop", "error", err)
			}
			timer := time.NewTimer(h.NextWait(ctx))
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			case <-h.poke:
				timer.Stop()
			}
		}
	}()
	return done
}

// Poke makes the loop look again now, such as after a follow-up was set.
func (h *HealthLoop) Poke() {
	select {
	case h.poke <- struct{}{}:
	default:
	}
}

// overdueHookWait is the pause before a hook that is already due, so one that keeps failing does not spin.
const overdueHookWait = time.Second

// NextWait is how long until the next pass: HealthInterval, or sooner when the next follow-up is due, its gather window ends, or a hook is due.
func (h *HealthLoop) NextWait(ctx context.Context) time.Duration {
	next, now := HealthInterval, h.now()
	for _, hook := range append(slices.Clip(h.hooks), h.anyModeHooks...) {
		if timed, ok := hook.(interface{ NextDue() time.Time }); ok {
			if due := timed.NextDue(); !due.IsZero() {
				next = min(next, max(due.Sub(now), overdueHookWait))
			}
		}
	}
	due, ok, err := h.store.NextFollowUpDueAt(ctx)
	if err != nil || !ok {
		return next
	}
	for _, at := range []time.Time{due, due.Add(domain.WakeGatherWindow)} {
		if wait := at.Sub(now); wait > 0 {
			return min(wait, next)
		}
	}
	return next
}

type tickState struct {
	now          time.Time
	projects     []domain.ProjectRecord
	sessions     []domain.SessionRecord
	orchestrated map[domain.ProjectID]bool
	// inTurn holds projects whose orchestrator is working now, so a due follow-up need not wait the gather window.
	inTurn map[domain.ProjectID]bool
	paused map[domain.ProjectID]bool
	// skip holds projects the regular checks leave alone this tick: paused, or given their unpause wake.
	skip map[domain.ProjectID]bool
	runs map[string]domain.OrchestratorRoutineRun
}

func (t *tickState) project(id domain.ProjectID) (domain.ProjectRecord, bool) {
	for _, p := range t.projects {
		if domain.ProjectID(p.ID) == id {
			return p, true
		}
	}
	return domain.ProjectRecord{}, false
}

// Tick runs one pass of the health checks.
func (h *HealthLoop) Tick(ctx context.Context) error {
	now := h.now().UTC()
	v2 := h.mode != nil && h.mode(ctx).WithDefault() == domain.OrchestratorModeV2
	projects, err := h.store.ListProjects(ctx)
	if err != nil {
		return err
	}
	paused := map[domain.ProjectID]bool{}
	for _, p := range projects {
		if v2 && p.Config.Paused {
			paused[domain.ProjectID(p.ID)] = true
		}
	}
	if !v2 {
		errs := []error{h.sweepRideAlong(ctx, paused, now)}
		for _, hook := range h.anyModeHooks {
			errs = append(errs, hook.HealthTick(ctx, projects, nil, now))
		}
		return errors.Join(errs...)
	}
	sessions, err := h.store.ListAllSessions(ctx)
	if err != nil {
		return err
	}
	runs, err := h.routineRuns(ctx)
	if err != nil {
		return err
	}
	t := &tickState{now: now, projects: projects, sessions: sessions, orchestrated: map[domain.ProjectID]bool{}, inTurn: map[domain.ProjectID]bool{}, paused: paused, skip: map[domain.ProjectID]bool{}, runs: runs}
	for _, rec := range sessions {
		if rec.Kind == domain.KindOrchestrator && !rec.IsTerminated && rec.Activity.State != domain.ActivityExited {
			t.orchestrated[rec.ProjectID] = true
			t.inTurn[rec.ProjectID] = t.inTurn[rec.ProjectID] || rec.Activity.State != domain.ActivityIdle
		}
	}
	for id := range paused {
		h.wasPaused[id] = true
		t.skip[id] = true
	}
	silentErr := h.checkSilentStops(ctx, t)
	unpauseErr := h.unpause(ctx, t)
	keep := maps.Clone(t.skip)
	for id := range h.wasPaused {
		keep[id] = true
	}
	errs := []error{silentErr, unpauseErr, h.sweepRideAlong(ctx, keep, now), h.fireDeliveredPausedWatches(ctx, t), h.exhaustUserFollowUps(ctx, t), h.fireTimers(ctx, t), h.checkWorkersIdle(ctx, t), h.pushStaleDone(ctx, t), h.runRoutines(ctx, t), h.checkRoutineWorkers(ctx, t)}
	for _, hook := range append(slices.Clip(h.hooks), h.anyModeHooks...) {
		errs = append(errs, hook.HealthTick(ctx, projects, sessions, now))
	}
	return errors.Join(errs...)
}

// pushStaleDone sends each ride-along done report no wake picked up within domain.DigestDoneMaxAge to the digest, so it is never lost.
func (h *HealthLoop) pushStaleDone(ctx context.Context, t *tickState) error {
	waiting, err := h.store.ListWaitingDoneReports(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, rec := range waiting {
		project, ok := t.project(rec.ProjectID)
		if !ok || t.skip[rec.ProjectID] || rec.FilterReason == domain.ReportHeldPaused || rec.FilterReason == domain.ReportReasonUserStarted || rec.TargetSessionID != "" {
			continue
		}
		if !project.Config.Digest.Enabled {
			continue
		}
		if t.now.Sub(rec.CreatedAt) < domain.DigestDoneMaxAge {
			continue
		}
		item := domain.OrchestratorDigestItem{
			ID: newDigestID(), ProjectID: rec.ProjectID, ReportID: rec.ID, CreatedAt: t.now,
			Text: h.workerName(ctx, rec.SessionID) + " finished" + noteSuffix(rec.Note, rec.Message),
		}
		// The report keeps riding along: the user hears of it now, the orchestrator on its next wake.
		pushed, err := h.store.PushReportToDigest(ctx, item)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if pushed {
			h.logger.Warn("orchestrator done report waited past the digest age; sent to the digest", "reportID", rec.ID, "projectID", rec.ProjectID, "age", t.now.Sub(rec.CreatedAt).Round(time.Second).String())
		}
	}
	return errors.Join(errs...)
}

// exhaustUserFollowUps moves each nudge that has used its attempts to the digest instead of waking again.
func (h *HealthLoop) exhaustUserFollowUps(ctx context.Context, t *tickState) error {
	open, err := h.store.ListOpenUserFollowUps(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, fu := range open {
		if !UserFollowUpExhausted(fu) || fu.DueAt.After(t.now) || t.skip[fu.ProjectID] {
			continue
		}
		closed, err := h.store.CloseOrchestratorFollowUpAttempt(ctx, fu.ID, domain.FollowUpTimedOut, t.now)
		if err != nil || !closed {
			errs = append(errs, err)
			continue
		}
		if project, ok := t.project(fu.ProjectID); !ok || !project.Config.Digest.Enabled {
			continue
		}
		_, err = h.store.CreateOrchestratorDigestItem(ctx, domain.OrchestratorDigestItem{
			ID: newDigestID(), ProjectID: fu.ProjectID, FollowUpID: fu.ID, CreatedAt: t.now,
			Text: "Still waiting on you: " + fu.Instruction,
		})
		errs = append(errs, err)
	}
	return errors.Join(errs...)
}

func (h *HealthLoop) workerName(ctx context.Context, id domain.SessionID) string {
	rec, ok, err := h.store.GetSession(ctx, id)
	if err == nil && ok && strings.TrimSpace(rec.DisplayName) != "" {
		return strings.TrimSpace(rec.DisplayName)
	}
	return string(id)
}

func noteSuffix(note, message string) string {
	text := strings.TrimSpace(note)
	if text == "" {
		text = strings.TrimSpace(message)
	}
	if text == "" {
		return "."
	}
	if i := strings.IndexByte(text, '\n'); i >= 0 {
		text = text[:i]
	}
	return ": " + text
}

func newDigestID() string {
	return "dg_" + newDigestKey()
}

func newDigestKey() string {
	return strings.ReplaceAll(uuid.NewString(), "-", "")[:16]
}

// sweepRideAlong retires checkpoints, waiting and silent reports no wake picked up within a day, except in projects in keep. A done is never retired.
func (h *HealthLoop) sweepRideAlong(ctx context.Context, keep map[domain.ProjectID]bool, now time.Time) error {
	reports, err := h.store.ListRideAlongReportsCreatedBefore(ctx, now.Add(-RideAlongLimit))
	if err != nil {
		return err
	}
	for _, rec := range reports {
		if keep[rec.ProjectID] {
			continue
		}
		if _, err := h.store.RetireFilteredReport(ctx, rec.ID, domain.ReportFilterHold, "no wake picked it up within a day", now); err != nil {
			return err
		}
	}
	return nil
}

// checkSilentStops reports each turn that ended mid-task without a report; the silent report itself ends the match.
// In a paused project the filter holds the report like any other.
func (h *HealthLoop) checkSilentStops(ctx context.Context, t *tickState) error {
	turns, err := h.store.ListWorkerTurns(ctx)
	if err != nil {
		return err
	}
	var errs []error
	for _, rec := range t.sessions {
		turn, ok := turns[rec.ID]
		if !ok || !idleAfterTurn(rec, turn, t.orchestrated) {
			continue
		}
		latest, found, err := h.latestOwnReport(ctx, rec.ID)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		mode := domain.SilentWorkersLog
		if project, found := t.project(rec.ProjectID); found {
			mode = project.Config.SilentWorkers.WithDefault()
		}
		// A silent report the filter never decided on failed to filter: replay it, even
		// after a later background turn, before anything else is judged.
		if found && latest.State == domain.ReportSilent && latest.DeliveryState == domain.ReportPending && latest.FilterDecision == "" {
			if err := h.handleReport(ctx, latest); err != nil {
				errs = append(errs, errors.Errorf("worker %s silent stop: %w", rec.ID, err))
			}
			continue
		}
		// Nobody waits for a quiet note on a task the user started, and one would hide its last real report.
		if rec.StartedByUser {
			awaited, err := h.followedUp(ctx, rec)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			if !awaited {
				continue
			}
		}
		if found && !latest.CreatedAt.Before(turn.StartedAt) {
			// A wait that named its length and is still quiet past it gets one note,
			// on its own clock rather than after the silent-stop grace.
			if until := latest.WaitingUntil(); mode != domain.SilentWorkersOff && !until.IsZero() && !t.now.Before(until) {
				if err := h.reportOverdueWait(ctx, rec, latest, t.now); err != nil {
					errs = append(errs, errors.Errorf("worker %s overdue wait: %w", rec.ID, err))
				}
			}
			continue
		}
		if !pastSilentGrace(rec, turn, t.now) || mode == domain.SilentWorkersOff || sameIdleStretch(rec, latest, found) {
			continue
		}
		if err := h.reportSilentStop(ctx, rec, turn, t.now); err != nil {
			errs = append(errs, errors.Errorf("worker %s silent stop: %w", rec.ID, err))
		}
	}
	return errors.Join(errs...)
}

// latestOwnReport is the newest report a worker made itself, not one Orchestrator filed for a question in its chat.
func (h *HealthLoop) latestOwnReport(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error) {
	latest, found, err := h.store.GetLatestReportBySession(ctx, id)
	if err != nil || !found || !isQuestionReport(latest.ID) {
		return latest, found, err
	}
	reports, err := h.store.ListReportsBySession(ctx, id)
	if err != nil {
		return domain.ReportRecord{}, false, err
	}
	for _, report := range slices.Backward(reports) {
		if !isQuestionReport(report.ID) {
			return report, true, nil
		}
	}
	return domain.ReportRecord{}, false, nil
}

// followedUp reports an open follow-up of the orchestrator's on worker.
func (h *HealthLoop) followedUp(ctx context.Context, worker domain.SessionRecord) (bool, error) {
	followUps, err := h.store.ListOrchestratorFollowUps(ctx, worker.ProjectID)
	if err != nil {
		return false, err
	}
	return slices.ContainsFunc(followUps, func(f domain.OrchestratorFollowUp) bool {
		return f.Status == domain.FollowUpOpen && !f.ForUser() && f.TargetSessionID == worker.ID
	}), nil
}

// sameIdleStretch reports a worker whose latest report is already a silent note, with no new direction since:
// it is still in the idle stretch that note covers, so a later turn ending without a report writes no new one.
// The stretch ends when the worker reports, the user writes to it, or its orchestrator sends it new work;
// a background turn with no new direction stays in the stretch.
func sameIdleStretch(rec domain.SessionRecord, latest domain.ReportRecord, found bool) bool {
	if !found || latest.State != domain.ReportSilent {
		return false
	}
	direction := latestDirection(rec)
	return direction.IsZero() || !direction.After(latest.CreatedAt)
}

// latestDirection is the newest message that gave the worker work: from the user or its orchestrator.
func latestDirection(rec domain.SessionRecord) time.Time {
	if rec.Metadata.LatestInteractionAt.After(rec.Metadata.LatestUserPromptAt) {
		return rec.Metadata.LatestInteractionAt
	}
	return rec.Metadata.LatestUserPromptAt
}

// reportOverdueWait notes a worker still quiet after the time its waiting report named, once per wait.
func (h *HealthLoop) reportOverdueWait(ctx context.Context, rec domain.SessionRecord, waiting domain.ReportRecord, now time.Time) error {
	note := "Said it was waiting"
	if text := strings.TrimSpace(waiting.Note); text != "" {
		note += " on " + strings.TrimSuffix(text, ".")
	}
	note += " for about " + shortDuration(waiting.WaitingUntil().Sub(waiting.CreatedAt)) + "; still quiet " + shortDuration(now.Sub(waiting.WaitingUntil())) + " past that."
	created, err := h.store.CreateReport(ctx, domain.ReportRecord{
		ID: "rpt_" + uuid.NewString(), SessionID: rec.ID, ProjectID: rec.ProjectID, State: domain.ReportSilent,
		Note: note, CreatedAt: now, DeliveryState: domain.ReportPending, AvailableAt: now.Add(RideAlongLimit + time.Hour), RepeatCount: 1,
	})
	if err != nil {
		return err
	}
	return h.handleReport(ctx, created)
}

// idleAfterTurn reports a live, orchestrated worker that is idle after a finished turn.
func idleAfterTurn(rec domain.SessionRecord, turn domain.WorkerTurn, orchestrated map[domain.ProjectID]bool) bool {
	return rec.Kind == domain.KindWorker && !rec.IsTerminated && !rec.IsTaskPreparation && !rec.ProvisionState.IsProvisioning() &&
		orchestrated[rec.ProjectID] && rec.Activity.State == domain.ActivityIdle &&
		!turn.StartedAt.IsZero() && !turn.EndedAt.IsZero()
}

// pastSilentGrace reports a turn that ended, and a user prompt that came, long enough ago to call the stop silent.
func pastSilentGrace(rec domain.SessionRecord, turn domain.WorkerTurn, now time.Time) bool {
	if now.Sub(turn.EndedAt) < SilentStopAfter {
		return false
	}
	prompt := rec.Metadata.LatestUserPromptAt
	return prompt.IsZero() || now.Sub(prompt) >= SilentStopAfter
}

func (h *HealthLoop) reportSilentStop(ctx context.Context, rec domain.SessionRecord, turn domain.WorkerTurn, now time.Time) error {
	created, err := h.store.CreateReport(ctx, domain.ReportRecord{
		ID: "rpt_" + uuid.NewString(), SessionID: rec.ID, ProjectID: rec.ProjectID, State: domain.ReportSilent,
		Note:      "Stopped mid-task without reporting; its turn ended " + shortDuration(now.Sub(turn.EndedAt)) + " ago.",
		CreatedAt: now, DeliveryState: domain.ReportPending, AvailableAt: now.Add(RideAlongLimit + time.Hour), RepeatCount: 1,
	})
	if err != nil {
		return err
	}
	return h.handleReport(ctx, created)
}

// send hands event over. An unclear wake counts as sent: its key can never be delivered again, so a retry would not end.
func (h *HealthLoop) send(ctx context.Context, event domain.OrchestratorEvent) error {
	err := h.handle(ctx, event)
	if errors.Is(err, reportsvc.ErrDeliveryUnclear) {
		h.logger.Warn("orchestrator wake is unclear and is not sent again", "projectID", event.ProjectID, "event", event.Kind, "error", err)
		return nil
	}
	return err
}

func (h *HealthLoop) handleReport(ctx context.Context, rec domain.ReportRecord) error {
	event, err := domain.EventFromReport(rec)
	if err != nil {
		return err
	}
	return h.send(ctx, event)
}

func (h *HealthLoop) dueFollowUps(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error) {
	timers, err := h.store.ListDueOrchestratorTimers(ctx, now)
	if err != nil {
		return nil, err
	}
	watches, err := h.store.ListTimedOutOrchestratorWatches(ctx, now)
	if err != nil {
		return nil, err
	}
	return append(timers, watches...), nil
}

// fireTimers wakes each project with a due follow-up, after the gather window when its orchestrator is idle; the wake carries and closes all due ones.
func (h *HealthLoop) fireTimers(ctx context.Context, t *tickState) error {
	due, err := h.dueFollowUps(ctx, t.now)
	if err != nil {
		return err
	}
	fired := map[domain.ProjectID]bool{}
	var errs []error
	for _, f := range due {
		if !t.orchestrated[f.ProjectID] || t.skip[f.ProjectID] || fired[f.ProjectID] ||
			(!t.inTurn[f.ProjectID] && f.DueAt.Add(domain.WakeGatherWindow).After(t.now)) {
			continue
		}
		fired[f.ProjectID] = true
		if err := h.send(ctx, domain.FollowUpDueEvent(f, t.now)); err != nil {
			errs = append(errs, errors.Errorf("follow-up %s: %w", f.ID, err))
		}
	}
	return errors.Join(errs...)
}

func (h *HealthLoop) checkWorkersIdle(ctx context.Context, t *tickState) error {
	waiting, err := h.store.ListWaitingDoneReports(ctx)
	if err != nil {
		return err
	}
	byProject := map[domain.ProjectID][]domain.ReportRecord{}
	for _, rec := range waiting {
		// A task the user started rides along on the next turn, and so does a report whose message was cancelled;
		// neither wakes the orchestrator by itself.
		if rec.FilterReason == domain.ReportReasonUserStarted || rec.FilterReason == domain.ReportHeldStopped {
			continue
		}
		byProject[rec.ProjectID] = append(byProject[rec.ProjectID], rec)
	}
	working := map[domain.ProjectID]bool{}
	for _, rec := range t.sessions {
		if rec.Kind == domain.KindWorker && !rec.IsTerminated && !rec.IsTaskPreparation && rec.RequestedOutput != domain.RequestedOutputRoutine &&
			(rec.Activity.State == domain.ActivityActive || rec.ProvisionState.IsProvisioning()) {
			working[rec.ProjectID] = true
		}
	}
	var errs []error
	for projectID, done := range byProject {
		last := done[len(done)-1]
		if !t.orchestrated[projectID] || t.skip[projectID] || working[projectID] || t.now.Sub(last.CreatedAt) < domain.ReportEarlyFlushDebounce {
			continue
		}
		scheduled, err := h.timerOnWorkers(ctx, projectID, done)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if scheduled {
			continue
		}
		if err := h.send(ctx, domain.WorkersIdleEvent(projectID, last.ID, len(done), t.now)); err != nil {
			errs = append(errs, errors.Errorf("project %s workers idle: %w", projectID, err))
		}
	}
	return errors.Join(errs...)
}

// timerOnWorkers reports an open timer about one of the workers whose done reports wait; other timers do not hold the idle wake.
func (h *HealthLoop) timerOnWorkers(ctx context.Context, projectID domain.ProjectID, done []domain.ReportRecord) (bool, error) {
	followUps, err := h.store.ListOrchestratorFollowUps(ctx, projectID)
	if err != nil {
		return false, err
	}
	for _, f := range followUps {
		if f.Kind != domain.FollowUpTimer || f.Status != domain.FollowUpOpen || f.ForUser() || f.TargetSessionID == "" {
			continue
		}
		for _, rec := range done {
			if rec.SessionID == f.TargetSessionID {
				return true, nil
			}
		}
	}
	return false, nil
}
