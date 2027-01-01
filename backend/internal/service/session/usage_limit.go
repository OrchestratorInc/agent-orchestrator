package session

import (
	"context"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/ownership"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// UsageLimitAdvisor reads what a usage-limited session's account reports, so
// the refusal can say whether another model or another account would help.
type UsageLimitAdvisor interface {
	SessionLimits(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, refresh bool) (string, domain.AgentAccountLimits, error)
	HandoffTarget(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, model string) (string, error)
}

// SetUsageLimitAdvisor late-binds the account readings a usage-limit refusal uses.
func (s *Service) SetUsageLimitAdvisor(advisor UsageLimitAdvisor) { s.usageLimits = advisor }

// usageLimitAdviceBudget bounds the account reads on a refusal that is already failing.
const usageLimitAdviceBudget = 5 * time.Second

// usageLimitRefreshBudget is the part of it a fresh limits read may take,
// leaving the rest for the cached fallback and the account lookup.
const usageLimitRefreshBudget = 3 * time.Second

// relaunchAPIError maps a failed restore (terminated) or resume, naming the
// model a usage limit is for.
func (s *Service) relaunchAPIError(ctx context.Context, id domain.SessionID, err error, terminated bool, moved *domain.SessionMove) error {
	if errors.Is(err, sessionmanager.ErrSessionMoved) {
		if moved == nil {
			moved = s.lookupActionSession(ctx, id).MovedTo
		}
		if moved != nil && moved.SessionID != "" {
			original := ownership.Own(err, ownership.OwnerHTTP)
			mapped := apierr.Conflict("SESSION_MOVED", fmt.Sprintf("This session continues in Orchestrator Cloud as session %s.", moved.SessionID),
				map[string]any{"orgId": moved.OrgID, "sessionId": moved.SessionID})
			return ownership.Preserve(original, withAPICause(mapped, original))
		}
	}
	if !errors.Is(err, ports.ErrChatUsageLimited) {
		return toAPIError(err)
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), usageLimitAdviceBudget)
	defer cancel()
	rec, found, readErr := s.store.GetSession(ctx, id)
	if readErr != nil || !found || rec.Metadata.Model == "" || s.usageLimits == nil {
		return toAPIError(err)
	}
	model := rec.Metadata.Model
	// The limit just fired, so a cached reading may not show it yet: read fresh,
	// and fall back to the cached reading when the provider cannot answer in time.
	refreshCtx, cancelRefresh := context.WithTimeout(ctx, usageLimitRefreshBudget)
	_, limits, limitsErr := s.usageLimits.SessionLimits(refreshCtx, id, rec.Harness, true)
	cancelRefresh()
	if limitsErr != nil {
		_, limits, limitsErr = s.usageLimits.SessionLimits(ctx, id, rec.Harness, false)
	}
	if limitsErr != nil || !limits.ModelLimited(model) {
		// Account-wide, or AO cannot tell: moving accounts stays the advice.
		return toAPIError(err)
	}
	target, targetErr := s.usageLimits.HandoffTarget(ctx, id, rec.Harness, model)
	otherAccount := targetErr == nil && target != ""
	original := ownership.Own(err, ownership.OwnerHTTP)
	mapped := apierr.Conflict("CHAT_USAGE_LIMITED", modelUsageLimitMessage(model, terminated, otherAccount),
		map[string]any{"model": model, "modelLimited": true, "otherAccount": otherAccount})
	return ownership.Preserve(original, mapped)
}

func modelUsageLimitMessage(model string, terminated, otherAccount bool) string {
	switchModel := "Restore the session on another model"
	if !terminated {
		switchModel = "Terminate the session and restore it on another model"
	}
	if otherAccount {
		switchModel += ", move it to another account"
	}
	return fmt.Sprintf("The %s model reached its usage limit; other models may still have quota. %s, or resume it after the limit resets.", model, switchModel)
}
