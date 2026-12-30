// Package slacksend sends what a user asked their orchestrator to send in Slack.
package slacksend

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

const recordTimeout = 10 * time.Second

// Deps are what a Service needs.
type Deps struct {
	Session func(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	Mode    func(context.Context) domain.OrchestratorMode
	// Post has AO Cloud post the message and returns where it went.
	Post func(context.Context, domain.ProjectID, domain.SlackSent) (string, error)
	// Record shows the sent message in the orchestrator's chat.
	Record func(context.Context, domain.SessionID, domain.SlackSent) error
	// Needed has the orchestrator's chat offer to add it to Slack.
	Needed func(context.Context, domain.SessionID) error
	Logger *slog.Logger
}

// Service sends in Slack for Orchestrator V2 orchestrators.
type Service struct{ deps Deps }

// New constructs a Service.
func New(deps Deps) *Service { return &Service{deps: deps} }

// Send sends text to a Slack channel, or to the user when to is
// domain.SlackToOwner, and returns where it went.
func (s *Service) Send(ctx context.Context, id domain.SessionID, to, text string) (string, error) {
	to, text = strings.TrimSpace(to), strings.TrimSpace(text)
	if to == "" || text == "" {
		return "", apierr.Invalid("INVALID_SLACK_MESSAGE", "A Slack message needs a place to go and a text", nil)
	}
	if s.deps.Mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return "", apierr.Invalid("SLACK_NEEDS_V2", "Sending in Slack is available in Orchestrator V2 only", nil)
	}
	rec, ok, err := s.deps.Session(ctx, id)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if rec.Kind != domain.KindOrchestrator || rec.ProjectID == "" {
		return "", apierr.Invalid("SLACK_ORCHESTRATOR_REQUIRED", "Only a project's orchestrator can send in Slack", nil)
	}
	message := domain.SlackSent{ID: uuid.NewString(), To: to, Text: text}
	message.To, err = s.deps.Post(ctx, rec.ProjectID, message)
	// The chat says what came of it even if the caller has gone.
	recording, cancel := context.WithTimeout(context.WithoutCancel(ctx), recordTimeout)
	defer cancel()
	if err != nil {
		if notInSlack(err) {
			if err := s.deps.Needed(recording, id); err != nil {
				s.deps.Logger.Error("offer Slack in the chat", "session", id, "error", err)
			}
		}
		return "", err
	}
	if err := s.deps.Record(recording, id, message); err != nil {
		s.deps.Logger.Error("show a sent Slack message in the chat", "session", id, "error", err)
	}
	return message.To, nil
}

// notInSlack reports that a send failed because the user has not added the
// orchestrator to Slack, or not linked its computer, which that needs.
func notInSlack(err error) bool {
	var refused *apierr.Error
	return errors.As(err, &refused) && (refused.Code == "SLACK_NO_BOT" || refused.Code == "SLACK_COMPUTER_NOT_LINKED")
}
