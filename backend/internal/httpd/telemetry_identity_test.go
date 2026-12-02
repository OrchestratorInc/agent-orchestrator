package httpd

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	telemetryadapter "github.com/aoagents/agent-orchestrator/backend/internal/adapters/telemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/sentryobs"
)

func TestTelemetryIdentityRoutes(t *testing.T) {
	dir := t.TempDir()
	ident, err := telemetryadapter.NewIdentity(dir)
	if err != nil {
		t.Fatal(err)
	}
	r := NewRouterWithControl(config.Config{DataDir: dir}, discardLogger(), nil, APIDeps{
		TelemetryIdentity: ident,
		LifetimeSessions:  func(context.Context) (int64, error) { return 3, nil },
		LifetimeWork:      func(context.Context) (int64, error) { return 0, nil },
	}, ControlDeps{})

	post := func(host, origin, body string) int {
		req := httptest.NewRequest(http.MethodPost, "http://"+host+"/internal/telemetry/identity", strings.NewReader(body))
		req.Host = host
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec.Code
	}
	get := func() map[string]any {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:3001/api/v1/telemetry/identity", nil)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET identity = %d: %s", rec.Code, rec.Body)
		}
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	// Install ID until someone signs in.
	if got := get(); got["distinctId"] != ident.Snapshot().InstallID || got["installId"] != ident.InstallID() || got["optedOut"] != false || got["lifetimeSessions"] != float64(3) || got["lifetimeWorkSessions"] != float64(0) {
		t.Fatalf("anonymous identity = %#v", got)
	}
	if _, ok := get()["isSignedIn"]; ok {
		t.Fatal("unresolved Cloud sign-in state was reported to the phone")
	}

	// Only loopback callers without an Origin (Electron main) may set the user.
	if c := post("127.0.0.1:3001", "app://renderer", `{"cloudUserId":"user_01H"}`); c != http.StatusForbidden {
		t.Fatalf("renderer origin = %d, want 403", c)
	}
	if c := post("evil.example:3001", "", `{"cloudUserId":"user_01H"}`); c != http.StatusForbidden {
		t.Fatalf("non-loopback host = %d, want 403", c)
	}
	if c := post("127.0.0.1:3001", "", `{"cloudUserId":"a@b.com"}`); c != http.StatusBadRequest {
		t.Fatalf("email-shaped id = %d, want 400", c)
	}
	if c := post("127.0.0.1:3001", "", `{"cloudUserId":"user_01H","email":"a@b.com"}`); c != http.StatusBadRequest {
		t.Fatalf("unknown field (email) = %d, want 400", c)
	}
	if c := post("127.0.0.1:3001", "", `{"cloudUserId":"user_01H"}`); c != http.StatusNoContent {
		t.Fatalf("valid sign-in = %d, want 204", c)
	}
	got := get()
	if got["distinctId"] != "user_01H" || got["cloudUserId"] != "user_01H" || got["installId"] != ident.InstallID() || got["isSignedIn"] != true {
		t.Fatalf("signed-in identity = %#v", got)
	}
	if _, ok := got["email"]; ok {
		t.Fatal("identity response leaks email")
	}
	// A plan-only body sets the Sentry plan and leaves the signed-in user alone.
	t.Cleanup(func() { sentryobs.SetPlan("unknown") })
	if c := post("127.0.0.1:3001", "", `{"plan":"pro"}`); c != http.StatusNoContent {
		t.Fatalf("plan-only = %d, want 204", c)
	}
	if c := post("127.0.0.1:3001", "app://renderer", `{"plan":"pro"}`); c != http.StatusForbidden {
		t.Fatalf("plan from renderer origin = %d, want 403", c)
	}
	if got := get(); got["cloudUserId"] != "user_01H" || got["isSignedIn"] != true {
		t.Fatalf("plan-only body changed the identity: %#v", got)
	}
	// Plan-only bodies are ordered on their own counter: a delayed older one is
	// refused, and a large plan sequence never blocks an identity hand-off.
	if c := post("127.0.0.1:3001", "", `{"plan":"free","sequence":2000}`); c != http.StatusNoContent {
		t.Fatalf("newer plan = %d, want 204", c)
	}
	if c := post("127.0.0.1:3001", "", `{"plan":"pro","sequence":1000}`); c != http.StatusConflict {
		t.Fatalf("stale plan = %d, want 409", c)
	}
	if c := post("127.0.0.1:3001", "", `{"cloudUserId":"user_01H","sequence":5}`); c != http.StatusNoContent {
		t.Fatalf("identity after plan sequences = %d, want 204", c)
	}
	if c := post("127.0.0.1:3001", "", `{"cloudUserId":""}`); c != http.StatusNoContent {
		t.Fatalf("sign-out = %d, want 204", c)
	}
	if got := get(); got["isSignedIn"] != false {
		t.Fatalf("known sign-out = %#v", got)
	}

	// Opt-out hides everything from the phone.
	if err := os.WriteFile(filepath.Join(dir, telemetryadapter.OptOutFile), []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got = get()
	if got["optedOut"] != true || got["distinctId"] != "" || got["installId"] != nil || got["lifetimeSessions"] != nil || got["isSignedIn"] != nil {
		t.Fatalf("opted-out identity = %#v", got)
	}
}

// The desktop hands the daemon its cloud_environment like the plan: a
// context-only body, from a fixed vocabulary, ordered on the context counter,
// leaving the signed-in user alone.
func TestTelemetryIdentityRouteHandsOffTheCloudEnvironment(t *testing.T) {
	dir := t.TempDir()
	ident, err := telemetryadapter.NewIdentity(dir)
	if err != nil {
		t.Fatal(err)
	}
	r := NewRouterWithControl(config.Config{DataDir: dir}, discardLogger(), nil, APIDeps{
		TelemetryIdentity: ident,
		LifetimeSessions:  func(context.Context) (int64, error) { return 0, nil },
		LifetimeWork:      func(context.Context) (int64, error) { return 0, nil },
	}, ControlDeps{})
	post := func(origin, body string) int {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3001/internal/telemetry/identity", strings.NewReader(body))
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec.Code
	}
	t.Cleanup(func() { sentryobs.SetPlan("unknown") })

	if got := ident.CloudEnvironment(); got != "" {
		t.Fatalf("cloud environment before any hand-off = %q, want none known", got)
	}
	if c := post("", `{"cloudUserId":"user_01H","sequence":1}`); c != http.StatusNoContent {
		t.Fatalf("sign-in = %d, want 204", c)
	}
	if c := post("", `{"cloudEnvironment":"other"}`); c != http.StatusNoContent {
		t.Fatalf("cloud environment = %d, want 204", c)
	}
	if got := ident.CloudEnvironment(); got != "other" {
		t.Fatalf("cloud environment = %q, want other", got)
	}
	if snap := ident.Snapshot(); snap.CloudUserID != "user_01H" {
		t.Fatalf("a cloud environment body changed the identity: %#v", snap)
	}
	// Only the vocabulary crosses, never a URL; a refused body changes nothing.
	for _, body := range []string{`{"cloudEnvironment":"https://cloud.example.test"}`, `{"cloudEnvironment":"staging"}`, `{"cloudEnvironment":""}`} {
		if c := post("", body); c != http.StatusBadRequest {
			t.Fatalf("%s = %d, want 400", body, c)
		}
	}
	if c := post("app://renderer", `{"cloudEnvironment":"production"}`); c != http.StatusForbidden {
		t.Fatalf("cloud environment from renderer origin = %d, want 403", c)
	}
	if got := ident.CloudEnvironment(); got != "other" {
		t.Fatalf("a refused body changed the cloud environment to %q", got)
	}
	// Ordered with the plan on the context counter: a delayed older value is refused.
	if c := post("", `{"cloudEnvironment":"production","sequence":3000}`); c != http.StatusNoContent {
		t.Fatalf("newer cloud environment = %d, want 204", c)
	}
	if c := post("", `{"cloudEnvironment":"none","sequence":2500}`); c != http.StatusConflict {
		t.Fatalf("stale cloud environment = %d, want 409", c)
	}
	if c := post("", `{"plan":"pro","sequence":2900}`); c != http.StatusConflict {
		t.Fatalf("stale plan after a newer cloud environment = %d, want 409", c)
	}
	if got := ident.CloudEnvironment(); got != "production" {
		t.Fatalf("cloud environment after a stale body = %q, want production", got)
	}
	// The context counter never blocks an identity hand-off.
	if c := post("", `{"cloudUserId":"user_01H","sequence":2}`); c != http.StatusNoContent {
		t.Fatalf("identity after context sequences = %d, want 204", c)
	}
}

// A sign-out whose install ID rotation fails must not leave the phone on the
// ID that is still linked to the previous account.
func TestTelemetryIdentityRouteSuppressesPhoneAfterFailedRotation(t *testing.T) {
	dir := t.TempDir()
	ident, err := telemetryadapter.NewIdentity(dir)
	if err != nil {
		t.Fatal(err)
	}
	r := NewRouterWithControl(config.Config{DataDir: dir}, discardLogger(), nil, APIDeps{TelemetryIdentity: ident}, ControlDeps{})
	post := func(body string) int {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3001/internal/telemetry/identity", strings.NewReader(body))
		req.Host = "127.0.0.1:3001"
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec.Code
	}
	get := func() map[string]any {
		req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:3001/api/v1/telemetry/identity", nil)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		var out map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	if c := post(`{"cloudUserId":"user_A"}`); c != http.StatusNoContent {
		t.Fatalf("sign-in = %d", c)
	}
	// A non-empty directory where the anonymous ID file lives makes the rename fail.
	idPath := filepath.Join(dir, "telemetry_anonymous_id")
	if err := os.MkdirAll(filepath.Join(idPath, "x"), 0o700); err != nil {
		t.Fatal(err)
	}
	if c := post(`{"cloudUserId":""}`); c != http.StatusInternalServerError {
		t.Fatalf("failed rotation = %d, want 500", c)
	}
	got := get()
	if got["optedOut"] != true {
		t.Fatalf("phone must be told to stop after a failed rotation: %#v", got)
	}
	for _, k := range []string{"distinctId", "cloudUserId", "githubLogin"} {
		if v, ok := got[k]; ok && v != "" {
			t.Fatalf("%s leaked while suppressed: %#v", k, got)
		}
	}

	// Recovery lifts the suppression and hands out the retired-and-replaced ID.
	if err := os.RemoveAll(idPath); err != nil {
		t.Fatal(err)
	}
	if c := post(`{"cloudUserId":""}`); c != http.StatusNoContent {
		t.Fatalf("retry = %d, want 204", c)
	}
	got = get()
	if got["optedOut"] != false || got["distinctId"] == "" {
		t.Fatalf("suppression not lifted after recovery: %#v", got)
	}
}

// A request delayed past the client's timeout can reach the daemon after a newer
// one. The daemon must keep the newer identity.
func TestTelemetryIdentityRouteRejectsAnOlderSequence(t *testing.T) {
	dir := t.TempDir()
	ident, err := telemetryadapter.NewIdentity(dir)
	if err != nil {
		t.Fatal(err)
	}
	r := NewRouterWithControl(config.Config{DataDir: dir}, discardLogger(), nil, APIDeps{TelemetryIdentity: ident}, ControlDeps{})
	var lastBody string
	post := func(body string) int {
		req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:3001/internal/telemetry/identity", strings.NewReader(body))
		req.Host = "127.0.0.1:3001"
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		lastBody = rec.Body.String()
		return rec.Code
	}

	if c := post(`{"cloudUserId":"user_B","sequence":20}`); c != http.StatusNoContent {
		t.Fatalf("newer request = %d", c)
	}
	if c := post(`{"cloudUserId":"user_A","sequence":10}`); c != http.StatusConflict {
		t.Fatalf("late older request = %d, want 409", c)
	}
	// The rejection tells a client whose clock regressed where the daemon is.
	if !strings.Contains(lastBody, `"lastSequence":20`) {
		t.Fatalf("409 body should carry the daemon's sequence: %s", lastBody)
	}
	if got := ident.Snapshot().CloudUserID; got != "user_B" {
		t.Fatalf("daemon ended on %q, want user_B", got)
	}
	// Sign-out that was sent after B wins; the same sequence is an idempotent retry.
	if c := post(`{"cloudUserId":"","sequence":30}`); c != http.StatusNoContent {
		t.Fatalf("sign-out = %d", c)
	}
	if c := post(`{"cloudUserId":"","sequence":30}`); c != http.StatusNoContent {
		t.Fatalf("retry of the same sequence = %d", c)
	}
	if c := post(`{"cloudUserId":"user_B","sequence":25}`); c != http.StatusConflict {
		t.Fatalf("late request after sign-out = %d, want 409", c)
	}
	if got := ident.Snapshot().CloudUserID; got != "" {
		t.Fatalf("daemon ended on %q, want signed out", got)
	}
}
