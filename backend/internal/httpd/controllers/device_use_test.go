package controllers

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/caller"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/devices"
)

// The Device tab and the phone look at a device; an agent's CLI works on it.
// Only work holds a device's room against the next one opened.
func TestDeviceUseMarksPeopleNotAgents(t *testing.T) {
	r := httptest.NewRequest(http.MethodPost, "/api/v1/sessions/s-1/device/open", nil)
	if !devices.IsViewer(deviceUse(r)) {
		t.Fatal("a request without agent headers is not marked as a viewer")
	}
	for _, header := range []string{caller.Header, browserCapabilityHeader} {
		r := httptest.NewRequest(http.MethodPost, "/api/v1/sessions/s-1/device/open", nil)
		r.Header.Set(header, "s-1")
		if devices.IsViewer(deviceUse(r)) {
			t.Fatalf("a request with %s is marked as a viewer", header)
		}
	}
}
