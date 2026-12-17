package sentryobs

import (
	"context"
	"runtime"
	"strconv"

	"github.com/getsentry/sentry-go"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/observe/helpererrors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/telemetrymeta"
)

// Helper processes (ao-chat-host, ao-mcp) have no Sentry client. They leave a
// helpererrors record under the AO data dir and the daemon reports it here,
// through the same consent check, sampling and scrubber as its own failures.
var helperOperations = map[string]string{
	helpererrors.KindExit:  "helper_exit",
	helpererrors.KindPanic: "helper_panic",
}

// helperError carries a helper's recorded stack. Its text is a fixed label;
// the helper's message never left the helper.
type helperError struct {
	stack *sentry.Stacktrace
}

func (e *helperError) Error() string { return "helper process failure" }

// CaptureHelperRecord reports one drained helper record.
func CaptureHelperRecord(ctx context.Context, rec helpererrors.Record) {
	if ctx == nil {
		ctx = context.Background()
	}
	if rec.Process != helpererrors.ProcessChatHost && rec.Process != helpererrors.ProcessMCP {
		return
	}
	operation, ok := helperOperations[rec.Kind]
	if !ok || !safeErrorType(rec.ErrorType) {
		return
	}
	frames := make([]sentry.Frame, 0, len(rec.Frames))
	// Records list the origin first; Sentry wants the outermost call first.
	for i := len(rec.Frames) - 1; i >= 0; i-- {
		frame := rec.Frames[i]
		frames = append(frames, sentry.NewFrame(runtime.Frame{Function: frame.Function, File: frame.File, Line: frame.Line}))
	}
	top := ""
	if len(rec.Frames) > 0 {
		top = rec.Frames[0].Function
	}
	tags := map[string]string{
		"component":  rec.Process,
		"operation":  operation,
		"error_kind": "internal",
		"error_type": rec.ErrorType,
	}
	if rec.ExitCode != nil {
		tags["exit_code"] = strconv.Itoa(*rec.ExitCode)
	}
	fingerprint := telemetrymeta.Fingerprint("helper", rec.Process, operation, rec.ErrorType, top)
	captureAsync(ctx, &helperError{stack: &sentry.Stacktrace{Frames: frames}}, tags, fingerprint, telemetrymeta.SafeRoute{}, telemetrymeta.FailureSite{}, operation)
}
