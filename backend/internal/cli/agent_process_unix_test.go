//go:build !windows

package cli

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/agentexit"
)

func TestAgentProcessSuperviseReportsExitAndPreservesOutput(t *testing.T) {
	for _, tc := range []struct{ exit, event string }{
		{"exit 0", "process-exited"},
		{"exit 23", "process-failed"},
		{"exit 130", "process-exited"},
		{"kill -INT $$", "process-exited"},
		{"kill -KILL $$", "process-failed"},
	} {
		t.Run(tc.exit, func(t *testing.T) {
			cfg := setConfigEnv(t)
			srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
			writeRunFileFor(t, cfg, srv)

			out, errOut, err := executeCLI(t, Deps{
				In:           strings.NewReader(""),
				ProcessAlive: func(int) bool { return true },
			}, "agent-process", "supervise", "--session", "ao-7", "--launch", "launch-3", "--", "sh", "-c", "printf supervised; "+tc.exit)
			if err != nil {
				t.Fatalf("supervise returned child exit as command failure: %v\nstderr=%s", err, errOut)
			}
			if out != "supervised" {
				t.Fatalf("stdout = %q, want supervised", out)
			}
			if capture.path != "/api/v1/sessions/ao-7/activity" {
				t.Fatalf("exit report path = %q, want session activity endpoint", capture.path)
			}
			var req setActivityAPIRequest
			if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
				t.Fatal(err)
			}
			want := setActivityAPIRequest{State: "exited", Event: tc.event, LaunchID: "launch-3"}
			if !reflect.DeepEqual(req, want) {
				t.Fatalf("exit report = %+v, want %+v", req, want)
			}
		})
	}
}

func TestAgentProcessSuperviseReportsAFailedStartAsFailed(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, Deps{In: strings.NewReader(""), ProcessAlive: func(int) bool { return true }},
		"agent-process", "supervise", "--session", "ao-7", "--launch", "launch-3", "--", filepath.Join(t.TempDir(), "missing-agent")); err != nil {
		t.Fatalf("supervise: %v\nstderr=%s", err, errOut)
	}
	var req setActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	if req.Event != "process-failed" {
		t.Fatalf("exit report = %+v, want process-failed", req)
	}
}

func TestAgentProcessSuperviseRejectsInvalidGeneration(t *testing.T) {
	_, _, err := executeCLI(t, Deps{}, "agent-process", "supervise", "--session", "ao-7", "--launch", "../stale", "--", "true")
	if err == nil {
		t.Fatal("invalid launch id should be rejected before starting the child")
	}
}

func TestAgentProcessSuperviseAcceptsDottedProjectSessionID(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)

	_, errOut, err := executeCLI(t, Deps{In: strings.NewReader("")}, "agent-process", "supervise", "--session", "acme.dev-2", "--launch", "launch-3", "--", "sh", "-c", "exit 0")
	if err != nil {
		t.Fatalf("supervise rejected a session id from a dotted project id: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/sessions/acme.dev-2/activity" {
		t.Fatalf("exit report path = %q, want session activity endpoint", capture.path)
	}
}

func TestAgentProcessSuperviseRejectsDotPathSessionIDs(t *testing.T) {
	for _, id := range []string{".", "..", "../ao-7", ".ao-7", "ao..7", "ao-7."} {
		_, _, err := executeCLI(t, Deps{}, "agent-process", "supervise", "--session", id, "--launch", "launch-3", "--", "true")
		if err == nil {
			t.Fatalf("session id %q should be rejected before starting the child", id)
		}
	}
}

func TestAgentProcessSuperviseReportsReviewExitToReviewActivity(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	_, errOut, err := executeCLI(t, Deps{In: strings.NewReader("")}, "agent-process", "supervise", "--review", "review-7", "--launch", "launch-3", "--", "sh", "-c", "exit 0")
	if err != nil {
		t.Fatalf("supervise returned child exit as command failure: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/reviews/review-7/activity" {
		t.Fatalf("exit report path = %q, want review activity endpoint", capture.path)
	}
	var req setReviewActivityAPIRequest
	if err := json.Unmarshal([]byte(capture.body), &req); err != nil {
		t.Fatal(err)
	}
	want := setReviewActivityAPIRequest{State: "exited", Event: "process-exited", LaunchID: "launch-3"}
	if req != want {
		t.Fatalf("review exit report = %+v, want %+v", req, want)
	}
}

func TestAgentProcessSuperviseReportsReviewExitWithSessionIdentity(t *testing.T) {
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	_, errOut, err := executeCLI(t, Deps{In: strings.NewReader("")}, "agent-process", "supervise", "--session", "review-mer-1", "--activity-review", "review-7", "--launch", "launch-3", "--", "sh", "-c", "exit 0")
	if err != nil {
		t.Fatalf("supervise returned child exit as command failure: %v\nstderr=%s", err, errOut)
	}
	if capture.path != "/api/v1/reviews/review-7/activity" {
		t.Fatalf("exit report path = %q, want review activity endpoint", capture.path)
	}
}

// The daemon is told how a crashed agent ended. Without a daemon that waits in the data folder, and when nothing can be
// written there either, on the terminal the agent ran in. An agent that ended normally leaves nothing.
func TestAgentProcessSuperviseKeepsHowACrashedAgentEnded(t *testing.T) {
	supervise := func(exit string) string {
		t.Helper()
		_, errOut, err := executeCLI(t, Deps{In: strings.NewReader("")},
			"agent-process", "supervise", "--session", "ao-7", "--launch", "launch-3", "--", "sh", "-c", exit)
		if err != nil {
			t.Fatalf("supervise: %v\nstderr=%s", err, errOut)
		}
		return errOut
	}
	cfg := setConfigEnv(t)
	supervise("exit 0")
	var got []agentexit.Report
	drain := func() []agentexit.Report {
		got = nil
		agentexit.Drain(cfg.dataDir, time.Now(), func(r agentexit.Report) { got = append(got, r) })
		return got
	}
	if left := drain(); len(left) != 0 {
		t.Fatalf("a normal end left %+v", left)
	}
	supervise("kill -KILL $$")
	if left := drain(); len(left) != 1 || left[0].SessionID != "ao-7" || left[0].LaunchID != "launch-3" || left[0].Signal != 9 {
		t.Fatalf("a killed agent left %+v", left)
	}

	blocked := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(blocked, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AO_DATA_DIR", filepath.Join(blocked, "data"))
	r, ok := agentexit.ParseUndelivered(supervise("exit 23"))
	if !ok || r.LaunchID != "launch-3" || r.ExitCode != 23 {
		t.Fatalf("on screen = %+v, %v", r, ok)
	}
}
