package browser

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/browserruntime"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
)

type argsRuntime struct {
	action string
	args   map[string]interface{}
}

func (f *argsRuntime) Status() browserruntime.Status { return browserruntime.Status{Connected: true} }

func (f *argsRuntime) Execute(_ context.Context, _ domain.SessionID, action string, args map[string]interface{}) (browserruntime.Result, error) {
	f.action, f.args = action, args
	return browserruntime.Result{}, nil
}

func vaultService(t *testing.T, projectID domain.ProjectID) (*Service, *argsRuntime, string) {
	t.Helper()
	authority := NewAuthority()
	token, verifier, err := authority.Issue("s1")
	if err != nil {
		t.Fatal(err)
	}
	runtime := &argsRuntime{}
	service := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID:        "s1",
		ProjectID: projectID,
		Metadata:  domain.SessionMetadata{BrowserCapabilityVerifier: verifier},
	}}}, runtime, authority)
	return service, runtime, token
}

type vaultRuntime struct {
	mu       sync.Mutex
	describe map[string]interface{}
	err      error
	calls    []string
	last     map[string]interface{}
}

func (r *vaultRuntime) Status() browserruntime.Status { return browserruntime.Status{Connected: true} }

func (r *vaultRuntime) Execute(_ context.Context, _ domain.SessionID, action string, args map[string]interface{}) (browserruntime.Result, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, action)
	if action == vaultDescribeAction {
		if r.err != nil {
			return browserruntime.Result{}, r.err
		}
		return browserruntime.Result{Value: r.describe}, nil
	}
	r.last = args
	return browserruntime.Result{Value: map[string]interface{}{"filled": true, "value": "••••"}}, nil
}

func describedDemo() map[string]interface{} {
	return map[string]interface{}{
		"origin": "https://app.example.test", "pageUrl": "https://app.example.test/login", "pageTitle": "Sign in",
		"item": map[string]interface{}{"id": "i1", "label": "Demo app", "username": "alice@example.test"},
	}
}

func vaultServiceWithRuntime(t *testing.T, rt runtime, projectID domain.ProjectID) (*Service, string) {
	t.Helper()
	authority := NewAuthority()
	token, verifier, err := authority.Issue("s1")
	if err != nil {
		t.Fatal(err)
	}
	svc := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID: "s1", ProjectID: projectID, Metadata: domain.SessionMetadata{BrowserCapabilityVerifier: verifier},
	}}}, rt, authority)
	return svc, token
}

func TestStandaloneSessionsFillWithAnEmptyProject(t *testing.T) {
	rt := &vaultRuntime{describe: describedDemo()}
	svc, token := vaultServiceWithRuntime(t, rt, "")
	args := map[string]interface{}{"projectId": "proj-a"}
	if _, _, err := svc.Execute(context.Background(), "s1", token, "login", args); err != nil {
		t.Fatal(err)
	}
	if projectID, ok := rt.last["projectId"]; !ok || projectID != "" {
		t.Fatalf("dispatched args = %v", rt.last)
	}
}

func TestOtherActionsDoNotGainAProject(t *testing.T) {
	service, runtime, token := vaultService(t, "proj-a")
	if _, _, err := service.Execute(context.Background(), "s1", token, "snapshot", map[string]interface{}{}); err != nil {
		t.Fatal(err)
	}
	if _, ok := runtime.args["projectId"]; ok {
		t.Fatalf("snapshot args = %v", runtime.args)
	}
}

func TestCredentialFillsAreRefusedInChromeMode(t *testing.T) {
	service, _, chrome, store, token := chromeService(t)
	if err := store.Set("s1", TargetChrome); err != nil {
		t.Fatal(err)
	}
	if _, _, err := service.Execute(context.Background(), "s1", token, "login", nil); apiErrorCode(err) != "BROWSER_VAULT_CHROME_UNSUPPORTED" {
		t.Fatalf("err = %v", err)
	}
	if len(chrome.actions) != 0 {
		t.Fatalf("Chrome extension received %v", chrome.actions)
	}
}

func TestCredentialFillStampsOriginAndItemWithoutSecret(t *testing.T) {
	rt := &vaultRuntime{describe: describedDemo()}
	svc, token := vaultServiceWithRuntime(t, rt, "proj-a")

	args := map[string]interface{}{"ref": "e3", "itemId": "i1", "field": "password", "approvedOrigin": "https://evil.test"}
	if _, _, err := svc.Execute(context.Background(), "s1", token, "fill-secret", args); err != nil {
		t.Fatal(err)
	}
	if rt.last["approvedOrigin"] != "https://app.example.test" || rt.last["projectId"] != "proj-a" || rt.last["itemId"] != "i1" {
		t.Fatalf("dispatched args = %v", rt.last)
	}
	if got := strings.Join(rt.calls, ","); got != "vault-describe,fill-secret" {
		t.Fatalf("calls = %s", got)
	}
}

func TestCredentialLoginListsCandidates(t *testing.T) {
	rt := &vaultRuntime{describe: map[string]interface{}{
		"origin":     "https://app.example.test",
		"candidates": []interface{}{map[string]interface{}{"id": "i1", "label": "A", "username": "a"}},
	}}
	svc, token := vaultServiceWithRuntime(t, rt, "proj-a")
	result, _, err := svc.Execute(context.Background(), "s1", token, "login", nil)
	if err != nil {
		t.Fatal(err)
	}
	value, _ := result.Value.(map[string]interface{})
	if _, ok := value["candidates"]; !ok {
		t.Fatalf("result = %v", result.Value)
	}
	if got := strings.Join(rt.calls, ","); got != "vault-describe" {
		t.Fatalf("calls = %s", got)
	}
}

func TestCredentialDescribeFailurePropagates(t *testing.T) {
	rt := &vaultRuntime{err: apierr.Invalid("BROWSER_VAULT_NO_MATCH", "No saved credential for https://evil.test", nil)}
	svc, token := vaultServiceWithRuntime(t, rt, "proj-a")
	_, _, err := svc.Execute(context.Background(), "s1", token, "login", nil)
	if apiErrorCode(err) != "BROWSER_VAULT_NO_MATCH" {
		t.Fatalf("err = %v", err)
	}
}

func TestCredentialFillsAreRefusedOnLoopbackOrigins(t *testing.T) {
	for _, origin := range []string{
		"http://localhost:4173",
		"https://localhost:8443",
		"http://app.localhost:3000",
		"http://localhost.:3000",
		"http://127.0.0.1:8080",
		"http://127.0.0.2:3000",
		"http://[::1]:3000",
		"http://[::ffff:127.0.0.1]:3000",
		"http://0.0.0.0:3000",
	} {
		for _, action := range []string{"login", "fill-secret"} {
			rt := &vaultRuntime{describe: map[string]interface{}{
				"origin":    origin,
				"pageUrl":   origin + "/login",
				"pageTitle": "Sign in",
				"item":      map[string]interface{}{"id": "i1", "label": "Local app", "username": "alice@example.test"},
			}}
			svc, token := vaultServiceWithRuntime(t, rt, "proj-a")
			_, _, err := svc.Execute(context.Background(), "s1", token, action, map[string]interface{}{"ref": "e2", "itemId": "i1", "field": "password"})
			if apiErrorCode(err) != "BROWSER_VAULT_LOOPBACK_REFUSED" {
				t.Fatalf("%s %s: err = %v, want BROWSER_VAULT_LOOPBACK_REFUSED", action, origin, err)
			}
			if got := strings.Join(rt.calls, ","); got != "vault-describe" {
				t.Fatalf("%s %s: calls = %s, want fill never dispatched", action, origin, got)
			}
		}
	}
}
