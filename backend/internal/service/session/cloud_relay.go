package session

import (
	"context"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/cloudrelay"
)

// CloudRelay holds messages for sessions that moved to AO Cloud until the
// desktop app relays them (cloudrelay.Outbox).
type CloudRelay interface {
	AppRelaying() bool
	Enqueue(msg cloudrelay.Message) (cloudrelay.Message, error)
	FirstUpdate(key string) bool
}

// SetCloudRelay wires the outbox messages to moved sessions wait in.
func (s *Service) SetCloudRelay(r CloudRelay) { s.cloudRelay = r }

// RelayToCloud queues a message to a session that moved to AO Cloud for the
// desktop app, which posts it to the Cloud session the move recorded. It is
// refused with SESSION_MOVED when the app is not relaying, so the sender
// learns the message did not go anywhere.
func (s *Service) RelayToCloud(ctx context.Context, id domain.SessionID, text string) (cloudrelay.Message, error) {
	rec, found, err := s.store.GetSession(ctx, id)
	if err != nil {
		return cloudrelay.Message{}, errors.Errorf("relay to %s: %w", id, err)
	}
	if !found {
		return cloudrelay.Message{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.MovedTo == nil {
		return cloudrelay.Message{}, apierr.Conflict("SESSION_NOT_MOVED", "This session did not move to Orchestrator Cloud; send to it directly.", nil)
	}
	move := *rec.MovedTo
	if s.cloudRelay == nil || !s.cloudRelay.AppRelaying() {
		return cloudrelay.Message{}, apierr.Conflict("SESSION_MOVED",
			fmt.Sprintf("This session moved to Orchestrator Cloud as session %s. The Orchestrator app is not open and signed in to Orchestrator Cloud, so the message was not relayed.", move.SessionID),
			map[string]any{"orgId": move.OrgID, "sessionId": move.SessionID, "relay": "app_not_running"})
	}
	msg, err := s.cloudRelay.Enqueue(cloudrelay.Message{SessionID: string(id), OrgID: move.OrgID, CloudSessionID: move.SessionID, Text: text})
	if errors.Is(err, cloudrelay.ErrInvalidMessage) {
		return cloudrelay.Message{}, apierr.Invalid("MESSAGE_INVALID", fmt.Sprintf("A relayed message needs text, at most %d bytes.", cloudrelay.MaxTextBytes), nil)
	}
	return msg, err
}

// What a moved session's AO Cloud copy did that its orchestrator hears about.
const (
	CloudUpdateTurnEnded  = "turn_ended"
	CloudUpdateNeedsInput = "needs_input"
	CloudUpdateErrored    = "errored"
	CloudUpdatePROpened   = "pr_opened"
)

// CloudUpdate is one change the desktop app saw in a moved session's Cloud copy.
type CloudUpdate struct {
	SessionID      domain.SessionID
	CloudSessionID string
	Kind           string
	// Key names the change, so the same change reported twice is told once.
	Key    string
	PRURL  string
	Detail string
}

const cloudUpdateDetailRunes = 300

// RelayFromCloud tells the live orchestrators of a moved session's project
// what its Cloud copy did. The Cloud session must be the one the move
// recorded. It returns how many orchestrators were told.
func (s *Service) RelayFromCloud(ctx context.Context, u CloudUpdate) (int, error) {
	rec, found, err := s.store.GetSession(ctx, u.SessionID)
	if err != nil {
		return 0, errors.Errorf("relay from %s: %w", u.CloudSessionID, err)
	}
	if !found {
		return 0, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.MovedTo == nil || rec.MovedTo.SessionID != u.CloudSessionID {
		return 0, apierr.Conflict("CLOUD_SESSION_MISMATCH", "This session did not move to that Orchestrator Cloud session.", nil)
	}
	text, err := cloudUpdateText(rec, u)
	if err != nil {
		return 0, err
	}
	if s.cloudRelay != nil && u.Key != "" && !s.cloudRelay.FirstUpdate(u.CloudSessionID+"\x00"+u.Kind+"\x00"+u.Key) {
		return 0, nil
	}
	orchestrators, err := s.activeOrchestrators(ctx, rec.ProjectID)
	if err != nil {
		return 0, err
	}
	told := 0
	for _, o := range orchestrators {
		if err := s.manager.Send(ctx, o.ID, text, nil); err != nil {
			s.moveLog().WarnContext(ctx, "relay a Cloud update to the orchestrator", "orchestrator", o.ID, "session", rec.ID, "err", err)
			continue
		}
		told++
	}
	return told, nil
}

func cloudUpdateText(rec domain.SessionRecord, u CloudUpdate) (string, error) {
	worker := fmt.Sprintf("Worker %s (in Orchestrator Cloud as session %s)", rec.ID, u.CloudSessionID)
	detail := clipRunes(strings.Join(strings.Fields(domain.SanitizeControlChars(u.Detail)), " "), cloudUpdateDetailRunes)
	var what string
	switch u.Kind {
	case CloudUpdateTurnEnded:
		what = "finished a turn."
	case CloudUpdateNeedsInput:
		what = "is waiting for an answer."
	case CloudUpdateErrored:
		what = "stopped with an error."
		if detail != "" {
			what = "stopped with an error: " + detail
		}
	case CloudUpdatePROpened:
		url := strings.TrimSpace(u.PRURL)
		if !strings.HasPrefix(url, "https://") || len(url) > 500 || strings.ContainsAny(url, " \n\r\t") {
			return "", apierr.Invalid("CLOUD_UPDATE_INVALID", "A pull request update needs its https URL.", nil)
		}
		what = "opened a pull request: " + url
	default:
		return "", apierr.Invalid("CLOUD_UPDATE_INVALID", "Unknown update kind.", nil)
	}
	return fmt.Sprintf("%s %s Its conversation is in Orchestrator Cloud. Message it with `ao send --session %s`; the Orchestrator app relays it.", worker, what, rec.ID), nil
}

func clipRunes(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n-1]) + "…"
}
