package browser

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type recordingNotifier struct {
	mu       sync.Mutex
	notified []ports.NotificationIntent
	resolved []ports.NotificationResolution
}

func (n *recordingNotifier) Notify(_ context.Context, intent ports.NotificationIntent) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.notified = append(n.notified, intent)
	return nil
}

func (n *recordingNotifier) Resolve(_ context.Context, res ports.NotificationResolution) error {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.resolved = append(n.resolved, res)
	return nil
}

func TestRunHandoffValidationAndTargets(t *testing.T) {
	panel := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}}
	svc, token := newRunTestService(t, panel, "proj")

	if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{"handoff": "  Sign in  "}); err != nil {
		t.Fatalf("handoff run: %v", err)
	}
	if panel.lastArgs["handoff"] != "Sign in" || panel.lastArgs["code"] != nil {
		t.Fatalf("args = %#v", panel.lastArgs)
	}
	for name, args := range map[string]map[string]interface{}{
		"blank":      {"handoff": " "},
		"not text":   {"handoff": 3},
		"oversized":  {"handoff": strings.Repeat("h", maxHandoffChars+1)},
		"with code":  {"handoff": "Pay", "code": "1"},
		"with reset": {"handoff": "Pay", "reset": false},
	} {
		if _, _, err := svc.Execute(context.Background(), "s1", token, "run", args); apiErrorCode(err) != "INVALID_ARGUMENT" {
			t.Fatalf("%s: err = %v", name, err)
		}
	}

	chrome := &protocolRuntime{status: browserruntime.Status{Connected: true, ProtocolVersion: browserruntime.ProtocolVersion}}
	targets, err := OpenTargetStore(filepath.Join(t.TempDir(), "targets.json"))
	if err != nil {
		t.Fatal(err)
	}
	svc.UseChrome(chrome, targets, nil)
	if _, _, err := svc.Execute(context.Background(), "s1", token, "target", map[string]interface{}{"target": TargetChrome}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.Execute(context.Background(), "s1", token, "run", map[string]interface{}{"handoff": "Sign in"}); apiErrorCode(err) != "BROWSER_HANDOFF_CHROME_UNSUPPORTED" {
		t.Fatalf("chrome handoff err = %v", err)
	}
}

func TestHandoffNotifiesOnlyAfterTheDelayAndResolves(t *testing.T) {
	defer func(delay time.Duration) { handoffNotifyDelay = delay }(handoffNotifyDelay)
	handoffNotifyDelay = 50 * time.Millisecond
	notes := &recordingNotifier{}
	svc := &Service{}
	svc.UseHandoffNotifications(notes, nil)
	session := domain.Session{SessionRecord: domain.SessionRecord{ID: "s1", ProjectID: "p1", DisplayName: "Fix login"}}

	svc.notifyHandoff(session)()
	if len(notes.notified)+len(notes.resolved) != 0 {
		t.Fatalf("a quick handoff notified: %+v %+v", notes.notified, notes.resolved)
	}

	done := svc.notifyHandoff(session)
	time.Sleep(handoffNotifyDelay + 100*time.Millisecond)
	done()
	notes.mu.Lock()
	defer notes.mu.Unlock()
	if len(notes.notified) != 1 || len(notes.resolved) != 1 {
		t.Fatalf("notified=%+v resolved=%+v", notes.notified, notes.resolved)
	}
	intent := notes.notified[0]
	if intent.Type != domain.NotificationNeedsInput || intent.SessionID != "s1" || intent.SessionDisplayName != "Fix login" ||
		!strings.HasPrefix(intent.SourceKey, "browser_handoff:s1:") || notes.resolved[0].SessionID != "s1" || notes.resolved[0].Type != intent.Type {
		t.Fatalf("intent=%+v resolved=%+v", intent, notes.resolved[0])
	}
}
