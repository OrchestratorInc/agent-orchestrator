package chat

import (
	"context"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// turnFinishedReplyRunes is how much of the agent's reply the notification shows.
const turnFinishedReplyRunes = 160

// notifyTurnFinished raises the bell's "replied" notification for a turn that
// completed, when the user's own message started it. Turns AO started
// (PR, CI and review feedback), another session's messages (the orchestrator's
// `ao send`, a parent's brief) and automations do not notify, nor does a
// spawned session's opening task. It is part of the Notifications revamp
// preview, so nothing is recorded while that is off. A V2 orchestrator's reply
// notifies only when it asks the user something, with or without the preview.
func (s *Service) notifyTurnFinished(ctx context.Context, sessionID domain.SessionID, conversationID, providerTurnID string, at time.Time) {
	if s.notify == nil || s.sessions == nil {
		return
	}
	replies := s.repliesNotify != nil && s.repliesNotify(ctx)
	if !replies && !s.orchestratorSession(ctx, sessionID) {
		return
	}
	start, ok, err := s.store.TurnStart(ctx, conversationID, providerTurnID)
	if err != nil {
		s.log.Warn("chat: read finished turn for notification", "session", sessionID, "error", err)
		return
	}
	if !ok {
		return
	}
	rec, found, err := s.sessions.GetSession(ctx, sessionID)
	if err != nil {
		s.log.Warn("chat: read session for turn notification", "session", sessionID, "error", err)
		return
	}
	if !found || !turnFinishedNotifies(rec, start) {
		return
	}
	if s.orchestratorReply != nil {
		if name, muted, ok := s.orchestratorReply(ctx, rec); ok {
			if muted || !domain.AsksUser(start.Reply) {
				return
			}
			intent := ports.OrchestratorQuestion(rec.ID, rec.ProjectID, name, start.Reply, "orchestrator_question:"+start.TurnID)
			intent.CreatedAt = at
			if err := s.notify(ctx, intent); err != nil {
				s.log.Warn("chat: notify orchestrator question", "session", sessionID, "error", err)
			}
			return
		}
	}
	if !replies {
		return
	}
	intent := ports.NotificationIntent{
		Type:               domain.NotificationTurnFinished,
		SessionID:          rec.ID,
		ProjectID:          rec.ProjectID,
		SessionDisplayName: rec.DisplayName,
		CreatedAt:          at,
		SourceKey:          "turn_finished:" + start.TurnID,
		Body:               replyExcerpt(start.Reply),
	}
	// One reply notification per session: a newer reply reads the one before it,
	// so replies nobody opens cannot pile up behind the bell's first page.
	if s.resolveNotification != nil {
		if err := s.resolveNotification(ctx, ports.NotificationResolution{Type: domain.NotificationTurnFinished, SessionID: rec.ID, ResolvedAt: at}); err != nil {
			s.log.Warn("chat: read earlier turn notification", "session", sessionID, "error", err)
		}
	}
	if err := s.notify(ctx, intent); err != nil {
		s.log.Warn("chat: notify finished turn", "session", sessionID, "error", err)
	}
}

func (s *Service) orchestratorSession(ctx context.Context, id domain.SessionID) bool {
	if s.orchestratorReply == nil {
		return false
	}
	rec, ok, err := s.sessions.GetSession(ctx, id)
	return err == nil && ok && rec.Kind == domain.KindOrchestrator
}

// turnFinishedNotifies reports whether a turn that start led, in rec, is one
// the user is waiting on.
func turnFinishedNotifies(rec domain.SessionRecord, start domain.TurnStart) bool {
	if !start.UserSent() || rec.IsTerminated {
		return false
	}
	// A subagent answers the session that started it, and a bot answers where
	// it was asked.
	if rec.Kind == domain.KindSubagent || rec.BotID != "" {
		return false
	}
	// A spawned or automated session's first message is the task it was given.
	if start.FirstUserMessage && (rec.ParentSessionID != "" || rec.AutomationRunID != nil) {
		return false
	}
	return true
}

// replyExcerpt is the start of the agent's reply on one line.
func replyExcerpt(reply string) string {
	text := strings.Join(strings.Fields(reply), " ")
	if utf8.RuneCountInString(text) <= turnFinishedReplyRunes {
		return text
	}
	runes := []rune(text)
	return strings.TrimRight(string(runes[:turnFinishedReplyRunes]), " ") + "…"
}
