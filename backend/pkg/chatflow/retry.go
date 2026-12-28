package chatflow

import (
	"cmp"
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ErrTurnNotRetryable reports a turn that cannot be retried: it is not part of
// this conversation, not failed, was rolled back, or carries no durable human or
// event prompt to send again.
var ErrTurnNotRetryable = errors.New("turn is not retryable")

// ErrRetryStaleBranch reports a durable failed turn that is no longer visible
// on the conversation's active branch. Retrying it would inject abandoned
// history into the provider thread the user is currently viewing.
var ErrRetryStaleBranch = errors.New("turn is not on the active conversation branch")

// ErrRetryDeliveryUncertain reports a failed turn whose dispatch was never
// acknowledged by the provider. Settling it failed was AO's safe guess rather
// than a fact about delivery: the provider may have accepted the work. Because
// a retry re-sends the prompt as a new turn, an uncertain source could execute
// it twice, so these turns are refused until delivery is confirmed.
var ErrRetryDeliveryUncertain = errors.New("turn was never confirmed as delivered to the provider")

// ErrRetryContentInvalid reports durable structured prompt content that can no
// longer be reconstructed safely. Retrying must fail clearly rather than drop
// an attachment or hand corrupt data to the provider.
var ErrRetryContentInvalid = errors.New("stored retry content is invalid")

// ErrRetryUnsupported reports structured prompt content the current provider
// cannot accept. This can happen after an in-place agent switch: the failed
// prompt remains visible, but the new provider may negotiate fewer capabilities.
var ErrRetryUnsupported = errors.New("current agent cannot retry this prompt content")

// ErrUsageLimitAutoResumeInvalid rejects a source that cannot safely resume.
var ErrUsageLimitAutoResumeInvalid = errors.New("usage-limit auto-resume is unavailable")

// ErrTurnRunning retains the desktop refusal identity.
var ErrTurnRunning = errors.New("cannot roll back while a turn is running")

// RetryClientMessagePrefix identifies newly created retry attempts.
const RetryClientMessagePrefix = "retry-attempt/"

// RetryPrompt is the existing desktop chat type.
type RetryPrompt = domain.RetryPrompt

// RetryStore records uniquely linked retry attempts.
type RetryStore interface {
	TurnByID(context.Context, string) (Turn, error)
	RetryPrompt(context.Context, string, string) (RetryPrompt, error)
	RetryTurnIDForSource(context.Context, string, string) (string, bool, error)
	AppendRetryUserMessage(context.Context, string, SessionID, string, StoredMessage, string, string, time.Time) (bool, error)
	AppendReviewRetryUserMessage(context.Context, string, SessionID, string, string, StoredMessage, string, string, time.Time) (bool, error)
}

// RetryOperations supplies current settings, content and dispatch effects.
type RetryOperations struct {
	Handoff         func() bool
	RefreshActive   func() bool
	Busy            func() bool
	Blocked         func(context.Context) error
	Continuation    func(context.Context, Turn) (RetryPrompt, error)
	Content         func(string) ([]Content, error)
	RestoreOverflow func(context.Context, string) error
	Now             func() time.Time
	NewID           func() string
	AutoResume      func(context.Context, StoredMessage, string, string, int64, time.Time) (bool, error)
	Dispatch        func(context.Context, string, Message, time.Time, bool, []string, []string) (Turn, error)
	Resolved        func(Turn, string)
}

// Retrier applies desktop failed-turn retry rules.
type Retrier struct {
	Scope      Scope
	Store      RetryStore
	Operations RetryOperations
}

// Retry validates and records one retry before dispatch.
func (r Retrier) Retry(ctx context.Context, turnID string, armVersion *int64, resolution string) (domain.ConversationTurn, error) {
	if r.Operations.Handoff() || r.Operations.RefreshActive() {
		return domain.ConversationTurn{}, ErrControllerHandoff
	}

	source, err := r.Store.TurnByID(ctx, turnID)
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	if source.ConversationID != r.Scope.ConversationID {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", domain.ErrNoConversationTurn, turnID)
	}
	if source.State != domain.TurnStateFailed || source.RolledBackAt != nil {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrTurnNotRetryable, turnID)
	}

	prompt, err := r.Store.RetryPrompt(ctx, r.Scope.ConversationID, turnID)
	if errors.Is(err, domain.ErrNoConversationTurn) {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrTurnNotRetryable, turnID)
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("read retry prompt %s: %w", turnID, err)
	}
	if !prompt.ActiveLineage {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrRetryStaleBranch, turnID)
	}
	// An event's prompt (a review comment, a CI failure, an orchestrator message)
	// is sent again as it was, like a human one: a turn it started that failed on
	// a timeout or a dropped connection is otherwise stuck with no way to finish.
	// A limited one resumes through its continuation below instead.
	limitedEvent := prompt.Origin == domain.MessageOriginAutomation && source.UsageLimit != nil
	if prompt.Origin != domain.MessageOriginHuman && prompt.Origin != domain.MessageOriginAutomation {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrTurnNotRetryable, turnID)
	}

	// A dispatch the provider never acknowledged may still have been accepted:
	// settling it failed was AO's safe guess, not a fact about delivery.
	// Re-dispatching such a prompt could run the work twice, which is the one
	// outcome a retry must never have. Refuse until the caller confirms.
	if source.ProviderTurnID == "" {
		return domain.ConversationTurn{}, errors.Errorf("%w: %s", ErrRetryDeliveryUncertain, turnID)
	}

	// The replay check comes before the busy check on purpose: returning an
	// already-recorded attempt must stay true even while that attempt runs.
	if existingID, found, lookupErr := r.Store.RetryTurnIDForSource(ctx, r.Scope.ConversationID, turnID); lookupErr != nil {
		return domain.ConversationTurn{}, lookupErr
	} else if found {
		existing, existingErr := r.Store.TurnByID(ctx, existingID)
		if existingErr != nil {
			return domain.ConversationTurn{}, existingErr
		}
		return existing, nil
	}

	if r.Operations.Busy() {
		return domain.ConversationTurn{}, ErrTurnRunning
	}
	// A new attempt is refused before it is recorded while the provider cannot
	// take it, so the retry stays available for once it can.
	if err := r.Operations.Blocked(ctx); err != nil {
		return domain.ConversationTurn{}, err
	}

	relayed := prompt.AuthoredByUser && cmp.Or(prompt.ProviderInputText, prompt.Text) == prompt.Text
	if limitedEvent && !relayed {
		if prompt, err = r.Operations.Continuation(ctx, source); err != nil {
			return domain.ConversationTurn{}, err
		}
	}
	content, err := r.Operations.Content(prompt.DeliveryContentJSON)
	if err != nil {
		return domain.ConversationTurn{}, err
	}
	if prompt.ProviderInputText != "" {
		prompt.Text = prompt.ProviderInputText
	}
	if err := r.Operations.RestoreOverflow(ctx, prompt.Text+"\n"+prompt.DeliveryContentJSON); err != nil {
		return domain.ConversationTurn{}, err
	}

	now := r.Operations.Now()
	newTurnID := r.Operations.NewID()
	key := RetryClientMessagePrefix + newTurnID
	retryMessage := domain.ConversationMessage{
		ID:                  r.Operations.NewID(),
		Text:                prompt.Text,
		Origin:              prompt.Origin,
		ClientMessageID:     key,
		DeliveryContentJSON: prompt.DeliveryContentJSON,
		Continuation:        prompt.Continuation,
		AuthoredByUser:      prompt.AuthoredByUser,
	}
	var created bool
	if armVersion != nil {
		if r.Operations.AutoResume == nil {
			return domain.ConversationTurn{}, ErrUsageLimitAutoResumeInvalid
		}
		created, err = r.Operations.AutoResume(ctx, retryMessage, newTurnID, turnID, *armVersion, now)
	} else if r.Scope.ReviewID == "" {
		created, err = r.Store.AppendRetryUserMessage(ctx, r.Scope.ConversationID, r.Scope.SessionID, r.Scope.Generation, retryMessage, newTurnID, turnID, now)
	} else {
		created, err = r.Store.AppendReviewRetryUserMessage(ctx, r.Scope.ConversationID, r.Scope.SessionID, r.Scope.ReviewID, r.Scope.Generation, retryMessage, newTurnID, turnID, now)
	}
	if err != nil {
		return domain.ConversationTurn{}, errors.Errorf("record retried message: %w", err)
	}
	if !created {
		// Lost a race with a concurrent identical click. Report the turn it
		// created rather than opening a second one.
		if existingID, found, lookupErr := r.Store.RetryTurnIDForSource(ctx, r.Scope.ConversationID, turnID); lookupErr == nil && found {
			if existing, existingErr := r.Store.TurnByID(ctx, existingID); existingErr == nil {
				return existing, nil
			}
		}
		return domain.ConversationTurn{}, ErrTurnNotRetryable
	}
	turn, err := r.Operations.Dispatch(ctx, newTurnID, ports.ChatUserMessage{
		Text:            prompt.Text,
		Continuation:    prompt.Continuation,
		Content:         content,
		Origin:          prompt.Origin,
		AuthoredByUser:  prompt.AuthoredByUser,
		ClientMessageID: key,
	}, now, false, nil, nil)
	if err == nil {
		r.Operations.Resolved(source, resolution)
	}
	return turn, err
}
