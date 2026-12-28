package chatflow

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ErrUsageLimitResetUnknown retains the desktop refusal identity.
var ErrUsageLimitResetUnknown = errors.New("the provider did not report a known usage-limit reset time")

// RetryEligibilityStore reads the prompt and its uniquely linked retry.
type RetryEligibilityStore interface {
	RetryPrompt(context.Context, string, string) (RetryPrompt, error)
	RetryTurnIDForSource(context.Context, string, string) (string, bool, error)
}

// UsageLimitRetryStore reads the latest turn eligible for auto-resume.
type UsageLimitRetryStore interface {
	LatestAutoResumeTurn(context.Context, string) (Turn, error)
}

// ValidateUsageLimitSource checks a failed turn before auto-resume is armed.
func ValidateUsageLimitSource(ctx context.Context, turns RetryEligibilityStore, store UsageLimitRetryStore, source domain.ConversationTurn, sessionID domain.SessionID) error {
	if source.State != domain.TurnStateFailed || source.RolledBackAt != nil || source.UsageLimit == nil || source.HandledBySessionID != sessionID {
		return errors.Errorf("%w: this turn is not an actionable usage-limit failure", ErrUsageLimitAutoResumeInvalid)
	}
	if source.UsageLimit.ResetsAt == nil {
		return ErrUsageLimitResetUnknown
	}
	return ValidateUsageLimitRetry(ctx, turns, store, source, true)
}

// ValidateUsageLimitRetry checks lineage and superseding attempts before a usage-limit retry.
func ValidateUsageLimitRetry(ctx context.Context, turns RetryEligibilityStore, store UsageLimitRetryStore, source domain.ConversationTurn, events bool) error {
	prompt, err := turns.RetryPrompt(ctx, source.ConversationID, source.ID)
	if err != nil {
		return err
	}
	if !prompt.ActiveLineage {
		return ErrRetryStaleBranch
	}
	if prompt.Origin != domain.MessageOriginHuman && (!events || prompt.Origin != domain.MessageOriginAutomation) {
		return ErrTurnNotRetryable
	}
	if source.ProviderTurnID == "" {
		return ErrRetryDeliveryUncertain
	}
	if _, retried, err := turns.RetryTurnIDForSource(ctx, source.ConversationID, source.ID); err != nil {
		return err
	} else if retried {
		return errors.Errorf("%w: this turn already has a retry", ErrUsageLimitAutoResumeInvalid)
	}
	latest, err := store.LatestAutoResumeTurn(ctx, source.ConversationID)
	if err != nil {
		return err
	}
	if latest.ID != source.ID {
		if prompt.Origin == domain.MessageOriginAutomation && latest.State == domain.TurnStateRunning {
			return ErrTurnRunning
		}
		return errors.Errorf("%w: a newer turn superseded this prompt", ErrUsageLimitAutoResumeInvalid)
	}
	return nil
}

// ValidateUsageLimitDispatch rechecks consent, lineage, arm version and account verification before dispatch.
func ValidateUsageLimitDispatch(ctx context.Context, turns RetryEligibilityStore, store UsageLimitRetryStore, source Turn, scope Scope, armVersion int64, now func() time.Time) error {
	if source.ConversationID != scope.ConversationID || source.UsageLimit == nil || !source.UsageLimit.AutoResume {
		return ErrUsageLimitAutoResumeInvalid
	}
	if err := ValidateUsageLimitSource(ctx, turns, store, source, scope.SessionID); err != nil {
		return err
	}
	if source.UsageLimit.ArmVersion != armVersion || source.UsageLimit.RequiresVerification || source.UsageLimit.ResetsAt.After(now()) {
		return domain.ErrConversationAutoResumeNotDue
	}
	return nil
}
