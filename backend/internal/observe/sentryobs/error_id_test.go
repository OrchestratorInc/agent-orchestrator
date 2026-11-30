package sentryobs

import (
	"context"
	"fmt"
	"testing"

	"github.com/getsentry/sentry-go"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/telemetrymeta"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

type stepTagged struct{ err error }

func (e *stepTagged) Error() string { return e.err.Error() }
func (e *stepTagged) Unwrap() error { return e.err }
func (e *stepTagged) SentryTags() map[string]string {
	return map[string]string{"failed_step": "worktree", "cause": "branch_exists"}
}

func TestWithErrorTagsAddsTheErrorID(t *testing.T) {
	id, _ := errid.Parse("1418000121") // made up: no real ID exists yet
	base := map[string]string{"component": "httpd"}

	// The spawn shape: the outermost tagged error is the step and cause wrapper,
	// the ID sits on the mapped API error under it.
	mapped := apierr.KeepID(apierr.Conflict("WORKSPACE_CREATE_FAILED", "x", nil), errid.New(id, "x"))
	got := withErrorTags(base, &stepTagged{err: mapped})
	if got["error_id"] != "1418000121" || got["failed_step"] != "worktree" || got["cause"] != "branch_exists" || got["component"] != "httpd" {
		t.Fatalf("tags = %v", got)
	}
	if _, changed := base["error_id"]; changed || len(base) != 1 {
		t.Fatalf("the caller's tags were changed: %v", base)
	}
	if got := withErrorTags(base, fmt.Errorf("x: %w", errid.New(id, "x"))); got["error_id"] != "1418000121" {
		t.Fatalf("an ID with no SentryTags was not tagged: %v", got)
	}
	if got := withErrorTags(base, &stepTagged{err: fmt.Errorf("no id")}); got["error_id"] != "" || got["failed_step"] != "worktree" {
		t.Fatalf("tags for an error with no ID = %v", got)
	}
	if got := withErrorTags(base, fmt.Errorf("plain")); len(got) != 1 {
		t.Fatalf("tags for a plain error = %v", got)
	}
}

func TestSafeSentryTagErrorID(t *testing.T) {
	for value, want := range map[string]bool{
		"1418000121":              true,
		"1-418-0001-21":           false, // the tag is the plain form only
		"0418000121":              false,
		"141800012":               false,
		"14180001211":             false,
		"141800012x":              false,
		"WORKSPACE_CREATE_FAILED": false,
		"/Users/me/secret":        false,
		"":                        false,
	} {
		if got := safeSentryTag("error_id", value); got != want {
			t.Errorf("safeSentryTag(error_id, %q) = %v, want %v", value, got, want)
		}
	}
}

func TestCaptureTagsTheEventWithTheErrorID(t *testing.T) {
	transport := &recordingTransport{events: make(chan *sentry.Event, 2)}
	if err := Init(Config{DSN: "https://public@example.com/1", InstallID: "ins_sampled_5", Release: "2.0.0", Environment: "stable", Transport: transport}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { SetPolicyCheck(nil); enabled.Store(false) })
	SetPolicyCheck(func(context.Context) bool { return true })
	id, _ := errid.Parse("1418000121")
	const secret = "PrivateProjectOrSession_Z9"
	mapped := apierr.KeepID(apierr.Conflict("WORKSPACE_CREATE_FAILED", "worktree for "+secret, nil), errid.New(id, secret))
	tags := map[string]string{"component": "httpd", "operation": "http_request", "error_code": "WORKSPACE_CREATE_FAILED", "area": "git"}

	CaptureError(context.Background(), mapped, tags, "0123456789abcdef", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	event := <-transport.events
	if event.Tags["error_id"] != "1418000121" || event.Tags["error_code"] != "WORKSPACE_CREATE_FAILED" {
		t.Fatalf("event tags = %v, want error_id 1418000121", event.Tags)
	}

	// A caller cannot smuggle text through the tag: the scrubber drops it.
	bad := map[string]string{"component": "httpd", "operation": "http_request", "error_code": "WORKSPACE_CREATE_FAILED", "area": "git", "error_id": secret}
	CaptureError(context.Background(), fmt.Errorf("no id"), bad, "0123456789abcdee", telemetrymeta.RoutePattern(nil), telemetrymeta.FailureSite{})
	event = <-transport.events
	if _, kept := event.Tags["error_id"]; kept {
		t.Fatalf("an invalid error_id tag was sent: %v", event.Tags)
	}
}
