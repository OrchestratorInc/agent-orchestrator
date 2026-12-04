package telemetry

import (
	"testing"

	browsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/browser"
)

func TestBrowserRunsAllowlistCoversEveryCounter(t *testing.T) {
	allowed := remotePayloadAllowlist["ao.usage.browser_runs"]
	for _, name := range append(browsersvc.UsageCounterNames(), "mode", "engine_available", "kind", "harness",
		"project_telemetry_id", "session_telemetry_id") {
		if _, ok := allowed[name]; !ok {
			t.Errorf("ao.usage.browser_runs allowlist is missing %q", name)
		}
	}
}
