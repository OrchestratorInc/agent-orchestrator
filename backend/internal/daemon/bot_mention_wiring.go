package daemon

import (
	"context"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
)

func joinUserMessageNotes(hooks ...chatsvc.OrchestratorUserMessage) chatsvc.OrchestratorUserMessage {
	return func(ctx context.Context, orchestrator domain.SessionRecord) (string, func(bool)) {
		var notes []string
		accepted := make([]func(bool), 0, len(hooks))
		for _, hook := range hooks {
			note, done := hook(ctx, orchestrator)
			if note != "" {
				notes = append(notes, note)
			}
			accepted = append(accepted, done)
		}
		return strings.Join(notes, "\n\n"), func(noteSent bool) {
			for _, done := range accepted {
				done(noteSent)
			}
		}
	}
}
