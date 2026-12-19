package bot

import (
	"context"
	"fmt"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

// ErrEmptyRequest reports an invocation with nothing to do.
var ErrEmptyRequest = errors.New("tell the bot what to do")

// ErrNoHomeSession reports a bot whose home session is gone.
var ErrNoHomeSession = errors.New("the bot has no home session")

// InvokeInput is one request to a bot. The bot's chat is the only caller
// today. Other apps, and other sessions mentioning the bot, become more
// callers of Invoke, each bringing the context the bot should work from.
type InvokeInput struct {
	// Message is what the caller asks the bot to do.
	Message string
	// From names a caller other than the user in the bot's chat, such as a
	// session or an app. Empty for the chat.
	From string
	// Context is what the caller hands the bot to work on top of, such as a
	// summary of the session that mentioned it. Empty for the chat.
	Context string
}

// Invoke hands a request to the bot's home session. Requests reach it one at
// a time, in order: they go through the home chat's own message queue, so a
// request that arrives while the bot is busy waits for its turn. A stopped home
// session is brought back first. Either way its repo copies are moved to each
// repo's default branch before the request is delivered; if one cannot be,
// the request is not sent.
func (s *Service) Invoke(ctx context.Context, id domain.BotID, in InvokeInput) error {
	message := strings.TrimSpace(in.Message)
	if message == "" {
		return ErrEmptyRequest
	}
	bot, err := s.Get(ctx, id)
	if err != nil {
		return err
	}
	home := bot.HomeSessionID
	if home == "" {
		return ErrNoHomeSession
	}
	rec, found, err := s.store.GetSession(ctx, home)
	if err != nil {
		return err
	}
	if !found {
		return ErrNoHomeSession
	}
	if rec.IsTerminated {
		if err := s.sessions.Restore(ctx, home); err != nil {
			return errors.Errorf("start the home session of bot %s: %w", id, err)
		}
	}
	// Restoring places the copies but lets a stale one through so the home
	// session can start; the sync here does not, for a restored home too.
	if err := s.syncHome(ctx, bot); err != nil {
		// Not sent: the bot would work from stale copies, and a retry after
		// fixing the repo must not queue the request twice.
		return err
	}
	return s.sessions.Send(ctx, home, invocationText(message, in), nil)
}

// invocationText is what the home session receives. A request from the chat
// is the user's words as they are; one from elsewhere says where it came from
// and carries its context.
func invocationText(message string, in InvokeInput) string {
	from := strings.TrimSpace(in.From)
	extra := strings.TrimSpace(in.Context)
	if from == "" && extra == "" {
		return message
	}
	var b strings.Builder
	if from != "" {
		fmt.Fprintf(&b, "Request from %s:\n", from)
	}
	b.WriteString(message)
	if extra != "" {
		b.WriteString("\n\nContext to work from:\n")
		b.WriteString(extra)
	}
	return b.String()
}
