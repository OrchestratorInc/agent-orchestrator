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
		text = ""
	default:
		return apierr.Invalid("INVALID_FINISH_WAKE", "show must be now, ask, digest or silent", nil)
	}
	o.restore(ctx)
	wake, err := o.findOpenWake(in.SessionID, in.WakeKey)
	if err != nil {
		return err
	}
	if in.Show == domain.WakeShowDigest {
		on, err := o.digestOn(ctx, wake.ProjectID)
		if err != nil {
			return err
		}
		if !on {
			// With no digest to keep it for later, the text would be lost.
			in.Show = domain.WakeShowNow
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

// decide picks what an ended wake tells the user and why: the finish_wake choice, else the final reply. A turn that left
// neither is asked once more, and then ends with the plain facts about workers that need the user, if any. wait keeps the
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
		// The user who joined the wake may have read the same words in the chat.
		w.unseen = !slices.Contains(w.said, c.Text)
		return c.Text, reason, false, nil
	}
	if !answered {
		return notice(w), "turn gave no answer", false, nil
	}
	if reply != "" || o.d.Remind == nil {
		return reply, "final reply", false, nil
	}
	if w.TurnID != "" {
		joined, err := o.d.Store.TurnAbsorbedBy(ctx, w.TurnID)
		if err != nil || joined != "" {
			return "", "", false, err
		}
	}
	if wait, err = o.remind(ctx, w, sessions, turnEnd, now); wait || err != nil {
		return "", "", wait, err
	}
	return notice(w), "no choice made", false, nil
}

func notice(w *openWake) string {
	w.NeedsUser = len(w.Facts) > 0
	return strings.Join(w.Facts, " ")
}

// remind asks the orchestrator once to finish a wake it left undecided. It reports whether the wake stays open, for the
// reminder's turn or until the orchestrator is free to take it.
func (o *Outcomes) remind(ctx context.Context, w *openWake, sessions map[domain.SessionID]domain.SessionRecord, turnEnd bool, now time.Time) (bool, error) {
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
	turnID, err := o.d.Remind(ctx, w.SessionID, fmt.Sprintf("Why you woke: You ended your last wake without saying whether the user should hear about it.\nWake key: %s\n\n%s", w.Key, orchestratorv2.WakeReminder), "wake-reminder:"+w.Key)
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
