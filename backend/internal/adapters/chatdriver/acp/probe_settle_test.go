package acp

import (
	"context"
	"errors"
	"log/slog"
	"slices"
	"testing"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// testProbeSettle keeps the tests fast while leaving room for scheduling.
var testProbeSettle = ProbeSettle{Quiet: 150 * time.Millisecond, Deadline: 2 * time.Second}

func configUpdate(sessionID string, options ...acpsdk.SessionConfigOption) acpsdk.SessionNotification {
	return acpsdk.SessionNotification{
		SessionId: acpsdk.SessionId(sessionID),
		Update:    acpsdk.SessionUpdate{ConfigOptionUpdate: &acpsdk.SessionConfigOptionUpdate{ConfigOptions: options, SessionUpdate: "config_option_update"}},
	}
}

func modelChoices(t *testing.T, options []ports.ChatConfigOption) []string {
	t.Helper()
	for _, option := range options {
		if option.ID != "model" {
			continue
		}
		values := make([]string, 0, len(option.Choices))
		for _, choice := range option.Choices {
			values = append(values, choice.Value)
		}
		return values
	}
	t.Fatalf("options = %#v, want a model option", options)
	return nil
}

func settledProbeDriver(agent *fakeAgent) *Driver {
	driver := New(Config{
		Launch: func(context.Context, LaunchConfig) (Launch, error) { return Launch{Command: "opencode"}, nil },
	}, slog.New(slog.DiscardHandler))
	driver.useTestProcess(fakeSpawn(agent))
	return driver
}

func TestSettledDiscoveryUsesLateModelUpdates(t *testing.T) {
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{selectConfigOption("model", "Model", "model", "a/one", "a/one", "a/stale")},
		afterNewSession: func(conn *acpsdk.AgentSideConnection) {
			time.Sleep(50 * time.Millisecond)
			// A plugin finishes loading and adds a provider.
			_ = conn.SessionUpdate(context.Background(), configUpdate("claude-session-1",
				selectConfigOption("model", "Model", "model", "a/one", "a/one", "a/stale", "plugin/two")))
			time.Sleep(50 * time.Millisecond)
			// A later reload removes a model; every update is the full catalog.
			_ = conn.SessionUpdate(context.Background(), configUpdate("claude-session-1",
				selectConfigOption("model", "Model", "model", "a/one", "a/one", "plugin/two")))
		},
	}
	got, err := settledProbeDriver(agent).discoverConfigOptions(context.Background(), t.TempDir(), nil, testProbeSettle)
	if err != nil {
		t.Fatal(err)
	}
	if choices := modelChoices(t, got); !slices.Equal(choices, []string{"a/one", "plugin/two"}) {
		t.Fatalf("model choices = %v, want the latest update's catalog", choices)
	}
}

func TestSettledDiscoveryIgnoresAnotherSessionsUpdate(t *testing.T) {
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{selectConfigOption("model", "Model", "model", "a/one", "a/one")},
		afterNewSession: func(conn *acpsdk.AgentSideConnection) {
			for conn.SessionUpdate(context.Background(), configUpdate("other-session",
				selectConfigOption("model", "Model", "model", "b/other", "b/other"))) == nil {
				time.Sleep(10 * time.Millisecond)
			}
		},
	}
	settle := ProbeSettle{Quiet: 100 * time.Millisecond, Deadline: 10 * time.Second}
	started := time.Now()
	got, err := settledProbeDriver(agent).discoverConfigOptions(context.Background(), t.TempDir(), nil, settle)
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(started); elapsed >= settle.Deadline {
		t.Fatalf("discovery took %s, want other sessions' updates not to extend the wait", elapsed)
	}
	if choices := modelChoices(t, got); !slices.Equal(choices, []string{"a/one"}) {
		t.Fatalf("model choices = %v, want the probe session's own catalog", choices)
	}
}

func TestSettledDiscoveryReadsAnUpdateSentBeforeTheResponse(t *testing.T) {
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{selectConfigOption("model", "Model", "model", "a/one", "a/one")},
		newSessionUpdates: []acpsdk.SessionUpdate{configUpdate("claude-session-1",
			selectConfigOption("model", "Model", "model", "a/one", "a/one", "plugin/two")).Update},
	}
	got, err := settledProbeDriver(agent).discoverConfigOptions(context.Background(), t.TempDir(), nil, testProbeSettle)
	if err != nil {
		t.Fatal(err)
	}
	if choices := modelChoices(t, got); !slices.Equal(choices, []string{"a/one", "plugin/two"}) {
		t.Fatalf("model choices = %v, want the update's catalog", choices)
	}
}

func TestSettledDiscoveryStopsAtTheDeadline(t *testing.T) {
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{selectConfigOption("model", "Model", "model", "a/one", "a/one")},
		afterNewSession: func(conn *acpsdk.AgentSideConnection) {
			// An agent that never goes quiet.
			for {
				select {
				case <-stop:
					return
				case <-time.After(10 * time.Millisecond):
				}
				if conn.SessionUpdate(context.Background(), configUpdate("claude-session-1",
					selectConfigOption("model", "Model", "model", "a/one", "a/one", "a/two"))) != nil {
					return
				}
			}
		},
	}
	started := time.Now()
	got, err := settledProbeDriver(agent).discoverConfigOptions(context.Background(), t.TempDir(), nil,
		ProbeSettle{Quiet: 100 * time.Millisecond, Deadline: 300 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(started); elapsed < 300*time.Millisecond || elapsed > 2*time.Second {
		t.Fatalf("discovery took %s, want it bounded by the deadline", elapsed)
	}
	if choices := modelChoices(t, got); !slices.Equal(choices, []string{"a/one", "a/two"}) {
		t.Fatalf("model choices = %v, want the latest update by the deadline", choices)
	}
}

func TestSettledDiscoveryCancellationStillRemovesProbeSession(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{selectConfigOption("model", "Model", "model", "a/one", "a/one")},
	}
	var removed []string
	_, err := settledProbeDriver(agent).discoverConfigOptions(ctx, t.TempDir(), &probeCleanup{
		fallback: func(cleanupCtx context.Context, sessionID string) error {
			if _, bounded := cleanupCtx.Deadline(); !bounded || cleanupCtx.Err() != nil {
				t.Errorf("cleanup context bounded = %v, err = %v, want a live bounded context", bounded, cleanupCtx.Err())
			}
			removed = append(removed, sessionID)
			return nil
		},
	}, ProbeSettle{Quiet: time.Second, Deadline: 5 * time.Second, started: cancel})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if !slices.Equal(removed, []string{"claude-session-1"}) {
		t.Fatalf("removed = %v, want the probe session cleaned up", removed)
	}
}

func TestUnsettledDiscoveryKeepsSessionNewCatalog(t *testing.T) {
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{selectConfigOption("model", "Model", "model", "a/one", "a/one")},
		newSessionUpdates: []acpsdk.SessionUpdate{configUpdate("claude-session-1",
			selectConfigOption("model", "Model", "model", "a/one", "a/one", "plugin/two")).Update},
	}
	got, err := settledProbeDriver(agent).discoverConfigOptions(context.Background(), t.TempDir(), nil, ProbeSettle{})
	if err != nil {
		t.Fatal(err)
	}
	if choices := modelChoices(t, got); !slices.Equal(choices, []string{"a/one"}) {
		t.Fatalf("model choices = %v, want session/new's catalog without settling", choices)
	}
}

func TestProbeModelConfigOptionsWaitsForALateModel(t *testing.T) {
	agent := &fakeAgent{
		newConfig: []acpsdk.SessionConfigOption{selectConfigOption("model", "Model", "model", "a/one", "a/one")},
		setConfig: []acpsdk.SessionConfigOption{selectConfigOption("model", "Model", "model", "plugin/two", "a/one", "plugin/two")},
		afterNewSession: func(conn *acpsdk.AgentSideConnection) {
			time.Sleep(20 * time.Millisecond)
			_ = conn.SessionUpdate(context.Background(), configUpdate("claude-session-1",
				selectConfigOption("model", "Model", "model", "a/one", "a/one", "plugin/two")))
		},
	}
	if _, err := settledProbeDriver(agent).probeModelConfigOptions(context.Background(), t.TempDir(), "plugin/two", nil, testProbeSettle); err != nil {
		t.Fatalf("probe error = %v, want the late model selected", err)
	}
}
