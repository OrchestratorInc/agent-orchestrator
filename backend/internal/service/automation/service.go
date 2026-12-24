package automation

import (
	"context"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/pkg/hookcall"
)

const (
	maxDisplayNameRunes = 120
	maxPromptBytes      = 100 << 10
)

// Store is the persistence surface needed for definition management.
type Store interface {
	GetProject(context.Context, string) (domain.ProjectRecord, bool, error)
	CreateAutomation(context.Context, domain.Automation) (domain.Automation, error)
	GetAutomation(context.Context, domain.AutomationID) (domain.Automation, bool, error)
	ListAutomations(context.Context, domain.AutomationFilter) (domain.AutomationPage, error)
	UpdateAutomation(context.Context, domain.Automation) (bool, error)
	DeleteAutomation(context.Context, domain.AutomationID) (bool, error)
	ListAutomationRuns(context.Context, domain.AutomationRunFilter) (domain.AutomationRunPage, error)
	ListLatestAutomationRuns(context.Context, []domain.AutomationID) (map[domain.AutomationID]domain.AutomationRun, error)
	ListActiveAutomationRuns(context.Context) ([]domain.AutomationRun, error)
}

// Deps are the automation service's injectable dependencies.
type Deps struct {
	Store     Store
	Telemetry ports.EventSink
	// Spawner is the existing daemon session service; automations do not add a
	// second launch path.
	Spawner SessionSpawner
	Logger  *slog.Logger
	Clock   func() time.Time
	NewID   func() string
}

// Service owns automation validation and scheduling behavior.
type Service struct {
	store     Store
	telemetry ports.EventSink
	spawner   SessionSpawner
	logger    *slog.Logger
	clock     func() time.Time
	newID     func() string
	kick      chan struct{}
}

// New constructs the daemon-owned automation service.
func New(deps Deps) *Service {
	if deps.Clock == nil {
		deps.Clock = time.Now
	}
	if deps.NewID == nil {
		deps.NewID = uuid.NewString
	}
	if deps.Logger == nil {
		deps.Logger = slog.Default()
	}
	return &Service{store: deps.Store, telemetry: deps.Telemetry, spawner: deps.Spawner, logger: deps.Logger, clock: deps.Clock, newID: deps.NewID, kick: make(chan struct{}, 1)}
}

// CreateInput is the validated user intent for one recurring definition.
type CreateInput struct {
	OwnerID     string
	OwnerName   string
	ProjectID   domain.ProjectID
	DisplayName string
	Prompt      string
	TemplateID  string
	UseCase     string
	Kind        domain.SessionKind
	Harness     domain.AgentHarness
	Model       string
	Mode        string
	Effort      string
	RRule       string
	Cron        string
	Timezone    string
	Enabled     *bool

	Trigger             string
	HookSecret          string
	HookSignatureHeader string
	HookFilters         []string
	HookDedupeKey       string
	ContinueSession     *bool
}

// UpdateInput distinguishes omitted fields from explicit false/empty values.
// Supplying either schedule source replaces the schedule atomically.
type UpdateInput struct {
	OwnerID     string
	OwnerName   string
	DisplayName *string
	Prompt      *string
	UseCase     *string
	Kind        *domain.SessionKind
	Harness     *domain.AgentHarness
	Model       *string
	Mode        *string
	Effort      *string
	RRule       *string
	Cron        *string
	Timezone    *string
	Enabled     *bool

	HookSecret          *string
	HookSignatureHeader *string
	HookFilters         *[]string
	HookDedupeKey       *string
	ContinueSession     *bool
}

// Create validates, canonicalizes, and persists an automation definition.
func (s *Service) Create(ctx context.Context, input CreateInput) (domain.Automation, error) {
	if s.store == nil {
		return domain.Automation{}, apierr.Internal("AUTOMATION_CREATE_FAILED", "Failed to create automation")
	}
	if input.TemplateID == "" {
		input.TemplateID = domain.AutomationTemplateCustom
	}
	if input.UseCase == "" {
		input.UseCase = domain.AutomationUseCaseUnknown
	}
	if !domain.ValidAutomationTemplateID(input.TemplateID) {
		return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_TEMPLATE", "Unknown automation template", nil)
	}
	if !domain.ValidAutomationUseCase(input.UseCase) {
		return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_USE_CASE", "Unknown automation use case", nil)
	}
	if input.ProjectID == "" {
		if err := validateScratchpad(input.Kind, input.Harness); err != nil {
			return domain.Automation{}, err
		}
	} else {
		project, ok, err := s.store.GetProject(ctx, string(input.ProjectID))
		if err != nil {
			return domain.Automation{}, apierr.Internal("AUTOMATION_CREATE_FAILED", "Failed to create automation")
		}
		if !ok || !project.ArchivedAt.IsZero() {
			return domain.Automation{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
		}
	}
	displayName := strings.TrimSpace(input.DisplayName)
	if displayName == "" || utf8.RuneCountInString(displayName) > maxDisplayNameRunes {
		return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_NAME", "Automation name must be between 1 and 120 characters", nil)
	}
	prompt := strings.TrimSpace(input.Prompt)
	if prompt == "" || len(prompt) > maxPromptBytes {
		return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_PROMPT", "Automation prompt must be between 1 byte and 100 KiB", nil)
	}
	if input.Kind != domain.KindWorker && input.Kind != domain.KindOrchestrator {
		return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_KIND", "Automation kind must be worker or orchestrator", nil)
	}
	if input.Harness != "" && !input.Harness.IsKnown() {
		return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_HARNESS", "Unknown automation harness", nil)
	}
	if err := s.checkEffort(ctx, domain.Automation{ProjectID: input.ProjectID, Kind: input.Kind, Harness: input.Harness, Effort: input.Effort}); err != nil {
		return domain.Automation{}, err
	}
	now := s.clock().UTC()
	schedule := Schedule{NextRunAt: now}
	var err error
	hookKey := ""
	switch input.Trigger {
	case "", domain.AutomationTriggerSchedule:
		input.Trigger = domain.AutomationTriggerSchedule
		if input.HookSecret != "" || input.HookSignatureHeader != "" || len(input.HookFilters) > 0 || input.HookDedupeKey != "" {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_HOOK", "Hook settings only apply to an automation that runs when called", nil)
		}
		if schedule, err = CanonicalizeSchedule(ScheduleInput{
			RRule: input.RRule, Cron: input.Cron, Timezone: input.Timezone,
		}, now); err != nil {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_SCHEDULE", err.Error(), nil)
		}
	case domain.AutomationTriggerCall:
		if input.RRule != "" || input.Cron != "" || input.Timezone != "" {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_SCHEDULE", "An automation that runs when called has no schedule", nil)
		}
		input.HookSignatureHeader = strings.TrimSpace(input.HookSignatureHeader)
		if err := hookcall.Validate(input.HookSecret, input.HookSignatureHeader, input.HookFilters, input.HookDedupeKey); err != nil {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_HOOK", err.Error(), nil)
		}
		if len(prompt) > hookcall.MaxPromptBytes {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_PROMPT", "A prompt for an automation that runs when called must be 64 KiB or fewer", nil)
		}
		hookKey = hookcall.NewKey()
	default:
		return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_TRIGGER", "Trigger must be schedule or call", nil)
	}
	enabled := true
	if input.Enabled != nil {
		enabled = *input.Enabled
	}
	rec := domain.Automation{
		ID:          domain.AutomationID("automation-" + s.newID()),
		OwnerID:     input.OwnerID,
		OwnerName:   input.OwnerName,
		ProjectID:   input.ProjectID,
		DisplayName: displayName,
		Prompt:      prompt,
		TemplateID:  input.TemplateID,
		UseCase:     input.UseCase,
		Kind:        input.Kind,
		Harness:     input.Harness,
		Model:       strings.TrimSpace(input.Model),
		Mode:        strings.TrimSpace(input.Mode),
		Effort:      strings.TrimSpace(input.Effort),
		RRuleText:   schedule.RRuleText,
		Timezone:    schedule.Timezone,
		Enabled:     enabled,
		NextRunAt:   schedule.NextRunAt,
		CreatedAt:   now,
		UpdatedAt:   now,

		Trigger:             input.Trigger,
		HookKey:             hookKey,
		HookSecret:          input.HookSecret,
		HookSignatureHeader: input.HookSignatureHeader,
		HookFilters:         input.HookFilters,
		HookDedupeKey:       input.HookDedupeKey,
		ContinueSession:     input.ContinueSession != nil && *input.ContinueSession,
	}
	created, err := s.store.CreateAutomation(ctx, rec)
	if err != nil {
		return domain.Automation{}, apierr.Internal("AUTOMATION_CREATE_FAILED", "Failed to create automation")
	}
	if s.telemetry != nil {
		s.telemetry.Emit(context.WithoutCancel(ctx), ports.TelemetryEvent{
			Name: "ao.automation.created", Source: "automation_service", OccurredAt: now,
			Level:   ports.TelemetryLevelInfo,
			Payload: map[string]any{"template_id": created.TemplateID, "use_case": created.UseCase},
		})
	}
	return created, nil
}

// Get returns one automation definition with its latest and active runs.
func (s *Service) Get(ctx context.Context, id domain.AutomationID) (domain.Automation, error) {
	rec, err := s.definition(ctx, id)
	if err != nil {
		return domain.Automation{}, err
	}
	latest, err := s.store.ListLatestAutomationRuns(ctx, []domain.AutomationID{id})
	if err != nil {
		return domain.Automation{}, apierr.Internal("AUTOMATION_READ_FAILED", "Failed to read automation")
	}
	if run, found := latest[id]; found {
		rec.LatestRun = &run
	}
	active, err := s.store.ListActiveAutomationRuns(ctx)
	if err != nil {
		return domain.Automation{}, apierr.Internal("AUTOMATION_READ_FAILED", "Failed to read automation")
	}
	for _, run := range active {
		if run.AutomationID == id {
			rec.ActiveRun = &run
		}
	}
	return rec, nil
}

// definition returns one automation definition without the run projections Get
// adds, for callers that only need its settings.
func (s *Service) definition(ctx context.Context, id domain.AutomationID) (domain.Automation, error) {
	rec, ok, err := s.store.GetAutomation(ctx, id)
	if err != nil {
		return domain.Automation{}, apierr.Internal("AUTOMATION_READ_FAILED", "Failed to read automation")
	}
	if !ok {
		return domain.Automation{}, apierr.NotFound("AUTOMATION_NOT_FOUND", "Unknown automation")
	}
	return rec, nil
}

// List returns a normalized page of definitions.
func (s *Service) List(ctx context.Context, filter domain.AutomationFilter) (domain.AutomationPage, error) {
	if filter.Limit == 0 {
		filter.Limit = 50
	}
	if filter.Limit < 0 || filter.Limit > 100 || filter.Offset < 0 {
		return domain.AutomationPage{}, apierr.Invalid("INVALID_PAGINATION", "Limit must be between 1 and 100 and offset cannot be negative", nil)
	}
	page, err := s.store.ListAutomations(ctx, filter)
	if err != nil {
		return domain.AutomationPage{}, apierr.Internal("AUTOMATION_LIST_FAILED", "Failed to list automations")
	}
	ids := make([]domain.AutomationID, 0, len(page.Items))
	for _, item := range page.Items {
		ids = append(ids, item.ID)
	}
	latest, err := s.store.ListLatestAutomationRuns(ctx, ids)
	if err != nil {
		return domain.AutomationPage{}, apierr.Internal("AUTOMATION_LIST_FAILED", "Failed to list automations")
	}
	activeRuns, err := s.store.ListActiveAutomationRuns(ctx)
	if err != nil {
		return domain.AutomationPage{}, apierr.Internal("AUTOMATION_LIST_FAILED", "Failed to list automations")
	}
	active := make(map[domain.AutomationID]domain.AutomationRun, len(activeRuns))
	for _, run := range activeRuns {
		active[run.AutomationID] = run
	}
	for i := range page.Items {
		if run, ok := latest[page.Items[i].ID]; ok {
			latestRun := run
			page.Items[i].LatestRun = &latestRun
		}
		if run, ok := active[page.Items[i].ID]; ok {
			activeRun := run
			page.Items[i].ActiveRun = &activeRun
		}
	}
	return page, nil
}

// Update validates a partial definition update and recomputes the next future
// occurrence when a schedule changes or a disabled definition is re-enabled.
func (s *Service) Update(ctx context.Context, id domain.AutomationID, input UpdateInput) (domain.Automation, error) {
	rec, err := s.Get(ctx, id)
	if err != nil {
		return domain.Automation{}, err
	}
	if input.UseCase != nil {
		if !domain.ValidAutomationUseCase(*input.UseCase) {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_USE_CASE", "Unknown automation use case", nil)
		}
		rec.UseCase = *input.UseCase
	}
	if input.DisplayName != nil {
		rec.DisplayName = strings.TrimSpace(*input.DisplayName)
		if rec.DisplayName == "" || utf8.RuneCountInString(rec.DisplayName) > maxDisplayNameRunes {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_NAME", "Automation name must be between 1 and 120 characters", nil)
		}
	}
	if input.Prompt != nil {
		rec.Prompt = strings.TrimSpace(*input.Prompt)
		if rec.Prompt == "" || len(rec.Prompt) > maxPromptBytes {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_PROMPT", "Automation prompt must be between 1 byte and 100 KiB", nil)
		}
	}
	kindChanged := false
	if input.Kind != nil {
		if *input.Kind != domain.KindWorker && *input.Kind != domain.KindOrchestrator {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_KIND", "Automation kind must be worker or orchestrator", nil)
		}
		kindChanged = rec.Kind != *input.Kind
		rec.Kind = *input.Kind
	}
	if input.Harness != nil {
		if *input.Harness != "" && !input.Harness.IsKnown() {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_HARNESS", "Unknown automation harness", nil)
		}
		if rec.Harness != *input.Harness {
			// Model capabilities belong to the harness; explicit replacements below survive.
			rec.Model, rec.Mode, rec.Effort = "", "", ""
		}
		rec.Harness = *input.Harness
	}
	if rec.ProjectID == "" {
		if err := validateScratchpad(rec.Kind, rec.Harness); err != nil {
			return domain.Automation{}, err
		}
	}
	if input.Model != nil {
		rec.Model = strings.TrimSpace(*input.Model)
	}
	if input.Mode != nil {
		rec.Mode = strings.TrimSpace(*input.Mode)
	}
	if input.Effort != nil {
		rec.Effort = strings.TrimSpace(*input.Effort)
		// Check against the harness the update leaves. A harness change without
		// an effort clears it above, and an update that leaves effort alone
		// keeps a stored value as it is, so renaming never starts failing.
		if err := s.checkEffort(ctx, rec); err != nil {
			return domain.Automation{}, err
		}
	} else if kindChanged {
		// A kept effort that the new kind's runs would always refuse fails
		// the update rather than every later run.
		if err := s.checkEffortMode(ctx, rec); err != nil {
			return domain.Automation{}, err
		}
	}
	now := s.clock().UTC()
	scheduleChanged := input.RRule != nil || input.Cron != nil || input.Timezone != nil
	hookChanged := input.HookSecret != nil || input.HookSignatureHeader != nil || input.HookFilters != nil || input.HookDedupeKey != nil
	called := rec.Trigger == domain.AutomationTriggerCall
	if called && len(rec.Prompt) > hookcall.MaxPromptBytes {
		return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_PROMPT", "A prompt for an automation that runs when called must be 64 KiB or fewer", nil)
	}
	if called && scheduleChanged {
		return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_SCHEDULE", "An automation that runs when called has no schedule", nil)
	}
	if !called && hookChanged {
		return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_HOOK", "Hook settings only apply to an automation that runs when called", nil)
	}
	if hookChanged {
		if input.HookSecret != nil {
			rec.HookSecret = *input.HookSecret
		}
		if input.HookSignatureHeader != nil {
			rec.HookSignatureHeader = strings.TrimSpace(*input.HookSignatureHeader)
		}
		if input.HookFilters != nil {
			rec.HookFilters = *input.HookFilters
		}
		if input.HookDedupeKey != nil {
			rec.HookDedupeKey = *input.HookDedupeKey
		}
		if err := hookcall.Validate(rec.HookSecret, rec.HookSignatureHeader, rec.HookFilters, rec.HookDedupeKey); err != nil {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_HOOK", err.Error(), nil)
		}
	}
	if scheduleChanged {
		rruleText, cronText, timezone := "", "", rec.Timezone
		if input.RRule != nil {
			rruleText = *input.RRule
		}
		if input.Cron != nil {
			cronText = *input.Cron
		}
		if input.Timezone != nil {
			timezone = *input.Timezone
		}
		anchorTimezone := ""
		if input.RRule == nil && input.Cron == nil {
			rruleText, anchorTimezone = rec.RRuleText, rec.Timezone
		}
		schedule, scheduleErr := CanonicalizeSchedule(ScheduleInput{RRule: rruleText, Cron: cronText, Timezone: timezone, AnchorTimezone: anchorTimezone}, now)
		if scheduleErr != nil {
			return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_SCHEDULE", scheduleErr.Error(), nil)
		}
		rec.RRuleText, rec.Timezone, rec.NextRunAt = schedule.RRuleText, schedule.Timezone, schedule.NextRunAt
	}
	rec.OwnerID, rec.OwnerName = input.OwnerID, input.OwnerName
	if input.ContinueSession != nil {
		rec.ContinueSession = *input.ContinueSession
	}
	if input.Enabled != nil {
		wasEnabled := rec.Enabled
		rec.Enabled = *input.Enabled
		if !wasEnabled && rec.Enabled && !scheduleChanged && !called {
			next, nextErr := NextOccurrence(rec.RRuleText, rec.Timezone, now)
			if nextErr != nil {
				return domain.Automation{}, apierr.Invalid("INVALID_AUTOMATION_SCHEDULE", nextErr.Error(), nil)
			}
			rec.NextRunAt = next
		}
	}
	rec.UpdatedAt = now
	ok, err := s.store.UpdateAutomation(ctx, rec)
	if err != nil {
		return domain.Automation{}, apierr.Internal("AUTOMATION_UPDATE_FAILED", "Failed to update automation")
	}
	if !ok {
		return domain.Automation{}, apierr.NotFound("AUTOMATION_NOT_FOUND", "Unknown automation")
	}
	return s.Get(ctx, id)
}

// checkEffort refuses, before it is saved, an effort that every run would fail
// to launch with, using the spawn's own offline checks and error code. Levels
// only the model catalog or the agent's CLI can judge, an effort with no
// harness set (the project default decides at run time, except for
// checkEffortMode), and the model id are
// left for the run to check.
func (s *Service) checkEffort(ctx context.Context, definition domain.Automation) error {
	if err := sessionmanager.CheckEffortOffline(definition.Harness, definition.Effort); err != nil {
		return refusedEffort(err.Error())
	}
	return s.checkEffortMode(ctx, definition)
}

// checkEffortMode refuses a Copilot effort on an orchestrator automation,
// including one that names no agent while its project's default is Copilot.
// Copilot takes effort only in its Terminal, and an orchestrator run always
// starts in Chat. A worker run is started in Terminal instead (see
// automationSessionMode).
func (s *Service) checkEffortMode(ctx context.Context, definition domain.Automation) error {
	if definition.Kind != domain.KindOrchestrator || strings.TrimSpace(definition.Effort) == "" {
		return nil
	}
	harness, _, err := s.runHarness(ctx, definition)
	if err != nil {
		return apierr.Internal("AUTOMATION_PROJECT_READ_FAILED", "Failed to read the automation's project")
	}
	if harness == domain.HarnessCopilot {
		return refusedEffort("Copilot takes a reasoning effort only in Terminal mode, and orchestrator automations run in Chat")
	}
	return nil
}

func refusedEffort(message string) error {
	refusal := apierr.Invalid("UNSUPPORTED_EFFORT", message, nil)
	refusal.Cause = sentryobs.ErrCallerInput
	return refusal
}

// automationSessionMode is the session mode a run on harness needs. A Copilot worker
// with an effort runs in Terminal, the only mode where Copilot takes one, so
// the saved effort does not depend on the daemon's default mode. Every other
// run leaves the mode to the spawn's defaults.
func automationSessionMode(definition domain.Automation, harness domain.AgentHarness) domain.SessionMode {
	if harness == domain.HarnessCopilot && definition.Kind == domain.KindWorker && strings.TrimSpace(definition.Effort) != "" {
		return domain.SessionModeTUI
	}
	return ""
}

// validateScratchpad holds a Scratchpad automation, one with no project, to the
// rules of the standalone session each of its runs starts: a worker, with its
// harness named.
func validateScratchpad(kind domain.SessionKind, harness domain.AgentHarness) error {
	if kind != domain.KindWorker {
		return apierr.Invalid("INVALID_AUTOMATION_KIND", "Scratchpad automations must be workers", nil)
	}
	if harness == "" {
		return apierr.Invalid("INVALID_AUTOMATION_HARNESS", "Scratchpad automations need a harness", nil)
	}
	return nil
}

// Delete removes a definition and its run history. Linked sessions survive by
// the database foreign-key contract.
func (s *Service) Delete(ctx context.Context, id domain.AutomationID) error {
	ok, err := s.store.DeleteAutomation(ctx, id)
	if err != nil {
		return apierr.Internal("AUTOMATION_DELETE_FAILED", "Failed to delete automation")
	}
	if !ok {
		return apierr.NotFound("AUTOMATION_NOT_FOUND", "Unknown automation")
	}
	return nil
}

type manualRunStore interface {
	InsertManualAutomationRun(context.Context, domain.AutomationRun) (domain.AutomationRun, bool, error)
	MarkAutomationRunManual(context.Context, domain.AutomationRunID, time.Time) (bool, error)
}

// RunNow queues one manual run for now, which the scheduler dispatches on its
// next pass. It keeps one run at a time: an automation with a run waiting,
// starting or running is refused. A paused automation can still be run now;
// its enabled state, schedule and next run stay as they are, and a scheduled
// run it left waiting becomes the Run now.
func (s *Service) RunNow(ctx context.Context, id domain.AutomationID) (domain.AutomationRun, error) {
	store, ok := s.store.(manualRunStore)
	if !ok {
		return domain.AutomationRun{}, apierr.Internal("AUTOMATION_RUN_FAILED", "Failed to run automation")
	}
	rec, err := s.definition(ctx, id)
	if err != nil {
		return domain.AutomationRun{}, err
	}
	if rec.ProjectID != "" {
		project, found, err := s.store.GetProject(ctx, string(rec.ProjectID))
		if err != nil {
			return domain.AutomationRun{}, apierr.Internal("AUTOMATION_RUN_FAILED", "Failed to run automation")
		}
		if !found || !project.ArchivedAt.IsZero() {
			return domain.AutomationRun{}, apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
		}
	}
	if rec.Trigger == domain.AutomationTriggerCall {
		return domain.AutomationRun{}, apierr.Invalid("AUTOMATION_RUN_NOW_UNSUPPORTED", "An automation that runs when called fills its prompt from each call, so it cannot be run now", nil)
	}
	now := s.clock().UTC()
	queue := func() (domain.AutomationRun, bool, error) {
		return store.InsertManualAutomationRun(ctx, domain.AutomationRun{
			ID: domain.AutomationRunID("automation-run-" + s.newID()), AutomationID: id,
			ScheduledFor: now, Status: domain.AutomationRunPending, CreatedAt: now, UpdatedAt: now,
			Manual: true,
		})
	}
	run, inserted, err := queue()
	if err == nil && !inserted {
		// The open run may have ended without reporting done; close it, then
		// queue again. Queueing again even when this call closed nothing covers
		// a scheduler pass that settled the run in between.
		if err = s.closeEndedManualRun(ctx, run, now); err == nil {
			run, inserted, err = queue()
		}
	}
	if err == nil && !inserted && !rec.Enabled && !run.Manual && run.Status == domain.AutomationRunPending {
		if inserted, err = store.MarkAutomationRunManual(ctx, run.ID, now); inserted {
			run.Manual, run.UpdatedAt = true, now
		}
	}
	if err != nil {
		return domain.AutomationRun{}, apierr.Internal("AUTOMATION_RUN_FAILED", "Failed to run automation")
	}
	if !inserted {
		return domain.AutomationRun{}, apierr.Conflict("AUTOMATION_RUN_IN_PROGRESS",
			"This automation already has a run in progress ("+string(run.ID)+")",
			map[string]any{"runId": string(run.ID), "status": string(run.Status)})
	}
	s.wake()
	return run, nil
}

// exitedBeforeDoneMessage ends a Run now whose agent process exited without
// reporting done.
const exitedBeforeDoneMessage = "The agent exited before reporting done"

// closeEndedManualRun settles an earlier Run now whose session has ended, as
// the scheduler's next pass would, so it no longer holds the one-run-at-a-time
// slot. Scheduled runs, and runs whose agent is still alive, are left alone.
func (s *Service) closeEndedManualRun(ctx context.Context, run domain.AutomationRun, now time.Time) error {
	if !run.Manual || run.Status != domain.AutomationRunRunning || run.SessionID == nil {
		return nil
	}
	store, err := s.schedulerStore()
	if err != nil {
		return err
	}
	session, found, err := store.GetSession(ctx, *run.SessionID)
	if err != nil || !found {
		return err
	}
	switch {
	case session.IsTerminated && run.ErrorMessage == "":
		_, err = store.CompleteAutomationRun(ctx, run.ID, now)
	case session.IsTerminated:
		_, err = store.FailAutomationRun(ctx, run.ID, run.ErrorMessage, now)
	case session.Activity.State == domain.ActivityExited:
		err = s.failExitedManualRun(ctx, store, run, session, now)
	}
	return err
}

// Runs returns one definition's newest-first durable run history.
func (s *Service) Runs(ctx context.Context, filter domain.AutomationRunFilter) (domain.AutomationRunPage, error) {
	if _, err := s.Get(ctx, filter.AutomationID); err != nil {
		return domain.AutomationRunPage{}, err
	}
	if filter.Limit == 0 {
		filter.Limit = 50
	}
	if filter.Limit < 0 || filter.Limit > 100 || filter.Offset < 0 {
		return domain.AutomationRunPage{}, apierr.Invalid("INVALID_PAGINATION", "Limit must be between 1 and 100 and offset cannot be negative", nil)
	}
	page, err := s.store.ListAutomationRuns(ctx, filter)
	if err != nil {
		return domain.AutomationRunPage{}, apierr.Internal("AUTOMATION_RUN_LIST_FAILED", "Failed to list automation runs")
	}
	return page, nil
}
