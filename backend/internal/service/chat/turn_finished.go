package chat

import (
	"context"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorv2"
)

// turnFinishedReplyRunes is how much of the agent's reply the notification shows.
const turnFinishedReplyRunes = 160

// notifyTurnFinished raises the bell's "replied" notification for a turn that
// completed, when the user's own message started it. Turns AO started
// (PR, CI and review feedback), another session's messages (the orchestrator's
// `ao send`, a parent's brief) and automations do not notify, nor does a
// spawned session's opening task. It is part of the Notifications revamp
// preview, so nothing is recorded while that is off. A V2 orchestrator's reply
// never notifies: it uses a question card, which raises needs input. Its reply
// goes to the orchestratorReply hook instead, whoever started the turn.
func (s *Service) notifyTurnFinished(ctx context.Context, sessionID domain.SessionID, conversationID, providerTurnID string, at time.Time) {
	if s.sessions == nil {
		return
	}
	notifies := s.notify != nil && s.repliesNotify != nil && s.repliesNotify(ctx)
	if !notifies && s.orchestratorReply == nil {
		return
	}
	start, ok, err := s.store.TurnStart(ctx, conversationID, providerTurnID)
	if err != nil {
		s.log.Warn("chat: read finished turn for notification", "session", sessionID, "error", err)
		return
	}
	if start.TurnID == "" {
		return
	}
	rec, found, err := s.sessions.GetSession(ctx, sessionID)
	if err != nil {
		s.log.Warn("chat: read session for turn notification", "session", sessionID, "error", err)
		return
	}
	if !found {
		return
	}
	if s.v2Orchestrator != nil && s.v2Orchestrator(ctx, rec) {
		if s.orchestratorReply != nil {
			steered, err := s.store.UserSteeredTurn(ctx, start.TurnID)
			if err != nil {
				s.log.Warn("chat: read who steered a finished turn", "session", sessionID, "error", err)
			}
			s.orchestratorReply(ctx, rec, start.TurnID, start.Reply, steered || (ok && start.UserSent()))
		}
		return
	}
	if !ok || !notifies || !turnFinishedNotifies(rec, start) {
		return
	}
	intent := ports.NotificationIntent{
		Type:               domain.NotificationTurnFinished,
		SessionID:          rec.ID,
		ProjectID:          rec.ProjectID,
		SessionDisplayName: rec.DisplayName,
		CreatedAt:          at,
		SourceKey:          "turn_finished:" + start.TurnID,
		Body:               replyExcerpt(start.Reply, domain.SessionTitles(ctx, s.sessions.GetSession)),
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

// turnFinishedNotifies reports whether a turn that start led, in rec, is one
// the user is waiting on.
func turnFinishedNotifies(rec domain.SessionRecord, start domain.TurnStart) bool {
	if !start.UserSent() || rec.IsTerminated {
		return false
	}
	// A subagent answers the session that started it.
	if rec.Kind == domain.KindSubagent {
		return false
	}
	// A spawned or automated session's first message is the task it was given.
	if start.FirstUserMessage && (rec.ParentSessionID != "" || rec.AutomationRunID != nil) {
		return false
	}
	return true
}

// replyExcerpt is the start of the agent's reply on one line.
func replyExcerpt(reply string, title func(string) string) string {
	text := orchestratorv2.CleanAndNameSessionLinks(reply, title, domain.PlainText)
	if utf8.RuneCountInString(text) <= turnFinishedReplyRunes {
		return text
	}
	runes := []rune(text)
	return strings.TrimRight(string(runes[:turnFinishedReplyRunes]), " ") + "…"
}
