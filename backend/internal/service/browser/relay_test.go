package browser

import (
	"context"
	"path/filepath"
	"slices"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// relayChrome records what reaches the user's Chrome.
type relayChrome struct {
	mu        sync.Mutex
	calls     []string
	destroyed []domain.SessionID
}

func (r *relayChrome) Status() browserruntime.Status { return browserruntime.Status{Connected: true} }

func (r *relayChrome) Execute(_ context.Context, sessionID domain.SessionID, action string, _ map[string]interface{}) (browserruntime.Result, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, string(sessionID)+"/"+action)
	return browserruntime.Result{RequestID: "r1"}, nil
}

func (r *relayChrome) DestroySession(_ context.Context, sessionID domain.SessionID) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.destroyed = append(r.destroyed, sessionID)
	return nil
}

func (r *relayChrome) received() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.calls)
}

func relayService(t *testing.T, chrome runtime) *Service {
	t.Helper()
	svc := New(fakeSessions{}, &fakeRuntime{}, NewAuthority())
	if chrome != nil {
		targets, err := OpenTargetStore(filepath.Join(t.TempDir(), "targets.json"))
		if err != nil {
			t.Fatal(err)
		}
		svc.UseChrome(chrome, targets, nil)
	}
	return svc
}

func TestRelayedCommandsRunInChromeAsTheCloudSession(t *testing.T) {
	chrome := &relayChrome{}
	svc := relayService(t, chrome)
	if _, err := svc.ExecuteRelayed(context.Background(), "abc-123", " Snapshot ", nil); err != nil {
		t.Fatal(err)
	}
	if got := chrome.received(); !slices.Equal(got, []string{RelaySessionPrefix + "abc-123/snapshot"}) {
		t.Fatalf("chrome received %v", got)
	}
}

func TestRelayRefusesLocalOnlyActionsAndBadIDs(t *testing.T) {
	chrome := &relayChrome{}
	svc := relayService(t, chrome)
	for _, action := range []string{"target", "profile", "fill-secret", "login", "app-highlight", "devtools-open"} {
		if _, err := svc.ExecuteRelayed(context.Background(), "abc", action, nil); apiErrorCode(err) != "BROWSER_RELAY_ACTION_FORBIDDEN" {
			t.Fatalf("%s: err = %v", action, err)
		}
	}
	if _, err := svc.ExecuteRelayed(context.Background(), "abc", "describe", nil); apiErrorCode(err) != "BROWSER_ACTION_UNSUPPORTED" {
		t.Fatalf("describe: err = %v", err)
	}
	for _, id := range []string{"", "../x", "a b", string(make([]byte, 65))} {
		if _, err := svc.ExecuteRelayed(context.Background(), id, "snapshot", nil); apiErrorCode(err) != "INVALID_ARGUMENT" {
			t.Fatalf("id %q: err = %v", id, err)
		}
	}
	if len(chrome.received()) != 0 {
		t.Fatalf("chrome received %v", chrome.received())
	}
}

func TestRelayNeedsChromeMode(t *testing.T) {
	svc := relayService(t, nil)
	if _, err := svc.ExecuteRelayed(context.Background(), "abc", "snapshot", nil); apiErrorCode(err) != "BROWSER_CHROME_UNAVAILABLE" {
		t.Fatalf("err = %v", err)
	}
	if err := svc.EndRelayed(context.Background(), "abc"); err != nil {
		t.Fatalf("end without Chrome: %v", err)
	}
}

func TestEndRelayedClosesTheCloudSessionInChrome(t *testing.T) {
	chrome := &relayChrome{}
	svc := relayService(t, chrome)
	if err := svc.EndRelayed(context.Background(), "abc"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(chrome.destroyed, []domain.SessionID{"cloud-abc"}) {
		t.Fatalf("destroyed %v", chrome.destroyed)
	}
}
