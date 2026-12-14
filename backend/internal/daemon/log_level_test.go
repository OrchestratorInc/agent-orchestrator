package daemon

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
)

func TestDaemonLogLevel(t *testing.T) {
	for _, tc := range []struct {
		raw     string
		want    slog.Level
		wantErr bool
	}{
		{raw: "", want: slog.LevelInfo},
		{raw: "  ", want: slog.LevelInfo},
		{raw: "trace", want: httpd.LevelTrace},
		{raw: "TRACE", want: httpd.LevelTrace},
		{raw: "debug", want: slog.LevelDebug},
		{raw: "DEBUG", want: slog.LevelDebug},
		{raw: "info", want: slog.LevelInfo},
		{raw: " warn ", want: slog.LevelWarn},
		{raw: "ERROR", want: slog.LevelError},
		{raw: "bogus", want: slog.LevelInfo, wantErr: true},
	} {
		got, err := daemonLogLevel(tc.raw)
		if got != tc.want || (err != nil) != tc.wantErr {
			t.Errorf("daemonLogLevel(%q) = %v, %v; want %v, error %v", tc.raw, got, err, tc.want, tc.wantErr)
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
