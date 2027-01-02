package browser

import (
	"context"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserruntime"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/telemetrymeta"
)

// RunTelemetry reports how each browser script ended.
type RunTelemetry struct {
	Sink  ports.EventSink
	Mode  func(context.Context) (domain.OrchestratorMode, error)
	Facts func(context.Context, domain.SessionID) (domain.SessionTelemetryFacts, error)
}

// UseTelemetry turns on script reporting.
func (s *Service) UseTelemetry(t RunTelemetry) { s.telemetry = &t }

func (t *RunTelemetry) finished(ctx context.Context, session domain.Session, args map[string]interface{}, took time.Duration, result browserruntime.Result, err error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
	defer cancel()
	value, _ := result.Value.(map[string]interface{})
	outcome, code := runOutcome(value, err)
	payload := map[string]any{
		"outcome":     outcome,
		"duration_ms": took.Milliseconds(),
		"kind":        telemetrymeta.BrowserRunValue("kind", telemetrymeta.SessionKind(session.Kind, session.ProjectID)),
		"harness":     string(session.Harness),
		"started_by":  t.startedBy(ctx, session),
	}
	if code != "" {
		payload["error_code"] = telemetrymeta.BrowserRunValue("error_code", code)
	}
	if session.ProjectID == "" {
		payload["orchestrator_mode"] = "none"
	} else if mode, modeErr := t.Mode(ctx); modeErr == nil {
		payload["orchestrator_mode"] = string(mode)
	}
	if wait, ok := value["userWaitMs"].(float64); ok {
		payload["user_wait_ms"] = int64(wait)
	}
	if version, _ := value["engineVersion"].(string); version != "" {
		payload["engine_version"] = version
	}
	script, _ := args["code"].(string)
	telemetrymeta.DescribeBrowserScript(payload, script)
	t.Sink.Emit(ctx, ports.TelemetryEvent{
		Name: telemetrymeta.BrowserRunEvent, Source: "browser_service", OccurredAt: time.Now().UTC(),
		Level: ports.TelemetryLevelInfo, SessionID: &session.ID, Payload: payload,
	})
}

func (t *RunTelemetry) startedBy(ctx context.Context, session domain.Session) string {
	facts, _ := t.Facts(ctx, session.ID)
	if session.RequestedOutput == domain.RequestedOutputRoutine || facts.CreatedBy == domain.SessionCreatedByScheduled {
		return "routine"
	}
	return telemetrymeta.BrowserRunValue("started_by", string(facts.CreatedBy))
}

func runOutcome(value map[string]interface{}, err error) (outcome, code string) {
	var commandErr browserruntime.CommandError
	var apiErr *apierr.Error
	outcome, code = "failed", "other"
	switch {
	case err == nil && value["userControl"] != nil:
		return "user_control", ""
	case err == nil && value["ok"] != false:
		return "ok", ""
	case err == nil:
		scriptErr, _ := value["error"].(map[string]interface{})
		thrown, _ := scriptErr["code"].(string)
		outcome, code = "script_error", telemetrymeta.BrowserRunValue("error_code", thrown)
		if thrown == "BROWSER_COMMAND_CANCELED" {
			return "cancelled", ""
		}
	case errors.Is(err, context.Canceled):
		return "cancelled", ""
	case errors.Is(err, context.DeadlineExceeded):
		code = "BROWSER_COMMAND_TIMEOUT"
	case errors.Is(err, browserruntime.ErrReconnecting):
		code = "BROWSER_RUNTIME_RECONNECTING"
	case errors.Is(err, browserruntime.ErrUnavailable):
		code = "BROWSER_RUNTIME_UNAVAILABLE"
	case errors.As(err, &commandErr) && commandErr.Code == "BROWSER_COMMAND_CANCELED":
		return "cancelled", ""
	case errors.As(err, &commandErr):
		code = commandErr.Code
	case errors.As(err, &apiErr):
		code = apiErr.Code
	}
	return outcome, code
}
