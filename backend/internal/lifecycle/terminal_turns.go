package lifecycle

import (
	"cmp"
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type terminalTurnRecorder interface {
	RecordTerminalTurnRequest(context.Context, domain.TerminalTurn) error
	RecordTerminalTurnResponse(context.Context, domain.SessionID, string, time.Time) error
}

// terminalTurnFailureRecorder keeps the provider's error on a failed turn.
type terminalTurnFailureRecorder interface {
	RecordTerminalTurnFailure(context.Context, domain.SessionID, string, time.Time) error
	ClearTerminalTurnError(context.Context, domain.SessionID, time.Time) error
}

// recordTerminalTurn keeps AO's own record of a Terminal UI turn: the request
// from the prompt hook and the agent's final message from the stop hook. Chat
// turns live in the conversation tables, so the caller records only in terminal
// mode. A failure here must never reject the activity signal itself.
func (m *Manager) recordTerminalTurn(ctx context.Context, rec domain.SessionRecord, s ports.ActivitySignal, now time.Time) {
	recorder, ok := m.store.(terminalTurnRecorder)
	if !ok {
		return
	}
	at := timeOr(s.Timestamp, now)
	var err error
	switch s.Event {
	case "user-prompt-submit":
		request := strings.TrimSpace(s.TurnUserRequest)
		if s.ConversationCheckpointOrigin == domain.ConversationCheckpointOriginCoordination || request == "" {
			// The user did not ask for this turn: AO's own message opened it,
			// or the hook carried no text. Close any turn still open so the
			// coming stop cannot answer an earlier request.
			err = recorder.RecordTerminalTurnResponse(ctx, rec.ID, "", at)
			// This turn has no row, so the newest row's error would read as
			// its own: forget it now that a newer turn runs. Only a root
			// prompt starts a newer turn (a child agent's does not), and only
			// an error that ended before this prompt is older than it (a
			// prompt can arrive late).
			if failures, ok := m.store.(terminalTurnFailureRecorder); ok && err == nil && s.SubagentID == "" {
				err = failures.ClearTerminalTurnError(ctx, rec.ID, at)
			}
			break
		}
		err = recorder.RecordTerminalTurnRequest(ctx, domain.TerminalTurn{
			SessionID: rec.ID, Harness: rec.Harness, UserRequest: request, RequestedAt: at,
			NativeSessionID: cmp.Or(s.AgentSessionID, rec.Metadata.AgentSessionID),
		})
	case "stop":
		// The turn is over even when the hook carries no text. Closing it
		// keeps the next request from piling onto this one.
		if s.SubagentID == "" && !staleTerminalStop(rec, s) {
			err = recorder.RecordTerminalTurnResponse(ctx, rec.ID, strings.TrimSpace(s.FinalAssistantMessage), at)
		}
	case "stop-failure":
		// A provider error (an invalid API key, a rate limit) ended the turn
		// without an answer. Closing it unanswered keeps the user's retry from
		// joining the failed request.
		if s.SubagentID == "" && !staleTerminalStop(rec, s) {
			if failures, ok := m.store.(terminalTurnFailureRecorder); ok && strings.TrimSpace(s.TurnError) != "" {
				err = failures.RecordTerminalTurnFailure(ctx, rec.ID, s.TurnError, at)
			} else {
				err = recorder.RecordTerminalTurnResponse(ctx, rec.ID, "", at)
			}
		}
	}
	if err != nil {
		slog.Default().Warn("lifecycle: record terminal turn", "session", rec.ID, "event", s.Event, "error", err)
	}
}

// closeFailedTerminalTurn closes the open terminal turn unanswered once the
// screen proves a StopFailure, taken for a child's when it arrived, ended the
// parent's turn instead. Without it the user's retry would join the failed
// request.
func (m *Manager) closeFailedTerminalTurn(ctx context.Context, rec domain.SessionRecord, s ports.ActivitySignal, now time.Time) {
	recorder, ok := m.store.(terminalTurnRecorder)
	if !ok {
		return
	}
	if err := recorder.RecordTerminalTurnResponse(ctx, rec.ID, "", timeOr(s.Timestamp, now)); err != nil {
		slog.Default().Warn("lifecycle: record terminal turn", "session", rec.ID, "event", s.Event, "error", err)
	}
}

// staleTerminalStop reports a Stop that belongs to an earlier turn than the
// one the open terminal row holds: it is older than the latest prompt, or it
// names a different turn than the one that prompt opened. Recording it would
// close the newer request with an older answer, so it is left for the
// lifecycle checkpoint to reject.
func staleTerminalStop(rec domain.SessionRecord, s ports.ActivitySignal) bool {
	md := rec.Metadata
	if !s.Timestamp.IsZero() && !md.LatestUserPromptAt.IsZero() && s.Timestamp.Before(md.LatestUserPromptAt) {
		return true
	}
	return s.ProviderTurnID != "" && md.ConversationCheckpointState == domain.ConversationCheckpointPrompt &&
		md.ConversationCheckpointTurnID != "" && md.ConversationCheckpointTurnID != s.ProviderTurnID
}
