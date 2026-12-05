package automation

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// maxPendingManualRun keeps Run now from stacking runs: one waits at most.
const maxPendingManualRun = 1

// RunNow queues one run of an automation now, outside its schedule or hook.
// The scheduler starts it on its next pass, after any run already in flight.
func (s *Service) RunNow(ctx context.Context, id domain.AutomationID) (domain.AutomationRun, error) {
	store, ok := s.store.(callStore)
	if !ok {
		return domain.AutomationRun{}, apierr.Internal("AUTOMATION_RUN_FAILED", "Failed to start automation run")
	}
	rec, err := s.definition(ctx, id)
	if err != nil {
		return domain.AutomationRun{}, err
	}
	if rec.ProjectID != "" {
		project, found, err := s.store.GetProject(ctx, string(rec.ProjectID))
		if err != nil {
			return domain.AutomationRun{}, apierr.Internal("AUTOMATION_RUN_FAILED", "Failed to start automation run")
		}
		if !found || !project.ArchivedAt.IsZero() {
			return domain.AutomationRun{}, apierr.NotFound("AUTOMATION_NOT_FOUND", "Unknown automation")
		}
	}
	if !rec.Enabled {
		return domain.AutomationRun{}, apierr.Conflict("AUTOMATION_DISABLED", "Turn this automation on to run it", nil)
	}
	now := s.clock().UTC()
	run := domain.AutomationRun{
		ID: domain.AutomationRunID("automation-run-" + s.newID()), AutomationID: rec.ID,
		ScheduledFor: now, Status: domain.AutomationRunPending, CreatedAt: now, UpdatedAt: now,
	}
	if rec.Trigger == domain.AutomationTriggerCall {
		// No request started this run, so its placeholders fill as an empty call's would.
		prompt := fillHookTemplate(rec.Prompt, hookData(CallInput{}), "hook-data")
		if strings.TrimSpace(prompt) == "" {
			return domain.AutomationRun{}, apierr.Invalid("AUTOMATION_PROMPT_EMPTY", "This automation's prompt is empty without a request", nil)
		}
		run.Prompt = prompt
	}
	status, err := store.InsertCalledAutomationRun(ctx, run, now, maxPendingManualRun)
	if err != nil {
		return domain.AutomationRun{}, apierr.Internal("AUTOMATION_RUN_FAILED", "Failed to start automation run")
	}
	switch status {
	case domain.AutomationCallDisabled:
		return domain.AutomationRun{}, apierr.Conflict("AUTOMATION_DISABLED", "Turn this automation on to run it", nil)
	case domain.AutomationCallQueueFull:
		return domain.AutomationRun{}, apierr.Conflict("AUTOMATION_RUN_WAITING", "A run of this automation is already starting", nil)
	}
	s.wake()
	return run, nil
}
