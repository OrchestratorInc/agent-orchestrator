package automation

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/pkg/hookcall"
)

type callStore interface {
	GetAutomationByHookKey(context.Context, string) (domain.Automation, bool, error)
	InsertCalledAutomationRun(context.Context, domain.AutomationRun, time.Time, int64) (domain.AutomationCallStatus, error)
}

// CallInput is one request that reached /hooks/<key>.
type CallInput = hookcall.Input

// CallResult reports how a hook call was handled.
type CallResult struct {
	Status domain.AutomationCallStatus
	RunID  domain.AutomationRunID
}

// Kicks fires after a hook call queues a run or a run launches.
func (s *Service) Kicks() <-chan struct{} { return s.kick }

func (s *Service) wake() {
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

// Call checks a hook request against its automation and queues a run with the
// prompt filled from the request.
func (s *Service) Call(ctx context.Context, key string, in CallInput) (CallResult, error) {
	store, ok := s.store.(callStore)
	if !ok {
		return CallResult{}, apierr.Internal("HOOK_CALL_FAILED", "Failed to handle hook call")
	}
	rec, found, err := store.GetAutomationByHookKey(ctx, key)
	if err != nil {
		return CallResult{}, apierr.Internal("HOOK_CALL_FAILED", "Failed to handle hook call")
	}
	if found && rec.ProjectID != "" {
		project, ok, err := s.store.GetProject(ctx, string(rec.ProjectID))
		if err != nil {
			return CallResult{}, apierr.Internal("HOOK_CALL_FAILED", "Failed to handle hook call")
		}
		found = ok && project.ArchivedAt.IsZero()
	}
	if !found || rec.Trigger != domain.AutomationTriggerCall {
		return CallResult{}, apierr.NotFound("HOOK_NOT_FOUND", "Unknown hook")
	}
	if rec.HookSecret != "" && !hookcall.ValidSignature(rec.HookSecret, in.Headers.Get(rec.HookSignatureHeader), in.Body) {
		return CallResult{}, apierr.Forbidden("INVALID_SIGNATURE", "Signature does not match")
	}
	if !rec.Enabled {
		return CallResult{}, apierr.Conflict("HOOK_DISABLED", "This automation is turned off", nil)
	}
	data := hookcall.Data(in)
	matched, err := hookcall.Match(rec.HookFilters, data)
	if err != nil {
		return CallResult{}, apierr.Internal("HOOK_CALL_FAILED", "Failed to handle hook call")
	}
	if !matched {
		return CallResult{Status: domain.AutomationCallIgnored}, nil
	}
	prompt := hookcall.Fill(rec.Prompt, data)
	if prompt == "" {
		return CallResult{Status: domain.AutomationCallIgnored}, nil
	}
	if len(prompt) > hookcall.MaxPromptBytes {
		return CallResult{}, apierr.Invalid("HOOK_PROMPT_TOO_LARGE", "The filled prompt is larger than 64 KiB", nil)
	}
	dedupe := hookcall.DedupeKey(rec.HookDedupeKey, data)
	now := s.clock().UTC()
	run := domain.AutomationRun{
		ID: domain.AutomationRunID("automation-run-" + s.newID()), AutomationID: rec.ID,
		ScheduledFor: now, Status: domain.AutomationRunPending, CreatedAt: now, UpdatedAt: now,
		Prompt: prompt, DedupeKey: dedupe,
	}
	status, err := store.InsertCalledAutomationRun(ctx, run, now.Add(-hookcall.DedupeWindow), hookcall.MaxPending)
	if err != nil {
		return CallResult{}, apierr.Internal("HOOK_CALL_FAILED", "Failed to handle hook call")
	}
	switch status {
	case domain.AutomationCallMissing:
		return CallResult{}, apierr.NotFound("HOOK_NOT_FOUND", "Unknown hook")
	case domain.AutomationCallDisabled:
		return CallResult{}, apierr.Conflict("HOOK_DISABLED", "This automation is turned off", nil)
	case domain.AutomationCallQueueFull:
		return CallResult{}, apierr.TooManyRequests("QUEUE_FULL", "Too many runs are already waiting for this automation")
	case domain.AutomationCallAccepted:
		s.wake()
		return CallResult{Status: status, RunID: run.ID}, nil
	}
	return CallResult{Status: status}, nil
}
