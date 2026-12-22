package httpd

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// TestRequestLoggerRecords5xxCause: the wire envelope collapses unrecognized
// service errors into "Internal server error", so the access log line is the
// only place the cause can survive. A 500 must carry it; a typed 4xx (whose
// envelope already explains itself) must not.
type captureSink struct {
	events []ports.TelemetryEvent
}

func (s *captureSink) Emit(_ context.Context, ev ports.TelemetryEvent) {
	s.events = append(s.events, ev)
}

func (s *captureSink) Close(context.Context) error { return nil }

func TestLocalErrorsDoNotExposePayloads(t *testing.T) {
	var log bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&log, nil))
	sink := &captureSink{}
	handler := requestLogger(logger, sink)(recoverTelemetry(logger, sink)(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("private prompt") })))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest("POST", "/hooks/private-key?data=secret", nil))
	if response.Code != 500 || len(sink.events) != 0 || strings.Contains(log.String(), "private") || strings.Contains(log.String(), "secret") {
		t.Fatalf("unexpected response or logs: %d %s", response.Code, log.String())
	}
}
