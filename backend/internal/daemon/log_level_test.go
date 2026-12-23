package daemon

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd"
)

// The daemon keeps its debug detail by default; trace adds routine reads.
func TestLogLevelFromEnvDefaultsToDebug(t *testing.T) {
	cases := map[string]slog.Level{
		"":       slog.LevelDebug,
		"bogus":  slog.LevelDebug,
		"trace":  httpd.LevelTrace,
		"TRACE":  httpd.LevelTrace,
		"debug":  slog.LevelDebug,
		"DEBUG":  slog.LevelDebug,
		" warn ": slog.LevelWarn,
		"error":  slog.LevelError,
		"info":   slog.LevelInfo,
	}
	for value, want := range cases {
		if got := logLevelFromEnv(value); got != want {
			t.Errorf("logLevelFromEnv(%q) = %v, want %v", value, got, want)
		}
	}
}

// A trace line names its level as AO_LOG_LEVEL does, so grepping for TRACE
// finds it; other levels keep slog's names.
func TestTraceLinesAreNamedTrace(t *testing.T) {
	var out bytes.Buffer
	log := slog.New(slog.NewTextHandler(&out, &slog.HandlerOptions{Level: httpd.LevelTrace, ReplaceAttr: nameTraceLevel}))
	log.Log(context.Background(), httpd.LevelTrace, "http request")
	log.Debug("readiness")
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 2 || !strings.Contains(lines[0], "level=TRACE ") || !strings.Contains(lines[1], "level=DEBUG ") {
		t.Fatalf("log lines = %q, want level=TRACE then level=DEBUG", lines)
	}
}
