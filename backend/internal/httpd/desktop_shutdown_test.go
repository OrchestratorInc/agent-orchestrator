package httpd

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

func TestDesktopExitShutdownPolicy(t *testing.T) {
	for _, tc := range []struct {
		name        string
		owner       string
		replacement bool
		wantStop    bool
	}{
		{name: "desktop death stops agents", owner: "app", wantStop: true},
		{name: "planned replacement preserves agents", owner: "app", replacement: true},
		{name: "headless daemon preserves agents"},
		{name: "keep alive daemon preserves agents", owner: "persistent"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_OWNER", tc.owner)
			srv := &Server{cfg: config.Config{AppRunID: "run-1"}, shutdownRequested: make(chan struct{})}
			if tc.replacement {
				srv.RequestShutdown()
			}
			srv.RequestShutdownAfterDesktopExit()
			srv.RequestShutdownAfterDesktopExit()
			if tc.replacement && srv.reserveShutdown(shutdownRequest{StopAgents: true, AppRunID: "run-1"}) {
				t.Fatal("late stop replaced a planned replacement")
			}
			if stop, retire := srv.ConfirmAgentShutdown(t.Context(), true); stop != tc.wantStop || retire {
				t.Fatalf("stop agents = %v, retire sides = %v, want %v and false", stop, retire, tc.wantStop)
			}
			select {
			case <-srv.shutdownRequested:
			default:
				t.Fatal("desktop exit did not request daemon shutdown")
			}
		})
	}
}

// A SIGTERM replacement cancels ctx while the supervisor link drops at the
// same time. If teardown outlasts the supervisor grace, its callback must not
// mark the replacement as a desktop exit.
func TestSignalReplacementWinsOverLateSupervisorDrop(t *testing.T) {
	t.Setenv("AO_OWNER", "app")
	srv, err := NewWithDeps(config.Config{
		Host:            "127.0.0.1",
		ShutdownTimeout: 5 * time.Second,
		RunFilePath:     filepath.Join(t.TempDir(), "running.json"),
		AppRunID:        "run-1",
	}, discardLogger(), nil, APIDeps{})
	if err != nil {
		t.Fatalf("NewWithDeps: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	runErr := make(chan error, 1)
	go func() { runErr <- srv.Run(ctx) }()
	waitForHealth(t, "http://"+srv.Addr().String())

	cancel()
	select {
	case err := <-runErr:
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Run did not return after signal")
	}
	srv.RequestShutdownAfterDesktopExit()
	if srv.StopAgentsRequested() {
		t.Fatal("late supervisor drop stopped agents during signal replacement")
	}
}

func TestDesktopQuitRequiresCurrentAppOwner(t *testing.T) {
	for _, tc := range []struct {
		name  string
		owner string
		runID string
		want  bool
	}{
		{name: "current desktop", owner: "app", runID: "run-1", want: true},
		{name: "stale desktop", owner: "app", runID: "old-run"},
		{name: "missing desktop identity", owner: "app"},
		{name: "keep alive daemon", owner: "persistent", runID: "run-1"},
		{name: "headless daemon", runID: "run-1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_OWNER", tc.owner)
			srv := &Server{cfg: config.Config{AppRunID: "run-1"}, shutdownRequested: make(chan struct{})}
			if got := srv.reserveShutdown(shutdownRequest{StopAgents: true, AppRunID: tc.runID}); got != tc.want {
				t.Fatalf("accepted = %v, want %v", got, tc.want)
			}
			if got := srv.StopAgentsRequested(); got != tc.want {
				t.Fatalf("stop agents = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestDesktopShutdownEndpoint(t *testing.T) {
	t.Setenv("AO_OWNER", "app")
	for _, tc := range []struct {
		name       string
		body       string
		origin     string
		wantStatus int
		wantStop   bool
	}{
		{name: "plain shutdown preserves agents", wantStatus: http.StatusAccepted},
		{name: "explicit quit stops agents", body: `{"stopAgents":true,"appRunId":"run-1"}`, wantStatus: http.StatusAccepted, wantStop: true},
		{name: "replacement preserves agents", body: `{"stopAgents":false,"appRunId":"run-1"}`, wantStatus: http.StatusAccepted},
		{name: "stale desktop cannot detach a replacement", body: `{"stopAgents":false,"appRunId":"old-run"}`, wantStatus: http.StatusConflict},
		{name: "wrong owner cannot shut down", body: `{"stopAgents":true,"appRunId":"old-run"}`, wantStatus: http.StatusConflict},
		{name: "invalid request", body: `{`, wantStatus: http.StatusBadRequest},
		{name: "browser cannot request cleanup", body: `{"stopAgents":true,"appRunId":"run-1"}`, origin: "https://example.com", wantStatus: http.StatusForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := &Server{cfg: config.Config{AppRunID: "run-1"}, shutdownRequested: make(chan struct{})}
			router := chi.NewRouter()
			mountControl(router, ControlDeps{RequestShutdown: srv.finishShutdown, reserveShutdown: srv.reserveShutdown})
			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/shutdown", strings.NewReader(tc.body))
			req.RemoteAddr = "127.0.0.1:12345"
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			response := httptest.NewRecorder()
			router.ServeHTTP(response, req)
			stopRequested := srv.StopAgentsRequested()
			if response.Code != tc.wantStatus || stopRequested != tc.wantStop {
				t.Fatalf("status=%d stop=%v, want status=%d stop=%v", response.Code, stopRequested, tc.wantStatus, tc.wantStop)
			}
			if response.Code == http.StatusAccepted {
				if srv.reserveShutdown(shutdownRequest{StopAgents: true, AppRunID: "run-1"}) {
					t.Fatal("late stop was accepted during shutdown")
				}
				select {
				case <-srv.shutdownRequested:
				case <-time.After(time.Second):
					t.Fatal("accepted request did not trigger shutdown")
				}
			}
		})
	}
}

func TestShutdownActiveWorkerGuard(t *testing.T) {
	t.Setenv("AO_OWNER", "app")
	for _, tc := range []struct {
		name         string
		body         string
		active       []string
		wantStatus   int
		wantForce    bool
		wantExplicit bool
		wantBodySub  string
	}{
		{
			name:        "refuses when workers are active without force",
			body:        `{"checkActiveWorkers":true,"force":false}`,
			active:      []string{"demo-1", "demo-2"},
			wantStatus:  http.StatusConflict,
			wantBodySub: "demo-1, demo-2",
		},
		{
			name:       "force accepts and marks forced stop",
			body:       `{"checkActiveWorkers":true,"force":true}`,
			active:     []string{"demo-1"},
			wantStatus: http.StatusAccepted,
			wantForce:  true,
		},
		{
			name:         "no active workers accepts and marks explicit stop",
			body:         `{"checkActiveWorkers":true,"force":false}`,
			active:       nil,
			wantStatus:   http.StatusAccepted,
			wantExplicit: true,
		},
		{
			name:       "replacement shutdown ignores active worker check",
			body:       ``,
			active:     []string{"demo-1"},
			wantStatus: http.StatusAccepted,
		},
		{
			name:       "rejected desktop owner does not record force stop intent",
			body:       `{"checkActiveWorkers":true,"force":true,"stopAgents":true,"appRunId":"old-run"}`,
			active:     []string{"demo-1"},
			wantStatus: http.StatusConflict,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := &Server{cfg: config.Config{AppRunID: "run-1"}, shutdownRequested: make(chan struct{})}
			router := chi.NewRouter()
			mountControl(router, ControlDeps{
				RequestShutdown: srv.finishShutdown,
				reserveShutdown: srv.reserveShutdown,
				ActiveWorkers:   func(context.Context) ([]string, error) { return tc.active, nil },
			})
			req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/shutdown", strings.NewReader(tc.body))
			req.RemoteAddr = "127.0.0.1:12345"
			resp := httptest.NewRecorder()
			router.ServeHTTP(resp, req)
			if resp.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body: %s)", resp.Code, tc.wantStatus, resp.Body.String())
			}
			forceCalled, explicitCalled := srv.ForceStopWorkersRequested(), srv.ExplicitStopRequested()
			if forceCalled != tc.wantForce || explicitCalled != tc.wantExplicit {
				t.Fatalf("force=%v explicit=%v, want force=%v explicit=%v", forceCalled, explicitCalled, tc.wantForce, tc.wantExplicit)
			}
			if tc.wantBodySub != "" && !strings.Contains(resp.Body.String(), tc.wantBodySub) {
				t.Fatalf("body %q missing %q", resp.Body.String(), tc.wantBodySub)
			}
			if resp.Code == http.StatusAccepted {
				select {
				case <-srv.shutdownRequested:
				case <-time.After(time.Second):
					t.Fatal("accepted request did not trigger shutdown")
				}
			}
		})
	}
}

func TestDesktopQuitOnlyStopsApprovedWork(t *testing.T) {
	t.Setenv("AO_OWNER", "app")
	sessions := []domain.Session{
		{SessionRecord: domain.SessionRecord{ID: "atlas-1", DisplayName: "Checkout"}, Status: domain.StatusWorking, StatusReadiness: "ready"},
		{SessionRecord: domain.SessionRecord{ID: "atlas-2", Mode: domain.SessionModeChat}, Status: domain.StatusIdle, StatusReadiness: "ready"},
	}
	sessions[0].Metadata.ConversationCheckpointTurnID = "first"
	readings := []chatsvc.BackgroundTaskSnapshot{{
		SessionID: "atlas-2", Availability: "ready", Tasks: []ports.ChatBackgroundTask{
			{ID: "preview", RunID: "1", Description: "Server", State: "running"},
			{ID: "build", State: "completed"},
		},
	}}
	srv := &Server{cfg: config.Config{AppRunID: "run"}, checkQuit: func(context.Context) quitCheck {
		return checkWork(sessions, readings, false)
	}}
	ctx := t.Context()
	shown := srv.checkQuit(ctx)
	if shown.Incomplete || len(shown.Sessions) != 2 || shown.Sessions[0].Title != "Checkout" ||
		len(shown.Sessions[1].Tasks) != 1 || shown.Sessions[1].Tasks[0] != "Server" {
		t.Fatalf("unexpected work list: %+v", shown)
	}
	if !srv.reserveShutdown(shutdownRequest{StopAgents: true, AppRunID: "run", ApprovedWork: shown.WorkIDs}) {
		t.Fatal("quit request rejected")
	}
	if stop, retire := srv.ConfirmAgentShutdown(ctx, true); !stop || !retire {
		t.Fatal("approved work should stop")
	}
	if stop, retire := srv.ConfirmAgentShutdown(ctx, false); stop || retire {
		t.Fatal("an unfinished request could still start work")
	}
	readings[0].Tasks[0].State = "completed"
	if stop, retire := srv.ConfirmAgentShutdown(ctx, true); !stop || !retire {
		t.Fatal("finishing the preview must not revoke approval for the checkout turn")
	}
	readings[0].Availability = "partial"
	if stop, retire := srv.ConfirmAgentShutdown(ctx, true); srv.checkQuit(ctx).WorkIDs != nil || stop || retire {
		t.Fatal("partial readings cannot authorize stopping any agent")
	}
	readings[0].Availability = "ready"
	readings[0].Tasks[0].State = "running"
	sessions[0].Metadata.ConversationCheckpointTurnID = "second"
	if stop, retire := srv.ConfirmAgentShutdown(ctx, true); stop || retire {
		t.Fatal("the same session received a new coordination prompt")
	}
	sessions[0].Metadata.ConversationCheckpointTurnID = "first"
	readings[0].Tasks[0].RunID = "2"
	if stop, retire := srv.ConfirmAgentShutdown(ctx, true); stop || retire {
		t.Fatal("the preview restarted after confirmation")
	}
	srv.reserveShutdown(shutdownRequest{StopAgents: true, AppRunID: "run"})
	if stop, retire := srv.ConfirmAgentShutdown(ctx, true); stop || retire {
		t.Fatal("late unchecked stop replaced the approved work list")
	}
}
