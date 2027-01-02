package session

import (
	"context"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

// addSpawnLaunchProps adds what a spawn outcome event says about the launch:
// the steps that ran (model_check_ms ... agent_start_ms), mode (chat or
// terminal), async and the model. mode falls back to the caller's when the
// trace has none (the start failed before choosing). model comes only from
// the trace's privacy check (sessionmanager.NoteSpawnModel): a fixed family
// alias or "custom", never a concrete saved, requested, or discovered ID.
func addSpawnLaunchProps(payload map[string]any, trace sessionmanager.SpawnTraceFacts, mode domain.SessionMode) {
	for key, ms := range trace.StepMs {
		payload[key] = ms
	}
	if trace.Mode != "" {
		mode = trace.Mode
	}
	switch {
	case mode == "":
		// An early failure did not choose a mode.
	case domain.NormalizeSessionMode(mode) == domain.SessionModeChat:
		payload["mode"] = "chat"
	case domain.NormalizeSessionMode(mode) == domain.SessionModeTUI:
		payload["mode"] = "terminal"
	}
	payload["async"] = trace.Async
	if trace.Model != "" {
		payload["model"] = trace.Model
	}
	if trace.ParentKind != "" {
		payload["parent_kind"] = string(trace.ParentKind)
	}
	if trace.PermissionLimit != "" {
		payload["permission_wanted"] = trace.PermissionRequested
		payload["permission_limit"] = trace.PermissionLimit
	}
}

// withSpawnClassification carries err's failed_step and cause on the API
// error the spawn answers with, so the request's Sentry capture tags them.
func withSpawnClassification(mapped, err error) error {
	var classified *sessionmanager.ClassifiedSpawnError
	var apiErr *apierr.Error
	if !errors.As(err, &classified) || !errors.As(mapped, &apiErr) {
		return mapped
	}
	clone := *apiErr
	clone.Cause = &sessionmanager.ClassifiedSpawnError{Err: apiErr.Cause, Step: classified.Step, Cause: classified.Cause}
	return &clone
}

// markTypedModelRefusal marks a model or effort refusal of a CLI request (the
// ao CLI or a script calling the API) as caller input when the request itself
// supplied the refused value: the caller typed it, so it is bad input, not a
// daemon fault. A value the start inherited from the project, or one the app's
// picker offered, stays reported.
func markTypedModelRefusal(ctx context.Context, cfg ports.SpawnConfig, mapped error) error {
	var apiErr *apierr.Error
	if !errors.As(mapped, &apiErr) {
		return mapped
	}
	switch {
	case apiErr.Code == "UNSUPPORTED_MODEL" && strings.TrimSpace(cfg.AgentConfig.Model) != "":
	case apiErr.Code == "UNSUPPORTED_EFFORT" && cfg.EffortOverride && strings.TrimSpace(cfg.AgentConfig.Effort) != "":
	default:
		return mapped
	}
	if surface, ok := telemetrymeta.SurfaceFromContext(ctx); !ok || surface != domain.RequestSurfaceCLI {
		return mapped
	}
	clone := *apiErr
	clone.Cause = callerInputError{cause: apiErr.Cause}
	return &clone
}

type callerInputError struct{ cause error }

func (e callerInputError) Error() string {
	if e.cause == nil {
		return sentryobs.ErrCallerInput.Error()
	}
	return e.cause.Error()
}

func (e callerInputError) Unwrap() []error {
	if e.cause == nil {
		return []error{sentryobs.ErrCallerInput}
	}
	return []error{sentryobs.ErrCallerInput, e.cause}
}
