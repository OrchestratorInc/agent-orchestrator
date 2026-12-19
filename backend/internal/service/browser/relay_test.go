package browser

import (
	"context"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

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

// settlingChrome plays an extension that keeps working on a cancelled
// command until the test lets it stop, as ExecuteSettled waits for.
type settlingChrome struct {
	relayChrome
	started  chan struct{}
	release  chan struct{}
	order    []string
	orderMu  sync.Mutex
	canceled chan struct{}
}

func newSettlingChrome() *settlingChrome {
	return &settlingChrome{started: make(chan struct{}, 8), release: make(chan struct{}), canceled: make(chan struct{}, 8)}
}

func (c *settlingChrome) note(event string) {
	c.orderMu.Lock()
	defer c.orderMu.Unlock()
	c.order = append(c.order, event)
}

func (c *settlingChrome) events() []string {
	c.orderMu.Lock()
	defer c.orderMu.Unlock()
	return slices.Clone(c.order)
}

func (c *settlingChrome) ExecuteSettled(ctx context.Context, _ time.Duration, _ domain.SessionID, action string, _ map[string]interface{}) (browserruntime.Result, error) {
	c.started <- struct{}{}
	<-ctx.Done()
	c.canceled <- struct{}{}
	<-c.release // Chrome is still finishing the command.
	c.note("stopped " + action)
	return browserruntime.Result{}, ctx.Err()
}

func (c *settlingChrome) DestroySession(ctx context.Context, sessionID domain.SessionID) error {
	c.note("destroy " + string(sessionID))
	return c.relayChrome.DestroySession(ctx, sessionID)
}

func TestEndRelayedWaitsForRunningCommandsToStopInChrome(t *testing.T) {
	chrome := newSettlingChrome()
	svc := relayService(t, chrome)
	done := make(chan error, 1)
	go func() {
		_, err := svc.ExecuteRelayed(context.Background(), "abc", "wait", nil)
		done <- err
	}()
	<-chrome.started

	ended := make(chan error, 1)
	go func() { ended <- svc.EndRelayed(context.Background(), "abc") }()
	<-chrome.canceled // the end cancelled the running command
	if _, err := svc.ExecuteRelayed(context.Background(), "abc", "snapshot", nil); apiErrorCode(err) != "BROWSER_RELAY_SESSION_ENDED" {
		t.Fatalf("command after end: err = %v", err)
	}
	select {
	case err := <-ended:
		t.Fatalf("teardown finished while Chrome still ran a command: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	if got := chrome.events(); len(got) != 0 {
		t.Fatalf("events before Chrome stopped: %v", got)
	}

	close(chrome.release)
	if err := <-ended; err != nil {
		t.Fatalf("end: %v", err)
	}
	<-done
	if got := chrome.events(); !slices.Equal(got, []string{"stopped wait", "destroy cloud-abc"}) {
		t.Fatalf("events = %v", got)
	}
	// Ending again only waits for the teardown that already ran.
	if err := svc.EndRelayed(context.Background(), "abc"); err != nil {
		t.Fatalf("second end: %v", err)
	}
	if len(chrome.destroyed) != 1 {
		t.Fatalf("destroyed %v", chrome.destroyed)
	}
}

func TestEndRelayedTearsDownLaterWhenItsWaitRunsOut(t *testing.T) {
	chrome := newSettlingChrome()
	svc := relayService(t, chrome)
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = svc.ExecuteRelayed(context.Background(), "abc", "wait", nil)
	}()
	<-chrome.started
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := svc.EndRelayed(ctx, "abc"); err == nil {
		t.Fatal("end returned before Chrome stopped the command")
	}
	close(chrome.release)
	<-done
	if got := chrome.events(); !slices.Equal(got, []string{"stopped wait", "destroy cloud-abc"}) {
		t.Fatalf("events = %v", got)
	}
}

// forceChrome is a Chrome runtime that queues teardown while disconnected.
type forceChrome struct {
	relayChrome
	forced []domain.SessionID
}

func (c *forceChrome) ForceDestroySession(_ context.Context, sessionID domain.SessionID) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.forced = append(c.forced, sessionID)
	return nil
}

func TestEndRelayedUsesTheRetryableTeardown(t *testing.T) {
	chrome := &forceChrome{}
	svc := relayService(t, chrome)
	if err := svc.EndRelayed(context.Background(), "abc"); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(chrome.forced, []domain.SessionID{"cloud-abc"}) || len(chrome.destroyed) != 0 {
		t.Fatalf("forced %v destroyed %v", chrome.forced, chrome.destroyed)
	}
}

// ctxForceChrome fails a teardown whose context is already done, as the
// broker does when it cannot send it.
type ctxForceChrome struct{ forceChrome }

func (c *ctxForceChrome) ForceDestroySession(ctx context.Context, sessionID domain.SessionID) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return c.forceChrome.ForceDestroySession(ctx, sessionID)
}

func TestEndRelayedTearsDownEvenWhenTheCallerIsGone(t *testing.T) {
	chrome := &ctxForceChrome{}
	svc := relayService(t, chrome)
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	_ = svc.EndRelayed(gone, "abc")
	// A later end waits for the same teardown, which must have succeeded.
	if err := svc.EndRelayed(context.Background(), "abc"); err != nil {
		t.Fatalf("teardown failed with the caller's context: %v", err)
	}
	chrome.mu.Lock()
	defer chrome.mu.Unlock()
	if !slices.Equal(chrome.forced, []domain.SessionID{"cloud-abc"}) {
		t.Fatalf("forced %v", chrome.forced)
	}
}
