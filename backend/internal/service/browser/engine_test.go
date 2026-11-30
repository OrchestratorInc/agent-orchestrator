package browser

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// panelEngineRuntime is the Browser panel as the engine path sees it: the
// "engine" action answers the gate's reads like a remote agent browser
// (fakeRemote), refuses what refuse names, and records the rest.
type panelEngineRuntime struct {
	page *fakeRemote

	mu       sync.Mutex
	checked  [][]string
	internal [][]string
	refuse   string
}

func (p *panelEngineRuntime) Status() browserruntime.Status {
	return browserruntime.Status{Connected: true}
}

func (p *panelEngineRuntime) Execute(ctx context.Context, _ domain.SessionID, action string, args map[string]interface{}) (browserruntime.Result, error) {
	if action != "engine" {
		return browserruntime.Result{}, errors.New("unexpected action " + action)
	}
	raw, _ := args["argv"].([]string)
	argv := slices.Clone(raw)
	p.mu.Lock()
	switch {
	case args["check"] == true:
		p.checked = append(p.checked, argv)
		refused := p.refuse != "" && argv[0] == p.refuse
		p.mu.Unlock()
		if refused {
			return browserruntime.Result{}, errors.New("not available in the engine's syntax")
		}
		return browserruntime.Result{Value: map[string]interface{}{"ok": true}}, nil
	case args["internal"] == true:
		p.internal = append(p.internal, argv)
	}
	p.mu.Unlock()
	out, err := p.page.Forward(ctx, argv, nil)
	if err != nil {
		return browserruntime.Result{}, err
	}
	return browserruntime.Result{Value: map[string]interface{}{"output": out.Output}}, nil
}

func engineService(t *testing.T, panel *panelEngineRuntime) (*Service, *approval.Gate, string) {
	t.Helper()
	authority := NewAuthority()
	token, verifier, err := authority.Issue("s1")
	if err != nil {
		t.Fatal(err)
	}
	svc := New(fakeSessions{session: domain.Session{SessionRecord: domain.SessionRecord{
		ID: "s1", Metadata: domain.SessionMetadata{BrowserCapabilityVerifier: verifier},
	}}}, panel, authority)
	gate, err := approval.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	svc.UseApprovals(gate, 2*time.Second)
	return svc, gate, token
}

func TestEngineBenignCommandsRunWithoutAsking(t *testing.T) {
	panel := &panelEngineRuntime{page: &fakeRemote{refs: checkoutRefs}}
	svc, gate, token := engineService(t, panel)
	for _, args := range [][]string{{"is", "visible", "e2"}, {"get", "box", "@e2"}, {"diff", "snapshot"}} {
		out, err := svc.ExecuteEngine(context.Background(), "s1", token, args)
		if err != nil || out.Output != "done" {
			t.Fatalf("%v: out=%+v err=%v", args, out, err)
		}
	}
	if len(gate.Pending()) != 0 || len(panel.page.sent()) != 3 || len(panel.checked) != 3 {
		t.Fatalf("pending=%d sent=%v checked=%v", len(gate.Pending()), panel.page.sent(), panel.checked)
	}
}

func TestEngineFindThatPaysAsksAndReadsThePanel(t *testing.T) {
	panel := &panelEngineRuntime{page: &fakeRemote{
		refs:    checkoutRefs,
		focused: `{"success":true,"data":{"result":{"role":"button","name":"Place order","isSubmit":true,"formHasPayment":true}}}`,
	}}
	svc, gate, token := engineService(t, panel)
	asked := answer(t, gate, approval.DecisionDeny)

	_, err := svc.ExecuteEngine(context.Background(), "s1", token, []string{"find", "role", "button", "click", "--name", "Place order"})

	if apiErrorCode(err) != "BROWSER_ACTION_DENIED" {
		t.Fatalf("err = %v", err)
	}
	if p := <-asked; p.Category != approval.CategoryPayment {
		t.Fatalf("prompt = %+v", p)
	}
	if len(panel.page.sent()) != 0 {
		t.Fatalf("ran %v after deny", panel.page.sent())
	}
	// The gate read the panel's page, as Orchestrator's own reads.
	if len(panel.internal) == 0 {
		t.Fatal("the gate made no reads on the panel")
	}
}

func TestEngineRefusedCommandNeverAsks(t *testing.T) {
	panel := &panelEngineRuntime{page: &fakeRemote{refs: checkoutRefs}, refuse: "find"}
	svc, gate, token := engineService(t, panel)

	_, err := svc.ExecuteEngine(context.Background(), "s1", token, []string{"find", "role", "button", "click", "--name", "Place order"})

	if err == nil || len(gate.Pending()) != 0 || len(panel.internal) != 0 || len(panel.page.sent()) != 0 {
		t.Fatalf("err=%v pending=%d internal=%v sent=%v", err, len(gate.Pending()), panel.internal, panel.page.sent())
	}
}

func TestEngineCommandsAreRefusedInChromeMode(t *testing.T) {
	panel := &panelEngineRuntime{page: &fakeRemote{refs: checkoutRefs}}
	svc, _, token := engineService(t, panel)
	targets, err := OpenTargetStore(filepath.Join(t.TempDir(), "targets.json"))
	if err != nil {
		t.Fatal(err)
	}
	svc.UseChrome(&fakeRuntime{}, targets, nil)
	if _, _, err := svc.Execute(context.Background(), "s1", token, "target", map[string]interface{}{"target": "chrome"}); err != nil {
		t.Fatal(err)
	}

	_, err = svc.ExecuteEngine(context.Background(), "s1", token, []string{"is", "visible", "e2"})

	if apiErrorCode(err) != "BROWSER_ENGINE_CHROME_UNSUPPORTED" || len(panel.checked) != 0 {
		t.Fatalf("err=%v checked=%v", err, panel.checked)
	}
}

func TestEngineRequiresTheSessionCapability(t *testing.T) {
	panel := &panelEngineRuntime{page: &fakeRemote{refs: checkoutRefs}}
	svc, _, _ := engineService(t, panel)

	_, err := svc.ExecuteEngine(context.Background(), "s1", "wrong", []string{"is", "visible", "e2"})

	if apiErrorCode(err) != "BROWSER_CAPABILITY_INVALID" || len(panel.checked) != 0 {
		t.Fatalf("err=%v checked=%v", err, panel.checked)
	}
}
