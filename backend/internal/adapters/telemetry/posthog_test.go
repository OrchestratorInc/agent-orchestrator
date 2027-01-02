package telemetry

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/telemetrymeta"
)

func TestPostHogSinkCapturesEvent(t *testing.T) {
	requests := make(chan map[string]any, 1)
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "", "", roundTripClient(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		var body map[string]any
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			return nil, err
		}
		requests <- body
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       http.NoBody,
		}, nil
	}), nil)
	if err != nil {
		t.Fatalf("NewPostHogSink: %v", err)
	}
	sink.SetLifetimeSessions(func(context.Context) (int64, error) { return 2, nil })

	projectID := domain.ProjectID("proj-1")
	sessionID := domain.SessionID("sess-1")
	sink.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.sessions.spawned",
		Source:     "session_service",
		OccurredAt: time.Unix(1700000000, 0).UTC(),
		Level:      ports.TelemetryLevelInfo,
		ProjectID:  &projectID,
		SessionID:  &sessionID,
		RequestID:  "req-1",
		Payload: map[string]any{
			"kind": "worker",
		},
	})
	if err := sink.Close(context.Background()); err != nil {
		t.Fatalf("Close: %v", err)
	}

	select {
	case req := <-requests:
		if got := req["event"]; got != "ao.sessions.spawned" {
			t.Fatalf("event = %#v, want ao.sessions.spawned", got)
		}
		props, ok := req["properties"].(map[string]any)
		if !ok {
			t.Fatalf("properties type = %T, want map[string]any", req["properties"])
		}
		if props["kind"] != "worker" {
			t.Fatalf("properties.kind = %#v, want worker", props["kind"])
		}
		if props["install_id"] != sink.Identity().InstallID() {
			t.Fatalf("install_id = %#v, want persisted installation id", props["install_id"])
		}
		if props["project_id_hash"] == "" || props["session_id_hash"] == "" {
			t.Fatalf("hashed ids missing from properties: %#v", props)
		}
		if props["project_id_hash"] == sha256String(string(projectID)) {
			t.Fatal("project hash is guessable without the installation salt")
		}
		if props["lifetime_sessions"] != float64(2) || props["days_since_install"] != float64(0) {
			t.Fatalf("shared metadata missing or incorrect: %#v", props)
		}
		if props["is_signed_in"] != false {
			t.Fatalf("is_signed_in = %#v, want false without a Cloud binding", props["is_signed_in"])
		}
		if props["$process_person_profile"] != false {
			t.Fatalf("properties.$process_person_profile = %#v, want false", props["$process_person_profile"])
		}
		if props["$geoip_disable"] != false {
			t.Fatalf("properties.$geoip_disable = %#v, want false so PostHog derives coarse location", props["$geoip_disable"])
		}
		if _, ok := props["$set"]; ok {
			t.Fatalf("$set should be absent for an anonymous event: %#v", props["$set"])
		}
	case <-time.After(2 * time.Second):
		t.Fatal("PostHog sink did not send request")
	}
}

func TestLifetimeSessionCountUsesEnqueueTime(t *testing.T) {
	var count atomic.Int64
	count.Store(1)
	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})
	requests := make(chan map[string]any, 2)
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "", "", roundTripClient(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		var body map[string]any
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			return nil, err
		}
		if body["event"] == "ao.daemon.started" {
			close(firstStarted)
			<-releaseFirst
		}
		requests <- body
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	sink.SetLifetimeSessions(func(context.Context) (int64, error) { return count.Load(), nil })
	sink.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.daemon.started", OccurredAt: time.Now()})
	select {
	case <-firstStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("first export did not start")
	}
	count.Store(2)
	sink.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.sessions.spawned", OccurredAt: time.Now()})
	count.Store(3)
	close(releaseFirst)
	if err := sink.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	<-requests
	spawn := <-requests
	props, ok := spawn["properties"].(map[string]any)
	if !ok || props["lifetime_sessions"] != float64(2) {
		t.Fatalf("queued spawn count = %#v, want 2", spawn["properties"])
	}
}

func TestProjectHashIsInstallationScoped(t *testing.T) {
	first, err := NewIdentity(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	second, err := NewIdentity(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	projectID := domain.ProjectID("ao")
	event := ports.TelemetryEvent{Name: "ao.sessions.spawned", ProjectID: &projectID}
	a := (&PostHogSink{ident: first}).properties(event)["project_id_hash"]
	b := (&PostHogSink{ident: second}).properties(event)["project_id_hash"]
	if a == b || a == sha256String(string(projectID)) {
		t.Fatalf("project hash is not installation scoped: %v %v", a, b)
	}
}

func TestUsageEventWaitsForPostHogBufferCapacity(t *testing.T) {
	for _, name := range []string{"ao.usage.messages_sent", "ao.prs.closed"} {
		t.Run(name, func(t *testing.T) {
			sink := &PostHogSink{ch: make(chan queuedPostHogEvent, 1), log: slog.Default()}
			sink.ch <- queuedPostHogEvent{event: ports.TelemetryEvent{Name: "queued"}}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			done := make(chan struct{})
			go func() {
				sink.Emit(ctx, ports.TelemetryEvent{Name: name})
				close(done)
			}()
			select {
			case <-done:
				t.Fatal("durable event dropped while the queue was full")
			case <-time.After(20 * time.Millisecond):
			}
			<-sink.ch
			select {
			case <-done:
			case <-ctx.Done():
				t.Fatal("durable event did not enter the queue after capacity opened")
			}
			if entry := <-sink.ch; entry.event.Name != name {
				t.Fatalf("queued event = %q", entry.event.Name)
			}
		})
	}
}

func TestUsageEventPayloadAllowlistRejectsContentAndInvalidIdentifiers(t *testing.T) {
	projectID := "e484ce2d-1eb9-445a-ae52-a2e088870328"
	sessionID := "0123456789abcdef0123456789abcdef"
	for _, name := range []string{"ao.usage.messages_sent", "ao.usage.worker_pr_associated", "ao.usage.worker_pr_merged", "ao.prs.closed"} {
		got := sanitizeRemotePayload(name, map[string]any{
			"project_telemetry_id": projectID,
			"session_telemetry_id": sessionID,
			"count":                int64(3),
			"historical":           true,
			"repo":                 "private/repo",
			"url":                  "https://github.com/private/repo/pull/1",
			"title":                "private PR title",
			"text":                 "private message",
		})
		if got["project_telemetry_id"] != projectID || got["count"] != int64(3) {
			t.Fatalf("%s required payload = %#v", name, got)
		}
		for _, forbidden := range []string{"repo", "url", "title", "text"} {
			if _, ok := got[forbidden]; ok {
				t.Fatalf("%s leaked %s", name, forbidden)
			}
		}
	}
	if got := sanitizeRemotePayload("ao.usage.messages_sent", map[string]any{
		"project_telemetry_id": "/private/repo", "session_telemetry_id": "worker-1",
	}); len(got) != 0 {
		t.Fatalf("invalid identifiers exported: %#v", got)
	}
}

func TestMergedViaOnlyExportsKnownSurfaces(t *testing.T) {
	for _, via := range []string{"desktop", "mobile", "cli", "github"} {
		got := sanitizeRemotePayload("ao.usage.worker_pr_merged", map[string]any{"merged_via": via})
		if got["merged_via"] != via {
			t.Fatalf("merged_via %q = %#v", via, got)
		}
	}
	for _, via := range []string{"other", "mobile_swipe", "https://example.com/private"} {
		got := sanitizeRemotePayload("ao.usage.worker_pr_merged", map[string]any{"merged_via": via})
		if _, ok := got["merged_via"]; ok {
			t.Fatalf("merged_via %q escaped sanitization: %#v", via, got)
		}
	}
}

func TestRenamedEventAllowlists(t *testing.T) {
	ended := sanitizeRemotePayload("ao.sessions.ended", map[string]any{
		"kind": "standalone", "duration_ms": int64(1500), "duration_s": int64(1), "text": "private",
	})
	if ended["kind"] != "standalone" || ended["duration_ms"] != int64(1500) || len(ended) != 2 {
		t.Fatalf("ended payload = %#v", ended)
	}
	closed := sanitizeRemotePayload("ao.prs.closed", map[string]any{
		"kind": "worker", "count": int64(1), "title": "private",
	})
	if closed["kind"] != "worker" || closed["count"] != int64(1) || len(closed) != 2 {
		t.Fatalf("closed payload = %#v", closed)
	}
}

// Each renamed daemon event goes on the wire under its new name, with its
// property allowlist moved to that name. No old name keeps an allowlist entry,
// so a reintroduced old emit site would lose its properties and stand out.
func TestRenamedDaemonEventsExportUnderNewName(t *testing.T) {
	requests := make(chan map[string]any, len(legacyEventNames))
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "", "", roundTripClient(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		var body map[string]any
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			return nil, err
		}
		requests <- body
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatalf("NewPostHogSink: %v", err)
	}
	for name, legacy := range legacyEventNames {
		for _, old := range legacy {
			if _, ok := remotePayloadAllowlist[old]; ok {
				t.Errorf("legacy name %q still has an allowlist entry", old)
			}
		}
		sink.Emit(context.Background(), ports.TelemetryEvent{Name: name, Source: "test", OccurredAt: time.Now().UTC(), Level: ports.TelemetryLevelInfo})
	}
	if err := sink.Close(context.Background()); err != nil {
		t.Fatalf("Close: %v", err)
	}
	close(requests)
	seen := map[string]bool{}
	for req := range requests {
		name, _ := req["event"].(string)
		if _, ok := legacyEventNames[name]; !ok {
			t.Errorf("exported %q, want one of the renamed names", name)
		}
		seen[name] = true
	}
	if len(seen) != len(legacyEventNames) {
		t.Fatalf("exported %d distinct names, want %d", len(seen), len(legacyEventNames))
	}
}

func TestPostHogSinkExportsForeignEventNames(t *testing.T) {
	var names []string
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "", "", roundTripClient(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		var body struct {
			Event string `json:"event"`
		}
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			return nil, err
		}
		names = append(names, body.Event)
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"to.open", "ddragon.event", "maestro.event", "tools.call", "ao.sessions.spawned"} {
		sink.Emit(context.Background(), ports.TelemetryEvent{Name: name, OccurredAt: time.Now()})
	}
	if err := sink.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(names) != 5 {
		t.Fatalf("exported names = %v", names)
	}
}

func TestSampleRateIsNotARemoteProperty(t *testing.T) {
	for _, name := range []string{"ao.http.5xx"} {
		got := sanitizeRemotePayload(name, map[string]any{"sample_rate": 0.01, "count": 3, "raw_error": "/private/path"})
		if _, kept := got["sample_rate"]; kept || got["count"] != int64(3) {
			t.Fatalf("%s payload = %#v, want count without sample_rate", name, got)
		}
		if _, leaked := got["raw_error"]; leaked {
			t.Fatalf("%s leaked raw error", name)
		}
	}
}

func TestPostHogSinkSanitizesPayloads(t *testing.T) {
	requests := make(chan map[string]any, 1)
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "", "", roundTripClient(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		var body map[string]any
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			return nil, err
		}
		requests <- body
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       http.NoBody,
		}, nil
	}), nil)
	if err != nil {
		t.Fatalf("NewPostHogSink: %v", err)
	}

	sink.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.daemon.panic",
		Source:     "http",
		OccurredAt: time.Unix(1700000000, 0).UTC(),
		Level:      ports.TelemetryLevelError,
		Payload: map[string]any{
			"component":         "httpd",
			"operation":         "http_request_panic",
			"method":            http.MethodGet,
			"path":              "/api/v1/sessions/demo",
			"panic_kind":        "error",
			"fingerprint":       "abc123",
			"stack_fingerprint": "def456",
			"panic":             "open /Users/name/private: no such file",
			"stack":             "stack trace with local path",
		},
	})
	if err := sink.Close(context.Background()); err != nil {
		t.Fatalf("Close: %v", err)
	}

	select {
	case req := <-requests:
		props, ok := req["properties"].(map[string]any)
		if !ok {
			t.Fatalf("properties type = %T, want map[string]any", req["properties"])
		}
		if props["component"] != "httpd" || props["operation"] != "http_request_panic" {
			t.Fatalf("sanitized properties = %#v, want allowlisted metadata", props)
		}
		if props["method"] != http.MethodGet || props["path"] != "/api/v1/sessions/demo" || props["panic_kind"] != "error" {
			t.Fatalf("sanitized properties = %#v, want allowlisted fields", props)
		}
		if props["fingerprint"] != "abc123" || props["stack_fingerprint"] != "def456" {
			t.Fatalf("sanitized properties = %#v, want exported fingerprints", props)
		}
		if _, ok := props["panic"]; ok {
			t.Fatalf("panic property should be dropped: %#v", props)
		}
		if _, ok := props["stack"]; ok {
			t.Fatalf("stack property should be dropped: %#v", props)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("PostHog sink did not send request")
	}
}

func TestPostHogSinkSanitizesAppActivePayload(t *testing.T) {
	requests := make(chan map[string]any, 1)
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "", "", roundTripClient(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		var body map[string]any
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			return nil, err
		}
		requests <- body
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       http.NoBody,
		}, nil
	}), nil)
	if err != nil {
		t.Fatalf("NewPostHogSink: %v", err)
	}

	sink.Emit(context.Background(), ports.TelemetryEvent{
		Name:       "ao.cli.active",
		Source:     "cli",
		OccurredAt: time.Unix(1700000000, 0).UTC(),
		Level:      ports.TelemetryLevelInfo,
		Payload: map[string]any{
			"channel":      "cli",
			"command":      "spawn",
			"command_path": "ao spawn",
			"ip":           "203.0.113.10",
			"country":      "US",
			"city":         "San Francisco",
			"latitude":     37.7749,
			"longitude":    -122.4194,
		},
	})
	if err := sink.Close(context.Background()); err != nil {
		t.Fatalf("Close: %v", err)
	}

	select {
	case req := <-requests:
		if got := req["event"]; got != "ao.cli.active" {
			t.Fatalf("event = %#v, want ao.cli.active", got)
		}
		props, ok := req["properties"].(map[string]any)
		if !ok {
			t.Fatalf("properties type = %T, want map[string]any", req["properties"])
		}
		if _, ok := props["legacy_event_name"]; ok {
			t.Fatalf("legacy_event_name = %#v, want absent after the rename", props["legacy_event_name"])
		}
		if props["telemetry_schema_version"] != float64(3) {
			t.Fatalf("telemetry_schema_version = %#v, want 3", props["telemetry_schema_version"])
		}
		if props["channel"] != "cli" || props["command"] != "spawn" || props["command_path"] != "ao spawn" {
			t.Fatalf("sanitized properties = %#v, want active CLI metadata", props)
		}
		for _, key := range []string{"ip", "country", "city", "latitude", "longitude"} {
			if _, ok := props[key]; ok {
				t.Fatalf("%s property should be dropped: %#v", key, props)
			}
		}
	case <-time.After(2 * time.Second):
		t.Fatal("PostHog sink did not send request")
	}
}

type roundTripClient func(*http.Request) (*http.Response, error)

func (f roundTripClient) Do(req *http.Request) (*http.Response, error) { return f(req) }

var _ postHogClient = roundTripClient(nil)

// Daemon events shipped with no version at all, so a session-spawn failure rate
// could not be attributed to a release. The supervisor supplies the version
// because the daemon binary has none that release tooling sets.
func TestPostHogSinkStampsAppVersionWhenSupplied(t *testing.T) {
	requests := make(chan map[string]any, 1)
	newSink := func(appVersion string) *PostHogSink {
		sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", appVersion, "", roundTripClient(func(req *http.Request) (*http.Response, error) {
			defer req.Body.Close()
			var body map[string]any
			if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
				return nil, err
			}
			requests <- body
			return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: http.NoBody}, nil
		}), nil)
		if err != nil {
			t.Fatalf("NewPostHogSink: %v", err)
		}
		return sink
	}

	emit := func(sink *PostHogSink) map[string]any {
		sink.Emit(context.Background(), ports.TelemetryEvent{
			Name:       "ao.sessions.spawn_failed",
			Source:     "session_service",
			OccurredAt: time.Unix(1700000000, 0).UTC(),
			Level:      ports.TelemetryLevelError,
		})
		select {
		case body := <-requests:
			props, ok := body["properties"].(map[string]any)
			if !ok {
				t.Fatalf("properties type = %T, want map[string]any", body["properties"])
			}
			return props
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for capture")
			return nil
		}
	}

	props := emit(newSink(" 0.11.2 "))
	if props["app_version"] != "0.11.2" || props["ao_version"] != "0.11.2" {
		t.Fatalf("version properties = %#v / %#v, want trimmed 0.11.2", props["app_version"], props["ao_version"])
	}

	// An unset supervisor env var must leave the properties off rather than
	// reporting a misleading placeholder that would pollute version breakdowns.
	props = emit(newSink(""))
	if _, ok := props["app_version"]; ok {
		t.Fatalf("app_version present without the option: %#v", props["app_version"])
	}
	if _, ok := props["ao_version"]; ok {
		t.Fatalf("ao_version present without the option: %#v", props["ao_version"])
	}
}

// An event name missing from remotePayloadAllowlist exports with no properties
// at all rather than failing loudly, so a key added at an emit site and not
// here ships silently stripped. These assertions are what a review-funnel
// dashboard actually reads: a renamed key is a broken chart, not a build
// failure, and nothing ties the emit sites to this map at compile time.
func TestReviewPayloadAllowlistCoversTheReviewFunnel(t *testing.T) {
	want := map[string][]string{
		"ao.reviews.triggered":      {"harness", "created_runs", "trigger", "rerun"},
		"ao.reviews.trigger_failed": {"error_kind", "error_type", "trigger"},
		"ao.reviews.submitted":      {"harness", "verdict", "duration_ms", "posted_to_provider", "trigger", "body_bytes", "auto_inject"},
		"ao.reviews.cancelled":      {"cancelled_runs"},
	}
	for name, keys := range want {
		allowed, ok := remotePayloadAllowlist[name]
		if !ok {
			t.Errorf("%s has no allowlist entry, so it would export with no properties", name)
			continue
		}
		for _, key := range keys {
			if _, ok := allowed[key]; !ok {
				t.Errorf("%s is missing allowlisted key %q", name, key)
			}
		}
		if len(allowed) != len(keys) {
			t.Errorf("%s allowlist has %d keys, want exactly %d (%v)", name, len(allowed), len(keys), keys)
		}
	}
}

// Review payloads carry counts, enums, and booleans. The review body is
// reviewer prose about someone's code; the PR URL and SHA identify the
// repository. None of them may survive into an exported property.
func TestReviewPayloadAllowlistRejectsIdentifyingKeys(t *testing.T) {
	forbidden := []string{"body", "pr_url", "url", "target_sha", "head_sha", "branch", "repo", "title", "review_body"}
	for name, allowed := range remotePayloadAllowlist {
		if !strings.HasPrefix(name, "ao.review.") {
			continue
		}
		for _, key := range forbidden {
			if _, ok := allowed[key]; ok {
				t.Errorf("%s allowlists identifying key %q", name, key)
			}
		}
	}
}

// The harness-update rollout dashboards read these keys; a key missing here
// would export stripped.
func TestHarnessUpdatePayloadAllowlistCoversTheRolloutMetrics(t *testing.T) {
	want := map[string][]string{
		"ao.harnesses.updated":          {"failure_cause", "harness", "level", "live_sessions", "result"},
		"ao.harness.update_idle_wait":   {"harness", "sessions", "wait_ms"},
		"ao.harnesses.version_switched": {"harness", "latency_ms", "mode", "result"},
	}
	for name, keys := range want {
		allowed, ok := remotePayloadAllowlist[name]
		if !ok {
			t.Errorf("%s has no allowlist entry", name)
			continue
		}
		if len(allowed) != len(keys) {
			t.Errorf("%s allowlist has %d keys, want %v", name, len(allowed), keys)
		}
		for _, key := range keys {
			if _, ok := allowed[key]; !ok {
				t.Errorf("%s is missing allowlisted key %q", name, key)
			}
		}
	}
}

// The launch dashboards read every daemon startup step; a key missing here
// would export stripped and leave that step's time unnamed. The steps match
// backend/internal/daemon/startup_timing.go.
func TestDaemonStartupPayloadAllowlistCoversEveryStep(t *testing.T) {
	want := map[string][]string{
		"ao.daemon.ready": {
			"prepare_ms", "lock_wait_ms", "store_open_ms", "lifecycle_setup_ms", "chat_setup_ms", "session_setup_ms",
			"install_recovery_ms", "services_setup_ms", "codex_recovery_ms", "startup_reconcile_ms", "listen_ms", "startup_ms",
		},
		"ao.daemon.startup_reconciled": {"chat_hosts_ms", "sessions_ms", "reviewer_recovery_ms", "runtime_ms", "reconcile_ms"},
	}
	for name, keys := range want {
		allowed, ok := remotePayloadAllowlist[name]
		if !ok {
			t.Errorf("%s has no allowlist entry", name)
			continue
		}
		if len(allowed) != len(keys) {
			t.Errorf("%s allowlist has %d keys, want %v", name, len(allowed), keys)
		}
		for _, key := range keys {
			if _, ok := allowed[key]; !ok {
				t.Errorf("%s is missing allowlisted key %q", name, key)
			}
		}
	}
}

// properties is pure, so the person-property derivation is exercised directly
// rather than through the HTTP fixture. When the sanitized payload carries the
// operator's GitHub handle, the sink mirrors it into $set and flips this one
// event to identified so a breakdown by github_actor is possible.
func TestPropertiesDerivesPersonSetFromGithubActor(t *testing.T) {
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "", "", roundTripClient(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = sink.Close(context.Background()) }()
	event := ports.TelemetryEvent{
		Name:    "ao.sessions.spawned",
		Source:  "session_service",
		Payload: map[string]any{"kind": "worker", "github_actor": "octocat"},
	}
	props := sink.properties(event)
	if props["github_actor"] != "octocat" {
		t.Fatalf("properties.github_actor = %#v, want octocat", props["github_actor"])
	}
	if props["$process_person_profile"] != true {
		t.Fatalf("properties.$process_person_profile = %#v, want true", props["$process_person_profile"])
	}
	set, ok := props["$set"].(map[string]any)
	if !ok {
		t.Fatalf("properties.$set type = %T, want map[string]any", props["$set"])
	}
	if set["github_actor"] != "octocat" {
		t.Fatalf("$set.github_actor = %#v, want octocat", set["github_actor"])
	}

	// A successful send records the identity. The next event carries the
	// handle but does not repeat its person properties.
	sink.send(context.Background(), event)
	next := sink.properties(event)
	if next["github_actor"] != "octocat" {
		t.Fatalf("second properties.github_actor = %#v, want octocat", next["github_actor"])
	}
	if _, ok := next["$set"]; ok {
		t.Fatalf("second event set a person profile again: %#v", next["$set"])
	}
	if next["$process_person_profile"] != false {
		t.Fatalf("second properties.$process_person_profile = %#v, want false", next["$process_person_profile"])
	}
}

func TestSanitizeRemotePayloadDropsUnlistedReviewKeys(t *testing.T) {
	got := sanitizeRemotePayload("ao.reviews.submitted", map[string]any{
		"verdict": "changes_requested",
		"trigger": "auto",
		"body":    "leaks credentials in src/config/prod.ts",
		"pr_url":  "https://github.com/acme/secret-repo/pull/7",
	})
	if got["verdict"] != "changes_requested" || got["trigger"] != "auto" {
		t.Fatalf("allowlisted keys were dropped: %#v", got)
	}
	if _, ok := got["body"]; ok {
		t.Fatalf("body survived sanitization: %#v", got)
	}
	if _, ok := got["pr_url"]; ok {
		t.Fatalf("pr_url survived sanitization: %#v", got)
	}
}

func TestSanitizeRemotePayloadKeepsWriteLockHolder(t *testing.T) {
	got := sanitizeRemotePayload("ao.daemon.write_lock_held", map[string]any{
		"caller":      "store.(*Store).DeleteTerminatedSession:933 | session.(*Service).DeleteExpired:1215",
		"duration_ms": int64(110482),
		"session_id":  "agent-orchestrator-1-374",
	})
	if got["caller"] != "store.(*Store).DeleteTerminatedSession:933 | session.(*Service).DeleteExpired:1215" || got["duration_ms"] != int64(110482) {
		t.Fatalf("write lock fields were dropped: %#v", got)
	}
	if _, ok := got["session_id"]; ok {
		t.Fatalf("session_id survived sanitization: %#v", got)
	}
}

// Older renderer builds wrote per-build values to person profiles, and nothing
// refreshed them, so a profile kept showing a months-old version. The one
// identified update clears them on the wire; later events stay anonymous.
func TestPostHogSinkClearsStalePersonProperties(t *testing.T) {
	requests := make(chan map[string]any, 2)
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "0.13.1-nightly.202609232348", "", roundTripClient(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		var body map[string]any
		if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
			t.Errorf("decode body: %v", err)
		}
		requests <- body
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"status":1}`))}, nil
	}), nil)
	if err != nil {
		t.Fatalf("NewPostHogSink: %v", err)
	}
	for range 2 {
		sink.Emit(context.Background(), ports.TelemetryEvent{
			Name:    "ao.sessions.spawned",
			Source:  "session_service",
			Payload: map[string]any{"github_actor": "octocat"},
		})
	}
	if err := sink.Close(context.Background()); err != nil {
		t.Fatalf("Close: %v", err)
	}
	close(requests)

	var bodies []map[string]any
	for body := range requests {
		bodies = append(bodies, body)
	}
	if len(bodies) != 2 {
		t.Fatalf("sent %d requests, want 2", len(bodies))
	}
	first, _ := bodies[0]["properties"].(map[string]any)
	unset, ok := first["$unset"].([]any)
	if !ok {
		t.Fatalf("first event $unset = %#v, want a list", first["$unset"])
	}
	got := map[string]bool{}
	for _, k := range unset {
		got[k.(string)] = true
	}
	for _, want := range []string{"ao_version", "app_version", "build_mode", "platform", "surface"} {
		if !got[want] {
			t.Errorf("$unset missing %q: %v", want, unset)
		}
	}
	if first["ao_version"] != "0.13.1-nightly.202609232348" {
		t.Errorf("event ao_version = %#v, want the running build", first["ao_version"])
	}
	second, _ := bodies[1]["properties"].(map[string]any)
	if _, ok := second["$unset"]; ok {
		t.Errorf("second event touched the profile again: %#v", second["$unset"])
	}
	if second["$process_person_profile"] != false {
		t.Errorf("second event $process_person_profile = %#v, want false", second["$process_person_profile"])
	}
}

func TestArtifactRegistrationPayloadsAreClosedVocabulary(t *testing.T) {
	leaks := map[string]any{"path": "/Users/alice/report.html", "name": "report.html", "session_id": "mer-1"}
	registered := map[string]any{"source": "artifacts_tab", "content_category": "html", "size_bucket": "s", "count": 2}
	maps.Copy(registered, leaks)
	got := sanitizeRemotePayload("ao.artifacts.registered", registered)
	if len(got) != 4 || got["source"] != "artifacts_tab" || got["content_category"] != "html" || got["size_bucket"] != "s" || got["count"] != int64(2) {
		t.Fatalf("registered payload = %#v", got)
	}
	bands := domain.NewArtifactVideoBands(500<<20, 1800, 1920)
	video := map[string]any{"video_size": bands.Size, "video_length": bands.Length, "video_side": bands.Side, "video_bitrate": bands.Bitrate}
	maps.Copy(video, leaks)
	got = sanitizeRemotePayload("ao.artifacts.registered", video)
	if len(got) != 4 || got["video_size"] != "500mb_1gb" || got["video_length"] != "30_60m" || got["video_side"] != "1281_1920" || got["video_bitrate"] != "2_4mbps" {
		t.Fatalf("video payload = %#v", got)
	}
	failed := map[string]any{"source": "worker", "reason": "outside_dir"}
	maps.Copy(failed, leaks)
	got = sanitizeRemotePayload("ao.artifacts.register_failed", failed)
	if len(got) != 2 || got["source"] != "worker" || got["reason"] != "outside_dir" {
		t.Fatalf("register_failed payload = %#v", got)
	}
	for key, hostile := range map[string]any{
		"source": "mer-1", "content_category": "/Users/alice/a.html", "size_bucket": "2048", "count": "/Users/alice/report.html",
		"video_size": "524288001", "video_length": "1801.5",
	} {
		if got := sanitizeRemotePayload("ao.artifacts.registered", map[string]any{key: hostile}); len(got) != 0 {
			t.Fatalf("accepted %s %#v: %#v", key, hostile, got)
		}
	}
	for _, count := range []any{0, -1, 2.5} {
		if got := sanitizeRemotePayload("ao.artifacts.registered", map[string]any{"count": count}); len(got) != 0 {
			t.Fatalf("accepted count %#v: %#v", count, got)
		}
	}
	if got := sanitizeRemotePayload("ao.artifacts.register_failed", map[string]any{"reason": "ARTIFACT_PATH_OUTSIDE_DIR: /Users/alice"}); len(got) != 0 {
		t.Fatalf("accepted a raw error as reason: %#v", got)
	}
}

func TestBrowserRunPayloadIsClosedVocabulary(t *testing.T) {
	got := sanitizeRemotePayload("ao.browser_runs.finished", map[string]any{
		"outcome": "script_error", "error_code": "ELEMENT_NOT_FOUND", "duration_ms": int64(12), "harness": "codex", "engine_version": "0.5.15", "step_open_tab": 2,
		"code": "page.goto()", "title": "Checking Alice's bank", "message": "https://bank.example",
	})
	if len(got) != 6 || got["outcome"] != "script_error" || got["error_code"] != "ELEMENT_NOT_FOUND" || got["step_open_tab"] != int64(2) || got["engine_version"] != "0.5.15" {
		t.Fatalf("payload = %#v", got)
	}
	for _, key := range telemetrymeta.BrowserRunKeys() {
		if got := sanitizeRemotePayload("ao.browser_runs.finished", map[string]any{key: "alice@bank.example"}); len(got) != 0 {
			t.Fatalf("accepted a page's text as %s: %#v", key, got)
		}
	}
}

func TestAutomationCreationPayloadIsClosedVocabulary(t *testing.T) {
	got := sanitizeRemotePayload("ao.automation.created", map[string]any{
		"template_id": "daily_pr_review_v1", "use_case": "pr_review",
		"prompt": "private", "display_name": "private", "project_id": "private",
		"repository": "private", "output": "private", "automation_id": "private",
	})
	if len(got) != 2 || got["template_id"] != "daily_pr_review_v1" || got["use_case"] != "pr_review" {
		t.Fatalf("payload = %#v", got)
	}
	for _, hostile := range []any{"private prompt", "PR_REVIEW", " pr_review ", 42, true, []string{"pr_review"}, map[string]any{"use_case": "pr_review"}} {
		got = sanitizeRemotePayload("ao.automation.created", map[string]any{"template_id": hostile, "use_case": hostile})
		if len(got) != 0 {
			t.Fatalf("accepted %#v: %#v", hostile, got)
		}
	}
	got = sanitizeRemotePayload("ao.automation.created", map[string]any{"template_id": "custom", "use_case": "unknown"})
	if len(got) != 2 {
		t.Fatalf("legacy defaults lost: %#v", got)
	}
}

func TestOfficialBuildStampAndReleaseChannels(t *testing.T) {
	for _, official := range []bool{false, true} {
		for _, tc := range []struct{ version, channel string }{
			{"1.2.3", "stable"}, {"1.2.3-rc.1", "rc"}, {"1.2.3-nightly.202612060000", "nightly"},
		} {
			sink := &PostHogSink{appVersion: tc.version, officialBuild: official}
			props := sink.properties(ports.TelemetryEvent{})
			if props["version_channel"] != tc.channel {
				t.Fatalf("channel = %v for %s", props["version_channel"], tc.version)
			}
			if got, exists := props["official_build"]; exists != official || (exists && got != true) {
				t.Fatalf("official stamp = %v, present = %v, want %v", got, exists, official)
			}
		}
	}
}

func TestEmitAndCloseDoNotWaitOnABlockedLifetimeSessionsRead(t *testing.T) {
	sink, err := NewPostHogSink(t.TempDir(), "phc_test", "https://us.i.posthog.com", "", "", roundTripClient(func(req *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusOK, Header: make(http.Header), Body: http.NoBody}, nil
	}), nil)
	if err != nil {
		t.Fatalf("NewPostHogSink: %v", err)
	}
	reading := make(chan struct{})
	sink.SetLifetimeSessions(func(ctx context.Context) (int64, error) {
		close(reading)
		<-ctx.Done()
		return 0, ctx.Err()
	})
	emitted := make(chan struct{})
	go func() {
		defer close(emitted)
		sink.Emit(context.Background(), ports.TelemetryEvent{Name: "ao.sessions.spawned", OccurredAt: time.Now().UTC(), Level: ports.TelemetryLevelInfo})
	}()
	<-reading
	closeCtx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	started := time.Now()
	_ = sink.Close(closeCtx)
	if took := time.Since(started); took > 1500*time.Millisecond {
		t.Fatalf("Close took %v while a lifetime sessions read was blocked", took)
	}
	select {
	case <-emitted:
	case <-time.After(lifetimeSessionsReadTimeout + time.Second):
		t.Fatal("Emit stayed blocked on the lifetime sessions read")
	}
}
