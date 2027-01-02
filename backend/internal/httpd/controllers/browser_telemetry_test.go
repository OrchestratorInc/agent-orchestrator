package controllers

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/envelope"
)

func TestBrowserTelemetryActionAllowlist(t *testing.T) {
	tests := []struct {
		name   string
		action string
		want   string
	}{
		{name: "recognized action", action: " SNAPSHOT ", want: "snapshot"},
		{name: "unsupported action", action: "https://private.example/secret-token", want: "invalid"},
		{name: "oversized action", action: "snapshot" + string(make([]byte, 65)), want: "invalid"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := browserTelemetryAction(tt.action); got != tt.want {
				t.Fatalf("browserTelemetryAction(%q) = %q, want %q", tt.action, got, tt.want)
			}
		})
	}
}

func TestWriteBrowserErrorCanceledSkipsFailureTelemetry(t *testing.T) {
	req, captured := envelope.WithErrorCapture(httptest.NewRequest(http.MethodPost, "/api/v1/browser/commands", nil))
	rec := httptest.NewRecorder()
	writeBrowserError(rec, req, context.Canceled)

	if rec.Code != http.StatusRequestTimeout {
		t.Fatalf("status = %d, want %d (body=%s)", rec.Code, http.StatusRequestTimeout, rec.Body.String())
	}
	body := rec.Body.String()
	if !strings.Contains(body, `"error":"cancelled"`) || !strings.Contains(body, `"code":"BROWSER_COMMAND_CANCELLED"`) {
		t.Fatalf("body = %s, want cancelled envelope", body)
	}
	if err := captured().Err; err != nil {
		t.Fatalf("captured telemetry error = %v, want nil on context.Canceled", err)
	}

	reqFail, capturedFail := envelope.WithErrorCapture(httptest.NewRequest(http.MethodPost, "/api/v1/browser/commands", nil))
	recFail := httptest.NewRecorder()
	writeBrowserError(recFail, reqFail, errors.New("boom"))
	if recFail.Code != http.StatusInternalServerError {
		t.Fatalf("internal status = %d, want %d", recFail.Code, http.StatusInternalServerError)
	}
	if capturedFail().Err == nil {
		t.Fatal("expected internal failure to capture telemetry error")
	}
}
