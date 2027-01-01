package orchestratorevent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

// RideAlongLimit is how long a held checkpoint waits for a wake before the health loop retires it.
const RideAlongLimit = 23 * time.Hour

// FilterStore is what the wake filter reads and decides on.
type FilterStore interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	ListSessions(ctx context.Context, project domain.ProjectID) ([]domain.SessionRecord, error)
	GetProject(ctx context.Context, id string) (domain.ProjectRecord, bool, error)
	ListPendingReportsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReportRecord, error)
	AbsorbRepeatReport(ctx context.Context, kept, repeat domain.ReportRecord, reason string, at time.Time) (bool, error)
	ListOpenOrchestratorWatches(ctx context.Context, id domain.SessionID) ([]domain.OrchestratorFollowUp, error)
	ListOpenOrchestratorTimers(ctx context.Context, id domain.SessionID) ([]domain.OrchestratorFollowUp, error)
	FireReportWatches(ctx context.Context, reportID string, followUpIDs []string, reason string, at time.Time) (bool, error)
	SetReportFilterDecision(ctx context.Context, id string, decision domain.ReportFilterDecision, reason string, availableAt time.Time) (bool, error)
	RetireFilteredReport(ctx context.Context, id string, decision domain.ReportFilterDecision, reason string, at time.Time) (bool, error)
	ListDueOrchestratorTimers(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error)
	ListTimedOutOrchestratorWatches(ctx context.Context, now time.Time) ([]domain.OrchestratorFollowUp, error)
	CloseOrchestratorFollowUp(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error)
	CloseOrchestratorFollowUpAttempt(ctx context.Context, id string, status domain.FollowUpStatus, at time.Time) (bool, error)
	RearmOrchestratorFollowUp(ctx context.Context, id string, dueAt time.Time) (bool, error)
	RearmPRWatch(ctx context.Context, id string) (bool, error)
	SetOrchestratorFollowUpFiredTurn(ctx context.Context, id, turnID string) error
	RecentDeliveredReport(ctx context.Context, id domain.SessionID, state domain.ReportState, since time.Time) (domain.ReportRecord, bool, error)
	HoldRepeatReport(ctx context.Context, report domain.ReportRecord, repeats int64, replaced []string, reason string, availableAt, at time.Time) (bool, error)
	ListReportsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReportRecord, error)
	ChatWork(ctx context.Context, id domain.SessionID) (domain.ChatWork, error)
}

// StuckCooldown is how long a worker's further stuck reports ride along after one reached the orchestrator.
const StuckCooldown = 15 * time.Minute

// Waker delivers what the filter decided to wake for.
type Waker interface {
	Wake()
	DeliverWake(ctx context.Context, projectID domain.ProjectID, trigger reportsvc.WakeTrigger, idempotencyKey string) error
}

// Filter decides, with no model call, whether an event wakes the orchestrator now.
type Filter struct {
	store FilterStore
	waker Waker
	now   func() time.Time
}

// NewFilter constructs a Filter. now defaults to time.Now.
func NewFilter(store FilterStore, waker Waker, now func() time.Time) *Filter {
	if now == nil {
		now = time.Now
	}
	return &Filter{store: store, waker: waker, now: now}
}

// Handle applies the filter to one event.
func (f *Filter) Handle(ctx context.Context, event domain.OrchestratorEvent) error {
	if event.Source == domain.OrchestratorEventSourceWorkerReport {
		return f.report(ctx, event)
	}
	if event.Kind == domain.OrchestratorEventFollowUpDue {
		var p domain.FollowUpDuePayload
		_ = json.Unmarshal(event.Payload, &p)
		return f.waker.DeliverWake(ctx, event.ProjectID, reportsvc.WakeTrigger{Kind: domain.WakeTriggerFollowUp, Ref: p.FollowUpID}, "orchestrator-event:"+event.DedupeKey)
	}
	trigger, err := f.trigger(ctx, event)
	if err != nil {
		return err
	}
	return f.waker.DeliverWake(ctx, event.ProjectID, trigger, "orchestrator-event:"+event.DedupeKey)
}

// trigger is an event's wake trigger: its kind, why it woke the orchestrator, its text, and what the user must hear if the wake ends without an outcome.
func (f *Filter) trigger(ctx context.Context, event domain.OrchestratorEvent) (reportsvc.WakeTrigger, error) {
	text, err := f.render(ctx, event)
	if err != nil {
		return reportsvc.WakeTrigger{}, err
	}
	t := reportsvc.WakeTrigger{Text: text, Ref: event.DedupeKey}
	switch event.Kind {
	case domain.OrchestratorEventWorkersIdle:
		t.Kind, t.Why = domain.WakeTriggerHealth, "No worker is running and done reports are waiting."
	case domain.OrchestratorEventScheduledTick:
		var p domain.ScheduledTickPayload
		_ = json.Unmarshal(event.Payload, &p)
		names := make([]string, len(p.Routines))
		for i, r := range p.Routines {
			t.Facts = append(t.Facts, "Routine "+r.Name+" is due: "+r.Instruction)
			names[i] = "'" + r.Name + "'"
			t.Routines = append(t.Routines, r.Name)
		}
		t.Kind, t.Why = domain.WakeTriggerRoutine, "Routine "+strings.Join(names, ", ")+" is due."
	case domain.OrchestratorEventRoutineWorker:
		var p domain.RoutineWorkerPayload
		_ = json.Unmarshal(event.Payload, &p)
		t.Kind, t.Ref = domain.WakeTriggerRoutine, string(p.SessionID)
		t.Routines = []string{routineName(p.Name)}
		switch p.Reason {
		case domain.RoutineWorkerStartFailed:
			t.Why = text
		case domain.RoutineWorkerTimedOut:
			t.Why = "Routine run " + p.Name + " ran too long and is being stopped."
		default:
			t.Why = "Routine run " + p.Name + " is waiting for an approval or an answer."
		}
		t.Facts = append(t.Facts, t.Why)
	case domain.OrchestratorEventUnpaused:
		var p domain.UnpausedPayload
		_ = json.Unmarshal(event.Payload, &p)
		t.Kind, t.Why = domain.WakeTriggerUnpause, "You were unpaused; this is what was held."
		for _, fu := range p.FollowUps {
			t.Facts = append(t.Facts, "Reminder: "+fu.Instruction)
		}
		for _, r := range p.Routines {
			t.Facts = append(t.Facts, "Routine "+r.Name+" is due: "+r.Instruction)
		}
		warned := make(map[string]bool)
		for _, w := range p.Watches {
			if w.ReportState == domain.ReportSilent && w.MatchState == string(domain.ReportDone) && !warned[w.ReportID] {
				t.Facts = append(t.Facts, unconfirmedCompletion(f.plainName(ctx, w.SessionID)))
				warned[w.ReportID] = true
			}
		}
		for _, r := range p.Reports {
			switch r.State {
			case domain.ReportNeedsInput:
				t.Facts = append(t.Facts, f.plainName(ctx, r.SessionID)+" needs your input.")
			case domain.ReportStuck:
				t.Facts = append(t.Facts, f.plainName(ctx, r.SessionID)+" is stuck.")
			case domain.ReportBlocked:
				t.Facts = append(t.Facts, f.plainName(ctx, r.SessionID)+" is blocked.")
			}
		}
	default:
		t.Kind = domain.WakeTriggerHealth
	}
	return t, nil
}

func (f *Filter) plainName(ctx context.Context, id domain.SessionID) string {
	rec, ok, err := f.store.GetSession(ctx, id)
	if err == nil && ok && strings.TrimSpace(rec.DisplayName) != "" {
		return strings.TrimSpace(rec.DisplayName)
	}
	return string(id)
}

// DueEvents renders the project's follow-ups due by at. Each closes once its message is sent, except a PR watch, which
// waits for what happens next.
func (f *Filter) DueEvents(ctx context.Context, projectID domain.ProjectID, at time.Time) ([]reportsvc.DueEvent, error) {
	timers, err := f.store.ListDueOrchestratorTimers(ctx, at)
	if err != nil {
		return nil, err
	}
	watches, err := f.store.ListTimedOutOrchestratorWatches(ctx, at)
	if err != nil {
		return nil, err
	}
	var out []reportsvc.DueEvent
	for _, fu := range append(timers, watches...) {
		if fu.ProjectID != projectID {
			continue
		}
		if fu.ForUser() {
			if UserFollowUpExhausted(fu) {
				continue
			}
			out = append(out, f.userDueEvent(fu, at))
			continue
		}
		if fu.Kind == domain.FollowUpEventWatch && !fu.ForPR() {
			reports, err := f.store.ListReportsBySession(ctx, fu.TargetSessionID)
			if err != nil {
				return nil, err
			}
			if _, confirmed := pausedConfirmation(fu, reports); confirmed {
				continue
			}
		}
		text, err := f.render(ctx, domain.FollowUpDueEvent(fu, at))
		if err != nil {
			return nil, err
		}
		status := domain.FollowUpFired
		why := "Timer '" + fu.Instruction + "' fired."
		if fu.ForPR() {
			why = "PR watch on " + fu.RelatedRef + " fired."
		} else if fu.Kind == domain.FollowUpEventWatch {
			status = domain.FollowUpTimedOut
			why = "Watch " + fu.ID + " on " + f.plainName(ctx, fu.TargetSessionID) + " timed out."
		}
		id, stays := fu.ID, fu.ForPR() && !fu.EndsPRWatch()
		out = append(out, reportsvc.DueEvent{Key: fu.FiringKey(), Text: text, Why: why, Fallback: "Reminder: " + fu.Instruction, Commit: func(ctx context.Context, turnID string) error {
			firedErr := f.store.SetOrchestratorFollowUpFiredTurn(ctx, id, turnID)
			var err error
			if stays {
				_, err = f.store.RearmPRWatch(ctx, id)
			} else {
				_, err = f.store.CloseOrchestratorFollowUp(ctx, id, status, f.now().UTC())
			}
			if err != nil {
				return err
			}
			return firedErr
		}})
	}
	return out, nil
}

// UserFollowUpExhausted reports a nudge that has used its attempts; the health loop moves it to the digest.
func UserFollowUpExhausted(fu domain.OrchestratorFollowUp) bool {
	return fu.ForUser() && fu.FireMode == domain.FollowUpUnlessEventBy && fu.Attempts >= fu.MaxAttempts
}

// UserFollowUpInterval is how far apart a nudge's attempts are.
func UserFollowUpInterval(fu domain.OrchestratorFollowUp) time.Duration {
	return max(fu.DueAt.Sub(fu.CreatedAt)/time.Duration(fu.Attempts+1), 10*time.Minute)
}

func (f *Filter) userDueEvent(fu domain.OrchestratorFollowUp, at time.Time) reportsvc.DueEvent {
	waited := shortDuration(at.Sub(fu.CreatedAt))
	var why, text string
	switch {
	case fu.FireMode == domain.FollowUpUnlessEventBy:
		why = fmt.Sprintf("Follow-up with you: no answer on \"%s\" after %s.", fu.Instruction, waited)
		text = fmt.Sprintf("Follow-up %s with the user is due: %s\nThe user has not %s since you set it %s ago (nudge %d of %d).",
			fu.ID, fu.Instruction, userEventText(fu.MatchEvent), waited, fu.Attempts+1, fu.MaxAttempts)
	case fu.Kind == domain.FollowUpEventWatch:
		why = fmt.Sprintf("Follow-up with you: the user %s.", userEventDoneText(fu.MatchEvent))
		text = fmt.Sprintf("Follow-up %s with the user fired because the user %s: %s", fu.ID, userEventDoneText(fu.MatchEvent), fu.Instruction)
	default:
		why = fmt.Sprintf("Follow-up with you is due: \"%s\".", fu.Instruction)
		text = fmt.Sprintf("Follow-up %s with the user is due: %s", fu.ID, fu.Instruction)
	}
	if fu.RelatedRef != "" {
		text += "\nIt is about " + fu.RelatedRef + "."
	}
	id, rearm := fu.ID, fu.FireMode == domain.FollowUpUnlessEventBy
	interval := UserFollowUpInterval(fu)
	return reportsvc.DueEvent{Key: "follow_up:" + id + fmt.Sprintf(":%d", fu.Attempts), Text: text, Why: why, Fallback: "Reminder: " + fu.Instruction, Commit: func(ctx context.Context, turnID string) error {
		now := f.now().UTC()
		firedErr := f.store.SetOrchestratorFollowUpFiredTurn(ctx, id, turnID)
		var err error
		if rearm {
			_, err = f.store.RearmOrchestratorFollowUp(ctx, id, now.Add(interval))
		} else {
			_, err = f.store.CloseOrchestratorFollowUpAttempt(ctx, id, domain.FollowUpFired, now)
		}
		if err != nil {
			return err
		}
		return firedErr
	}}
}

func userEventText(e domain.FollowUpEvent) string {
	switch e {
	case domain.FollowUpQuestionAnswered:
		return "answered"
	case domain.FollowUpUserReturned:
		return "come back"
	default:
		return "replied"
	}
}

func userEventDoneText(e domain.FollowUpEvent) string {
	switch e {
	case domain.FollowUpQuestionAnswered:
		return "answered"
	case domain.FollowUpUserReturned:
		return "came back"
	default:
		return "replied"
	}
}

func (f *Filter) report(ctx context.Context, event domain.OrchestratorEvent) error {
	var payload domain.ReportEventPayload
	if err := json.Unmarshal(event.Payload, &payload); err != nil {
		return errors.Errorf("decode report event: %w", err)
	}
	pending, err := f.store.ListPendingReportsBySession(ctx, payload.SessionID)
	if err != nil {
		return err
	}
	self, earlier := splitPending(pending, payload.ReportID)
	if self.ID == "" {
		f.waker.Wake()
		return nil
	}
	now := f.now().UTC()
	routineResult := false
	if self.TargetSessionID == "" {
		if saved, err := f.saveUsersOwn(ctx, self, earlier, now); err != nil || saved {
			return err
		}
		config, err := f.projectConfig(ctx, self.ProjectID)
		if err != nil {
			return err
		}
		routineResult = (event.Kind == domain.OrchestratorEventDone || event.Kind == domain.OrchestratorEventSilent) && f.fromRoutineWorker(ctx, self)
		if config.Paused {
			if kept, absorbed, err := f.absorbRepeat(ctx, event, self, earlier, now); err != nil || absorbed {
				if err == nil {
					// The kept report now stands for this one too, so it needs the hold this one would get.
					err = f.hold(ctx, kept, nil, event.Kind, config, routineResult, now)
					f.waker.Wake()
				}
				return err
			}
			err := f.hold(ctx, self, earlier, event.Kind, config, routineResult, now)
			f.waker.Wake()
			return err
		}
	}
	if err := f.disarmHeldStuck(ctx, self, earlier); err != nil {
		return err
	}
	if fired, err := f.fireFollowUps(ctx, self, now); err != nil || fired {
		f.waker.Wake()
		return err
	}
	if _, absorbed, err := f.absorbRepeat(ctx, event, self, earlier, now); err != nil || absorbed {
		return err
	}
	if routineResult {
		_, err := f.store.SetReportFilterDecision(ctx, self.ID, domain.ReportFilterWake, "a routine worker's result wakes now", now)
		f.waker.Wake()
		return err
	}
	if held, err := f.holdStuckRepeat(ctx, self, earlier, event.Kind, now); err != nil || held {
		f.waker.Wake()
		return err
	}
	if err := f.applyDefault(ctx, self, earlier, event.Kind, now); err != nil {
		return err
	}
	f.waker.Wake()
	return nil
}

// saveUsersOwn lets a report of a worker the user started themselves, or a blocked one about what they asked a worker, ride
// along on the orchestrator's next turn without waking it, unless a follow-up waits for it.
func (f *Filter) saveUsersOwn(ctx context.Context, self domain.ReportRecord, earlier []domain.ReportRecord, now time.Time) (bool, error) {
	session, ok, err := f.store.GetSession(ctx, self.SessionID)
	if err != nil || !ok {
		return false, err
	}
	reason := domain.ReportReasonUserStarted
	if !session.StartedByUser {
		if self.State != domain.ReportBlocked || !asksInChat(session) {
			return false, nil
		}
		if work, err := f.store.ChatWork(ctx, session.ID); err != nil || work.ForOrchestrator(self.CreatedAt) {
			return false, err
		}
		reason = domain.ReportReasonUserAsked
	}
	if awaited, err := f.matchesWatch(ctx, self); err != nil || awaited {
		return false, err
	}
	// Never due on its own: only a turn that happens anyway (a wake or the user's message) takes it along.
	if _, err := f.store.SetReportFilterDecision(ctx, self.ID, domain.ReportFilterRideAlong, reason, domain.ReportHeldUntil); err != nil {
		return false, err
	}
	return true, f.retireSuperseded(ctx, self, earlier, now)
}

// absorbRepeat counts an exact repeat of an undelivered report on that report instead of keeping it.
func (f *Filter) absorbRepeat(ctx context.Context, event domain.OrchestratorEvent, self domain.ReportRecord, earlier []domain.ReportRecord, now time.Time) (domain.ReportRecord, bool, error) {
	for _, other := range earlier {
		key, err := domain.EventFromReport(other)
		// A held stuck may be disarmed; holdStuckRepeat merges same-note repeats and re-arms the cooldown. One held for a pause merges here.
		if err != nil || key.DedupeKey != event.DedupeKey ||
			(cooledState(other.State) && other.FilterDecision == domain.ReportFilterRideAlong && other.FilterReason != domain.ReportHeldPaused) {
			continue
		}
		absorbed, err := f.store.AbsorbRepeatReport(ctx, other, self, "repeat of "+other.ID, now)
		if err != nil || absorbed {
			return other, absorbed, err
		}
	}
	return domain.ReportRecord{}, false, nil
}

// cooledState is a state whose same-note repeats wait out StuckCooldown: stuck, and V2's blocked.
func cooledState(state domain.ReportState) bool {
	return state == domain.ReportStuck || state == domain.ReportBlocked
}

// holdStuckRepeat makes a stuck or blocked repeat inside StuckCooldown ride along with the burst's count, replacing earlier held repeats.
func (f *Filter) holdStuckRepeat(ctx context.Context, self domain.ReportRecord, earlier []domain.ReportRecord, kind domain.OrchestratorEventKind, now time.Time) (bool, error) {
	if (kind != domain.OrchestratorEventStuck && kind != domain.OrchestratorEventBlocked) || self.TargetSessionID != "" {
		return false, nil
	}
	prior, found, err := f.store.RecentDeliveredReport(ctx, self.SessionID, self.State, now.Add(-StuckCooldown))
	if err != nil || !found || !sameReportText(prior, self) {
		return false, err
	}
	var repeats int64
	var replaced []string
	for _, older := range earlier {
		if older.State == self.State && older.FilterDecision == domain.ReportFilterRideAlong && sameReportText(older, self) {
			repeats += older.RepeatCount
			replaced = append(replaced, older.ID)
		}
	}
	if len(replaced) == 0 {
		repeats = prior.RepeatCount
	}
	reason := domain.ReportStuckCooldownPrefix + "repeat of a " + string(self.State) + " report delivered " + shortDuration(now.Sub(prior.AcknowledgedAt)) + " ago; rides along, or wakes when the cooldown ends"
	return f.store.HoldRepeatReport(ctx, self, repeats, replaced, reason, prior.AcknowledgedAt.Add(StuckCooldown), now)
}

func sameReportText(a, b domain.ReportRecord) bool {
	return a.Note == b.Note && a.Message == b.Message
}

// disarmHeldStuck stops a worker's held stuck repeat from waking at the cooldown's end once the worker reports again.
func (f *Filter) disarmHeldStuck(ctx context.Context, self domain.ReportRecord, earlier []domain.ReportRecord) error {
	for _, older := range earlier {
		if !cooledState(older.State) || older.FilterDecision != domain.ReportFilterRideAlong || older.FilterReason == domain.ReportHeldPaused || sameReportText(older, self) {
			continue
		}
		if _, err := f.store.SetReportFilterDecision(ctx, older.ID, domain.ReportFilterRideAlong, "rides along; a newer report replaced its cooldown wake", older.CreatedAt.Add(RideAlongLimit+time.Hour)); err != nil {
			return err
		}
	}
	return nil
}

// gatherFrom is when a wake nobody asked for may go out: after WakeGatherWindow if the orchestrator is idle, else now.
func (f *Filter) gatherFrom(ctx context.Context, projectID domain.ProjectID, at time.Time) (time.Time, error) {
	sessions, err := f.store.ListSessions(ctx, projectID)
	if err != nil {
		return time.Time{}, err
	}
	for _, rec := range sessions {
		if rec.Kind == domain.KindOrchestrator && !rec.IsTerminated && rec.Activity.State != domain.ActivityIdle && rec.Activity.State != domain.ActivityExited {
			return at, nil
		}
	}
	return at.Add(domain.WakeGatherWindow), nil
}

func splitPending(pending []domain.ReportRecord, id string) (domain.ReportRecord, []domain.ReportRecord) {
	var self domain.ReportRecord
	for _, rec := range pending {
		if rec.ID == id {
			self = rec
		}
	}
	var earlier []domain.ReportRecord
	for _, rec := range pending {
		if self.ID != "" && rec.ID != id && !rec.CreatedAt.After(self.CreatedAt) {
			earlier = append(earlier, rec)
		}
	}
	return self, earlier
}

// fireFollowUps fires every open follow-up a report answers in one step: only the one it names,
// or, when it names none, every watch it matches and timer it satisfies.
func (f *Filter) fireFollowUps(ctx context.Context, self domain.ReportRecord, now time.Time) (bool, error) {
	watches, err := f.store.ListOpenOrchestratorWatches(ctx, self.SessionID)
	if err != nil {
		return false, err
	}
	var ids []string
	reason := domain.ReportReasonTimerSatisfied
	for _, watch := range watches {
		if watch.Matches(self) {
			ids = append(ids, watch.ID)
			reason = domain.ReportReasonWatchFired
		}
	}
	// A report for a parent session does not reach the orchestrator, so it satisfies no timer.
	if self.TargetSessionID == "" {
		timers, err := f.store.ListOpenOrchestratorTimers(ctx, self.SessionID)
		if err != nil {
			return false, err
		}
		for _, timer := range timers {
			if timer.TimerMatches(self) {
				ids = append(ids, timer.ID)
			}
		}
	}
	if len(ids) == 0 {
		return false, nil
	}
	return f.store.FireReportWatches(ctx, self.ID, ids, reason, now)
}

// hold keeps a report of a paused project for the unpause wake; watches it matches fire then.
func (f *Filter) hold(ctx context.Context, self domain.ReportRecord, earlier []domain.ReportRecord, kind domain.OrchestratorEventKind, config domain.ProjectConfig, routineResult bool, now time.Time) error {
	watched, err := f.matchesWatch(ctx, self)
	if err != nil {
		return err
	}
	switch {
	case watched, routineResult, kind == domain.OrchestratorEventNeedsInput, kind == domain.OrchestratorEventStuck, kind == domain.OrchestratorEventBlocked, kind == domain.OrchestratorEventDone,
		kind == domain.OrchestratorEventSilent && config.SilentWorkers.WithDefault() == domain.SilentWorkersWake:
		if _, err := f.store.SetReportFilterDecision(ctx, self.ID, domain.ReportFilterRideAlong, domain.ReportHeldPaused, domain.ReportHeldUntil); err != nil {
			return err
		}
	default:
		if _, err := f.store.SetReportFilterDecision(ctx, self.ID, domain.ReportFilterRideAlong, "rides along on the next wake", self.CreatedAt.Add(RideAlongLimit+time.Hour)); err != nil {
			return err
		}
	}
	if kind != domain.OrchestratorEventCheckpoint && kind != domain.OrchestratorEventDone {
		return nil
	}
	return f.retireSuperseded(ctx, self, earlier, now)
}

func (f *Filter) fromRoutineWorker(ctx context.Context, rec domain.ReportRecord) bool {
	session, ok, err := f.store.GetSession(ctx, rec.SessionID)
	return err == nil && ok && session.RequestedOutput == domain.RequestedOutputRoutine
}

func (f *Filter) matchesWatch(ctx context.Context, self domain.ReportRecord) (bool, error) {
	watches, err := f.store.ListOpenOrchestratorWatches(ctx, self.SessionID)
	if err != nil {
		return false, err
	}
	for _, watch := range watches {
		if watch.Matches(self) {
			return true, nil
		}
	}
	timers, err := f.store.ListOpenOrchestratorTimers(ctx, self.SessionID)
	if err != nil {
		return false, err
	}
	for _, timer := range timers {
		if timer.TimerMatches(self) {
			return true, nil
		}
	}
	return false, nil
}

func (f *Filter) applyDefault(ctx context.Context, self domain.ReportRecord, earlier []domain.ReportRecord, kind domain.OrchestratorEventKind, now time.Time) error {
	if self.TargetSessionID != "" {
		return nil
	}
	switch kind {
	case domain.OrchestratorEventNeedsInput, domain.OrchestratorEventStuck, domain.OrchestratorEventBlocked:
		at, err := f.gatherFrom(ctx, self.ProjectID, self.CreatedAt)
		if err != nil {
			return err
		}
		if isQuestionReport(self.ID) {
			at = self.CreatedAt
		}
		_, err = f.store.SetReportFilterDecision(ctx, self.ID, domain.ReportFilterWake, domain.ReportReasonGather, at)
		return err
	case domain.OrchestratorEventDone:
		cfg, err := f.projectConfig(ctx, self.ProjectID)
		if err != nil {
			return err
		}
		if cfg.DoneReports.WithDefault() == domain.DoneReportsWake {
			at, err := f.gatherFrom(ctx, self.ProjectID, self.CreatedAt)
			if err != nil {
				return err
			}
			_, err = f.store.SetReportFilterDecision(ctx, self.ID, domain.ReportFilterWake, domain.ReportReasonGather, at)
			if err != nil {
				return err
			}
			return f.retireSuperseded(ctx, self, earlier, now)
		}
	case domain.OrchestratorEventSilent:
		cfg, err := f.projectConfig(ctx, self.ProjectID)
		if err != nil {
			return err
		}
		if cfg.SilentWorkers.WithDefault() == domain.SilentWorkersWake {
			at, err := f.gatherFrom(ctx, self.ProjectID, self.CreatedAt)
			if err != nil {
				return err
			}
			_, err = f.store.SetReportFilterDecision(ctx, self.ID, domain.ReportFilterWake, "wakes with the other workers that stopped silently", at)
			return err
		}
		_, err = f.store.SetReportFilterDecision(ctx, self.ID, domain.ReportFilterRideAlong, "rides along on the next wake", self.CreatedAt.Add(RideAlongLimit+time.Hour))
		return err
	}
	reason := "rides along on the next wake"
	if kind == domain.OrchestratorEventDone {
		reason = domain.ReportReasonNoWatch
	}
	if _, err := f.store.SetReportFilterDecision(ctx, self.ID, domain.ReportFilterRideAlong, reason, self.CreatedAt.Add(RideAlongLimit+time.Hour)); err != nil {
		return err
	}
	return f.retireSuperseded(ctx, self, earlier, now)
}

func (f *Filter) retireSuperseded(ctx context.Context, self domain.ReportRecord, earlier []domain.ReportRecord, now time.Time) error {
	for _, older := range earlier {
		if older.FilterDecision != domain.ReportFilterRideAlong || older.FilterReason == domain.ReportHeldPaused ||
			older.State != domain.ReportCheckpoint || len(older.Outputs) > 0 {
			continue
		}
		if _, err := f.store.RetireFilteredReport(ctx, older.ID, domain.ReportFilterHold, "superseded by "+self.ID, now); err != nil {
			return err
		}
	}
	return nil
}

func (f *Filter) projectConfig(ctx context.Context, id domain.ProjectID) (domain.ProjectConfig, error) {
	project, _, err := f.store.GetProject(ctx, string(id))
	if err != nil {
		return domain.ProjectConfig{}, errors.Errorf("read project %s config: %w", id, err)
	}
	return project.Config, nil
}

func (f *Filter) render(ctx context.Context, event domain.OrchestratorEvent) (string, error) {
	switch event.Kind {
	case domain.OrchestratorEventWorkersIdle:
		var p domain.WorkersIdlePayload
		if err := json.Unmarshal(event.Payload, &p); err != nil {
			return "", errors.Errorf("decode workers.idle event: %w", err)
		}
		reports := "1 done report is"
		if p.DoneReports != 1 {
			reports = fmt.Sprintf("%d done reports are", p.DoneReports)
		}
		return fmt.Sprintf("No worker is running and no follow-up timer is set. %s below.", reports), nil
	case domain.OrchestratorEventFollowUpDue:
		var p domain.FollowUpDuePayload
		if err := json.Unmarshal(event.Payload, &p); err != nil {
			return "", errors.Errorf("decode follow_up.due event: %w", err)
		}
		return f.followUpText(ctx, event.ProjectID, p), nil
	case domain.OrchestratorEventScheduledTick:
		var p domain.ScheduledTickPayload
		if err := json.Unmarshal(event.Payload, &p); err != nil {
			return "", errors.Errorf("decode scheduled.tick event: %w", err)
		}
		return routinesText(p.Routines), nil
	case domain.OrchestratorEventRoutineWorker:
		var p domain.RoutineWorkerPayload
		if err := json.Unmarshal(event.Payload, &p); err != nil {
			return "", errors.Errorf("decode routine.worker event: %w", err)
		}
		if p.Reason == domain.RoutineWorkerStartFailed {
			return "Routine " + routineName(p.Name) + " failed to start. " + p.Error, nil
		}
		worker := fmt.Sprintf("%s (hidden routine worker %s)", p.Name, p.SessionID)
		if p.Reason == domain.RoutineWorkerTimedOut {
			return fmt.Sprintf("%s has not reported within %s and is being stopped. Read what it did with session_read before it is removed in about an hour.",
				worker, shortDuration(RoutineWorkerTimeout)), nil
		}
		return fmt.Sprintf("%s is waiting for an approval or an answer, and the user cannot see it. Read the request with pending_list (sessionId %s) and answer it with pending_respond, or stop the worker with session_stop.",
			worker, p.SessionID), nil
	case domain.OrchestratorEventUnpaused:
		var p domain.UnpausedPayload
		if err := json.Unmarshal(event.Payload, &p); err != nil {
			return "", errors.Errorf("decode orchestrator.unpaused event: %w", err)
		}
		return f.unpausedText(ctx, event.ProjectID, p), nil
	default:
		return "", errors.Errorf("no wake text for %s events", event.Kind)
	}
}

func (f *Filter) followUpText(ctx context.Context, projectID domain.ProjectID, p domain.FollowUpDuePayload) string {
	if p.WatchState != "" {
		return f.timedOutText(ctx, projectID, p)
	}
	if p.PR != "" {
		return prWatchText(p)
	}
	text := fmt.Sprintf("Your follow-up %s is due: %s", p.FollowUpID, p.Instruction)
	if p.TargetSessionID != "" {
		text += "\nIt is about worker " + f.sessionLink(ctx, projectID, p.TargetSessionID) + "."
	}
	return text
}

func prWatchText(p domain.FollowUpDuePayload) string {
	link := p.PR
	if ref, ok := domain.ParsePRWatchRef(p.PR); ok {
		link = "[" + p.PR + "](" + ref.URL() + ")"
	}
	return fmt.Sprintf("Your PR watch %s on %s fired: %s Your follow-up for it: %s\n%s", p.FollowUpID, link, p.Outcome, p.Instruction, orchestratorv2.PRWatchNote)
}

func routinesText(routines []domain.RoutineDue) string {
	lines := make([]string, len(routines))
	for i, r := range routines {
		if late := r.LateText(); late != "" {
			lines[i] = fmt.Sprintf("Routine '%s' is due late: %s. Say it is late when you pass it on. %s", r.Name, late, r.Instruction)
			continue
		}
		lines[i] = fmt.Sprintf("Routine '%s' is due: %s", r.Name, r.Instruction)
	}
	return strings.Join(lines, "\n")
}

var heldStateText = map[domain.ReportState]string{
	domain.ReportNeedsInput: "needs input",
	domain.ReportStuck:      "stuck",
	domain.ReportBlocked:    "blocked",
	domain.ReportDone:       "done",
	domain.ReportCheckpoint: "checkpoint",
	domain.ReportSilent:     "stopped without reporting",
	domain.ReportWaiting:    "waiting",
}

func (f *Filter) unpausedText(ctx context.Context, projectID domain.ProjectID, p domain.UnpausedPayload) string {
	var summary, details []string
	for _, r := range p.Reports {
		item := f.sessionLink(ctx, projectID, r.SessionID) + " " + heldStateText[r.State]
		if r.Count > 1 {
			item += fmt.Sprintf(" (%d times)", r.Count)
		}
		summary = append(summary, item)
	}
	for _, w := range p.Watches {
		worker := f.sessionLink(ctx, projectID, w.SessionID)
		summary = append(summary, fmt.Sprintf("watch %s fired on %s", w.FollowUpID, worker))
		if w.ReportState == domain.ReportSilent && w.MatchState == string(domain.ReportDone) {
			details = append(details, fmt.Sprintf("%s Your follow-up for watch %s: %s", unconfirmedCompletion(worker), w.FollowUpID, w.Instruction))
		} else if w.Conditional {
			details = append(details, fmt.Sprintf("Worker %s confirmed what watch %s waited for: %s", worker, w.FollowUpID, w.Instruction))
		} else {
			details = append(details, fmt.Sprintf("Worker %s reported %s, which watch %s waited for. Your follow-up for it: %s", worker, w.ReportState, w.FollowUpID, w.Instruction))
		}
	}
	for _, fu := range p.FollowUps {
		if fu.PR != "" {
			summary = append(summary, fmt.Sprintf("PR watch %s fired", fu.FollowUpID))
			details = append(details, prWatchText(fu))
		} else if fu.WatchState != "" {
			summary = append(summary, fmt.Sprintf("watch %s timed out", fu.FollowUpID))
		} else {
			summary = append(summary, fmt.Sprintf("follow-up %s came due", fu.FollowUpID))
		}
	}
	for _, r := range p.Routines {
		summary = append(summary, fmt.Sprintf("routine '%s' came due", r.Name))
	}
	if len(p.Routines) > 0 {
		details = append(details, routinesText(p.Routines))
	}
	text := "While paused: " + strings.Join(summary, "; ") + "."
	if len(details) > 0 {
		text += "\n\n" + strings.Join(details, "\n\n")
	}
	return text
}

func (f *Filter) timedOutText(ctx context.Context, projectID domain.ProjectID, p domain.FollowUpDuePayload) string {
	worker := f.sessionLink(ctx, projectID, p.TargetSessionID)
	waited := shortDuration(p.DueAt.Sub(p.CreatedAt))
	watch := domain.OrchestratorFollowUp{Kind: domain.FollowUpEventWatch, MatchState: p.WatchState}
	if watch.Conditional() {
		return fmt.Sprintf("Worker %s has not confirmed \"%s\" within %s. Watch %s is closed; check on it.", worker, p.Instruction, waited, p.FollowUpID)
	}
	return fmt.Sprintf("Worker %s has not reported %s within %s. Watch %s is closed. Your follow-up for it: %s", worker, p.WatchState, waited, p.FollowUpID, p.Instruction)
}

func (f *Filter) sessionLink(ctx context.Context, projectID domain.ProjectID, id domain.SessionID) string {
	label := string(id)
	rec, ok, err := f.store.GetSession(ctx, id)
	if err == nil && ok && strings.TrimSpace(rec.DisplayName) != "" {
		label = strings.TrimSpace(rec.DisplayName)
	}
	if err == nil && ok && rec.RequestedOutput == domain.RequestedOutputRoutine {
		return label + " (hidden routine worker " + string(id) + ")"
	}
	label = strings.NewReplacer("\\", "\\\\", "[", "\\[", "]", "\\]", "\n", " ").Replace(label)
	return "[" + label + "](ao://sessions/" + url.PathEscape(string(projectID)) + "/" + url.PathEscape(string(id)) + ")"
}
