// Package slacksend sends what a user asked their orchestrator to send in Slack.
package slacksend

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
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
	// Offered reports whether AO Cloud offers Slack at all.
	Offered func() bool
	Logger  *slog.Logger
}

// Service sends in Slack for Orchestrator V2 orchestrators.
type Service struct{ deps Deps }

// New constructs a Service.
func New(deps Deps) *Service { return &Service{deps: deps} }

// Send sends text to a Slack channel, or to the user when to is
// domain.SlackToOwner, and returns where it went. Only the orchestrator itself
// may: another session has no say in what goes out in its name.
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
	if caller.From(ctx) != string(id) {
		return "", apierr.Forbidden("SLACK_OWN_ORCHESTRATOR_ONLY", "Only the orchestrator itself can send in Slack, from its own session")
	}
	// An interrupted command must not leave a message in Slack that the chat does not show.
	asking := ctx
	ctx = context.WithoutCancel(ctx)
	offered := s.deps.Offered()
	message := domain.SlackSent{ID: uuid.NewString(), To: to, Text: text}
	message.To, err = s.deps.Post(ctx, rec.ProjectID, message)
	recording, cancel := context.WithTimeout(ctx, recordTimeout)
	defer cancel()
	if err != nil {
		if asking.Err() != nil {
			s.deps.Logger.Warn("a Slack message failed after its command was interrupted", "session", id, "message", message.ID, "error", err)
		}
		code := refusal(err)
		if code == "SLACK_COMPUTER_NOT_LINKED" && !offered {
			return "", apierr.Unavailable("SLACK_SEND_UNAVAILABLE", "Not sent: this computer is not linked to an AO account that has Slack.")
		}
		if (code == "SLACK_NO_BOT" || code == "SLACK_COMPUTER_NOT_LINKED") && offered {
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

func refusal(err error) string {
	var refused *apierr.Error
	if !errors.As(err, &refused) {
		return ""
	}
	return refused.Code
}
