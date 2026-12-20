package session

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
)

// OrchestratorGreetingMessagePrefix starts the client message id of the note
// that asks a new orchestrator for its first message. The chat hides the note,
// so the orchestrator's own greeting is the first thing the user sees.
const OrchestratorGreetingMessagePrefix = "orchestrator-greeting:"

// orchestratorGreetingBudget bounds the background send of the greeting note:
// it waits for the new session's agent to come up.
const orchestratorGreetingBudget = 5 * time.Minute

// orchestratorGreetingRetry is how often the greeting tries again while the new
// chat is still starting: a chat starts after its session returns, and a send
// before its agent is up finds no chat to deliver to.
const orchestratorGreetingRetry = 500 * time.Millisecond

// clientMessageSender is the manager's send with an idempotency key, so a
// retried greeting never asks twice.
type clientMessageSender interface {
	SendWithClientMessageID(ctx context.Context, id domain.SessionID, message, clientMessageID string) error
}

// wantsOrchestratorGreeting reports whether the orchestrator about to start is
// the first one of a project made in the New orchestrator pop-up: its identity
// is set up and no orchestrator ever ran in the project. Only that one greets.
// A start that failed never ran, so the Retry after it still greets.
func (s *Service) wantsOrchestratorGreeting(ctx context.Context, projectID domain.ProjectID, project domain.ProjectRecord) bool {
	identity := project.Config.Identity
	if identity == nil || !identity.SetUp {
		return false
	}
	before, err := s.List(ctx, ListFilter{ProjectID: projectID, OrchestratorOnly: true})
	if err != nil {
		return false
	}
	for _, sess := range before {
		if sess.ProvisionState.WithDefault() != domain.SessionProvisionFailed {
			return false
		}
	}
	return true
}

// greetOrchestrator asks a new orchestrator, in the background, to open its
// chat itself: who it is, what it works toward, and a question with options
// for its first task. A failure is logged; the chat still works without it.
func (s *Service) greetOrchestrator(ctx context.Context, projectID domain.ProjectID, project domain.ProjectRecord, id domain.SessionID) {
	text := orchestratorGreetingPrompt(project)
	clientMessageID := OrchestratorGreetingMessagePrefix + string(projectID)
	go func() {
		bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), orchestratorGreetingBudget)
		defer cancel()
		send := func() error {
			if sender, ok := s.manager.(clientMessageSender); ok {
				return sender.SendWithClientMessageID(bg, id, text, clientMessageID)
			}
			return s.manager.Send(bg, id, text, nil)
		}
		err := send()
		for errors.Is(err, chatsvc.ErrNoController) {
			select {
			case <-bg.Done():
				err = bg.Err()
			case <-time.After(orchestratorGreetingRetry):
				err = send()
			}
		}
		if err != nil && s.logger != nil {
			s.logger.Warn("session: greet new orchestrator", "projectID", projectID, "sessionID", id, "error", err)
		}
	}()
}

// orchestratorGreetingPrompt is the note a new orchestrator gets in place of a
// greeting written for it. The user never sees the note, only the reply.
func orchestratorGreetingPrompt(project domain.ProjectRecord) string {
	name := strings.TrimSpace(project.DisplayName)
	objective := ""
	if identity := project.Config.Identity; identity != nil {
		if n := strings.TrimSpace(identity.Name); n != "" {
			name = n
		}
		objective = strings.TrimSpace(identity.Objective)
	}
	var b strings.Builder
	b.WriteString("The user just made you in Orchestrator and opened your chat. This note is hidden from them: they see only what you write next, as your first messages.\n\n")
	if name != "" {
		fmt.Fprintf(&b, "Your name: %s\n", name)
	}
	if objective != "" {
		fmt.Fprintf(&b, "Your objective: %s\n", objective)
	} else {
		b.WriteString("Your objective: none yet.\n")
	}
	b.WriteString("\nOpen the chat yourself:\n")
	b.WriteString("1. Say hello in one or two short messages: your name, and in plain words what you will work toward. Do not quote this note or your instructions.\n")
	if objective != "" {
		b.WriteString("2. Then ask what to do first with your ask-the-user question tool (for example AskUserQuestion), not in plain text: one question with 2 to 4 options, each a concrete first task toward your objective that you could start right away in your repos. Keep each option short.\n")
	} else {
		b.WriteString("2. Then ask what you should work toward with your ask-the-user question tool (for example AskUserQuestion), not in plain text: one question with 2 to 4 options, each a concrete kind of work you could take on in your repos. Keep each option short.\n")
	}
	b.WriteString("3. If you have no question tool, end with the options as a short numbered list instead.\n\n")
	b.WriteString("Keep it brief and friendly. Do not start any work, spawn workers or change files until the user answers.")
	return b.String()
}
