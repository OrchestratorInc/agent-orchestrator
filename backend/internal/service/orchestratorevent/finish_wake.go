package orchestratorevent

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

// askedNotice is what the user reads when work they asked for ended and the orchestrator never told them.
const askedNotice = "The work you asked for has ended, but I didn't write up the result. Ask me for it."

type wakeChoice struct {
	Show   domain.WakeShow
	Text   string
	Reason string
}

// FinishWakeInput is one finish_wake call.
type FinishWakeInput struct {
	SessionID domain.SessionID
	WakeKey   string
	Show      domain.WakeShow
	Text      string
	Reason    string
}

// FinishWake records what an orchestrator chose to do with an open wake. The last choice before its turn ends applies.
func (o *Outcomes) FinishWake(ctx context.Context, in FinishWakeInput) error {
	if !o.v2(ctx) {
		return apierr.Invalid("FINISH_WAKE_V2_ONLY", "finish_wake is available in Orchestrator V2 only", nil)
	}
	text := strings.TrimSpace(in.Text)
	if line, marked := digestLine(text); marked {
		text = line
	}
	switch in.Show {
	case domain.WakeShowNow, domain.WakeShowAsk, domain.WakeShowDigest:
		if text == "" {
			return apierr.Invalid("FINISH_WAKE_TEXT_REQUIRED", "text is required unless show is silent", nil)
		}
	case domain.WakeShowSilent:
	default:
		return apierr.Invalid("INVALID_FINISH_WAKE", "show must be now, ask, digest or silent", nil)
	}
	o.restore(ctx)
	wake, err := o.findOpenWake(in.SessionID, in.WakeKey)
	if err != nil {
		return err
	}
	switch in.Show {
	case domain.WakeShowSilent:
		if owed, err := o.owed(ctx, wake); err != nil {
			return err
		} else if owed {
			return apierr.Conflict("FINISH_WAKE_USER_ASKED", "The user asked for this work and none of it is still running, so silent is not allowed. Call finish_wake again with show now and the result as text.", nil)
		}
		if wake.Asked && strings.TrimSpace(in.Reason) == "" {
			return apierr.Conflict("FINISH_WAKE_REASON_REQUIRED", "The user asked for something behind this wake. Call finish_wake again with show now, or with show silent and the reason they do not need to hear about it yet.", nil)
		}
	case domain.WakeShowDigest:
		if on, err := o.digestOn(ctx, wake.ProjectID); err != nil {
			return err
		} else if !on {
			return apierr.Conflict("FINISH_WAKE_DIGEST_OFF", "The user's digest is off, so this would be lost. Call finish_wake again with show now if they need it, or silent if they do not.", nil)
		}
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, w := range o.open[in.SessionID] {
		if w.Key == wake.Key {
			w.Choice = &wakeChoice{Show: in.Show, Text: text, Reason: strings.TrimSpace(in.Reason)}
			o.record(ctx, w)
			return nil
		}
	}
	return apierr.Conflict("WAKE_NOT_OPEN", "That wake has ended. Write to the user in the chat instead.", nil)
}

func (o *Outcomes) findOpenWake(id domain.SessionID, key string) (openWake, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	var keys []string
	for _, w := range o.open[id] {
		if w.Key == key {
			return *w, nil
		}
		keys = append(keys, w.Key)
	}
	if len(keys) == 0 {
		return openWake{}, apierr.NotFound("WAKE_NOT_OPEN", "You have no open wake. Write to the user in the chat instead.")
	}
	return openWake{}, apierr.NotFound("WAKE_NOT_OPEN", "No open wake has that key. Your open wakes: "+strings.Join(keys, ", "))
}

// owed reports a wake that must reach the user: they asked for the subagent work that ended in it, and nothing the
// orchestrator started since they asked is still working.
func (o *Outcomes) owed(ctx context.Context, w openWake) (bool, error) {
	if w.AskedAt.IsZero() {
		return false, nil
	}
	sessions, err := o.d.Store.ListSessions(ctx, w.ProjectID)
	if err != nil {
		return false, err
	}
	for _, rec := range sessions {
		if rec.ParentSessionID != w.SessionID || rec.IsTerminated || rec.IsTaskPreparation || rec.StartedByUser || rec.CreatedAt.Before(w.AskedAt) {
			continue
		}
		if rec.RequestedOutput != domain.RequestedOutputRoutine && (rec.Activity.State == domain.ActivityActive || rec.ProvisionState.IsProvisioning()) {
			return false, nil
		}
	}
	return true, nil
}

// userAskedAt is when the user asked for the subagent work that ended in a wake, or zero when no user turn started it.
func (o *Outcomes) userAskedAt(ctx context.Context, in reportsvc.WakeInput) time.Time {
	var asked time.Time
	for _, r := range in.Batch.Reports {
		if !r.FromSubagent || (r.State != domain.ReportDone && r.State != domain.ReportStuck) {
			continue
		}
		rec, ok, err := o.d.Store.GetSession(ctx, r.SessionID)
		if err == nil && ok {
			var at time.Time
			if at, ok, err = o.d.Store.UserTurnStartedAt(ctx, in.Target, rec.CreatedAt); err == nil && ok && (asked.IsZero() || at.Before(asked)) {
				asked = at
			}
		}
		if err != nil {
			o.d.Logger.Warn("orchestrator wake: who asked for a subagent", "sessionID", r.SessionID, "error", err)
		}
	}
	return asked
}

// userAsked reports whether the user asked for any worker, follow-up or routine behind a wake: a session or follow-up
// counts when the orchestrator created it in a turn the user led, and a routine unless Orchestrator set it up itself.
func (o *Outcomes) userAsked(ctx context.Context, in reportsvc.WakeInput) bool {
	inUserTurn := func(id domain.SessionID, at time.Time) bool {
		_, ok, err := o.d.Store.UserTurnStartedAt(ctx, id, at)
		if err != nil {
			o.d.Logger.Warn("orchestrator wake: who asked", "sessionID", id, "error", err)
		}
		return err == nil && ok
	}
	routines := slices.Clone(in.Trigger.Routines)
	followUps := slices.Clone(in.Trigger.FollowUpIDs)
	for _, e := range in.Events {
		if e.FollowUpID != "" {
			followUps = append(followUps, e.FollowUpID)
		}
	}
	for _, r := range in.Batch.Reports {
		for _, f := range in.Batch.FollowUps[r.ID] {
			if inUserTurn(f.CreatedBySessionID, f.CreatedAt) {
				return true
			}
		}
		if r.FilterDecision == domain.ReportFilterRideAlong || r.FromSubagent {
			continue
		}
		if r.SessionHidden {
			routines = append(routines, routineName(r.SessionDisplayName))
			continue
		}
		rec, ok, err := o.d.Store.GetSession(ctx, r.SessionID)
		if err == nil && ok && !rec.StartedByUser && rec.ParentSessionID == in.Target && inUserTurn(in.Target, rec.CreatedAt) {
			return true
		}
	}
	for _, id := range followUps {
		if f, ok, err := o.d.Store.GetOrchestratorFollowUp(ctx, id); err == nil && ok && inUserTurn(f.CreatedBySessionID, f.CreatedAt) {
			return true
		}
	}
	if len(routines) == 0 {
		return false
	}
	project, _, err := o.d.Store.GetProject(ctx, string(in.ProjectID))
	return err == nil && slices.ContainsFunc(project.Config.Routines, func(r domain.OrchestratorRoutine) bool {
		return !r.ObjectiveManaged && slices.Contains(routines, strings.TrimSpace(r.Name))
	})
}

// passOnAsked moves what the user asked for from a wake that joined a running turn to that turn's own wake.
func (o *Outcomes) passOnAsked(ctx context.Context, open []openWake) error {
	var errs []error
	for _, w := range open {
		if !w.Asked || w.TurnID == "" {
			continue
		}
		turnID, err := o.d.Store.TurnAbsorbedBy(ctx, w.TurnID)
		if err != nil || turnID == "" {
			errs = append(errs, err)
			continue
		}
		o.mu.Lock()
		for _, other := range o.open[w.SessionID] {
			if other.TurnID == turnID && (!other.Asked || other.AskedAt.IsZero() && !w.AskedAt.IsZero()) {
				other.Asked = true
				if other.AskedAt.IsZero() {
					other.AskedAt = w.AskedAt
				}
				o.record(ctx, other)
			}
		}
		o.mu.Unlock()
	}
	return errors.Join(errs...)
}

// decide picks what an ended wake tells the user and why: the finish_wake choice, else the final reply. A turn that left
// neither is asked once more, and then ends as a short notice when there is something the user must hear. wait keeps the
// wake open for its reminder.
func (o *Outcomes) decide(ctx context.Context, w *openWake, answered bool, reply string, sessions map[domain.SessionID]domain.SessionRecord, turnEnd bool, now time.Time) (text, reason string, wait bool, err error) {
	if c := w.Choice; c != nil {
		reason = "finish_wake"
		if c.Reason != "" {
			reason += ": " + c.Reason
		}
		w.NeedsUser = c.Show == domain.WakeShowAsk
		if c.Show == domain.WakeShowDigest {
			return DigestMarker + " " + c.Text, reason, false, nil
		}
		return c.Text, reason, false, nil
	}
	owed, err := o.owed(ctx, *w)
	if err != nil {
		return "", "", false, err
	}
	if !answered {
		return notice(w, owed), "turn gave no answer", false, nil
	}
	line, marked := digestLine(reply)
	undecided := reply == ""
	if marked && owed && !undecided {
		on, err := o.digestOn(ctx, w.ProjectID)
		if err != nil {
			return "", "", false, err
		}
		undecided = line == "" || !on && !domain.MentionsQuestion(line)
	}
	if !undecided || (o.d.Remind == nil && !owed) {
		return reply, "final reply", false, nil
	}
	if w.TurnID != "" {
		joined, err := o.d.Store.TurnAbsorbedBy(ctx, w.TurnID)
		if err != nil || joined != "" {
			return "", "", false, err
		}
	}
	if wait, err = o.remind(ctx, w, owed, sessions, turnEnd, now); wait || err != nil {
		return "", "", wait, err
	}
	if line != "" {
		return line, "digest off for work the user asked for", false, nil
	}
	return notice(w, owed), "no choice made", false, nil
}

func notice(w *openWake, owed bool) string {
	w.NeedsUser = len(w.Facts) > 0
	parts := w.Facts
	if owed {
		parts = append([]string{askedNotice}, parts...)
	}
	return strings.Join(parts, " ")
}

// remind asks the orchestrator once to finish a wake it left undecided. It reports whether the wake stays open, for the
// reminder's turn or until the orchestrator is free to take it.
func (o *Outcomes) remind(ctx context.Context, w *openWake, owed bool, sessions map[domain.SessionID]domain.SessionRecord, turnEnd bool, now time.Time) (bool, error) {
	rec, ok := sessions[w.SessionID]
	if o.d.Remind == nil || w.Reminded || !ok || rec.IsTerminated || rec.Activity.State == domain.ActivityExited || now.Sub(w.StartedAt) >= WakeAbandonAfter {
		return false, nil
	}
	project, _, err := o.d.Store.GetProject(ctx, string(w.ProjectID))
	if err != nil || project.Config.Paused {
		return false, err
	}
	if turnEnd {
		// Sending from the turn-end callback would start a turn inside the one still closing.
		if o.d.Poke != nil {
			o.d.Poke()
		}
		return true, nil
	}
	if rec.Activity.State != domain.ActivityIdle {
		return true, nil
	}
	asked := ""
	if w.Asked {
		asked = "The user asked for this: yes\n"
	}
	turnID, err := o.d.Remind(ctx, w.SessionID, fmt.Sprintf("Why you woke: You ended your last wake without saying whether the user should hear about it.\nWake key: %s\n%s\n%s", w.Key, asked, orchestratorv2.WakeReminder), "wake-reminder:"+w.Key)
	if errors.Is(err, reportsvc.ErrOrchestratorBusy) {
		return true, nil
	}
	if err != nil {
		return false, errors.Errorf("remind orchestrator of wake %s: %w", w.Key, err)
	}
	w.Reminded, w.TurnID, w.StartedAt = true, turnID, now
	o.mu.Lock()
	if turnID != "" {
		o.wakeTurns[turnID] = now
	}
	o.mu.Unlock()
	o.record(ctx, w)
	o.d.Logger.Info("orchestrator wake reminder", "wakeKey", w.Key, "sessionID", w.SessionID)
	return true, nil
}
