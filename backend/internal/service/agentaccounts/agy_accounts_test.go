package agentaccounts

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/shellterm"
)

// fakeAgy is a provider whose CLI reads its folder from its command line and
// whose accounts serve only its own harness, as agy's. Each folder reports the
// usage in roomFor; one not in it reports its limits unreadable.
type fakeAgy struct {
	*fakeClaude
	roomFor  map[string]float64
	prepared []string
}

func (*fakeAgy) Provider() domain.AgentAccountProvider {
	return domain.AgentAccountProviderAgy
}
func (*fakeAgy) HarnessScoped() bool { return true }
func (f *fakeAgy) Limits(_ context.Context, home string) (domain.AgentAccountLimits, error) {
	used, ok := f.roomFor[home]
	if !ok {
		return domain.AgentAccountLimits{}, errors.New("agy /usage failed")
	}
	return domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{{ID: "gemini-5h", Label: "Session (5h)", UsedPercent: used, DurationMinutes: 300}}}, nil
}
func (*fakeAgy) LoginArgv(context.Context) ([]string, error) { return []string{"agy"}, nil }
func (*fakeAgy) HomeArgs(home string) []string               { return []string{"--gemini_dir=" + home} }
func (f *fakeAgy) Prepare(home string) error {
	f.prepared = append(f.prepared, home)
	return nil
}
func (*fakeAgy) LaunchEnv(home string) map[string]string {
	if home == "" {
		return nil
	}
	return map[string]string{"GEMINI_HOME": home, "AGY_CLI_FORCE_FILE_TOKEN_STORAGE": "true"}
}

// argvTerminals records the command each sign-in terminal runs.
type argvTerminals struct{ argv []string }

func (t *argvTerminals) OpenCommandTerminal(_ context.Context, in shellterm.OpenCommandTerminalInput) (shellterm.ShellTerminal, error) {
	t.argv = in.Argv
	return shellterm.ShellTerminal{HandleID: "term-1"}, nil
}
func (*argvTerminals) CloseShellTerminal(context.Context, string) error { return nil }

// TestAgyAccountsSignInInTheirFolderAndReadTheirLimits pins how a saved agy
// account works: its sign-in names the account folder on the command line, its
// limits are its folder's own, a session on one launches in its folder, and a
// usage-limited session moves to the account with verified room.
func TestAgyAccountsSignInInTheirFolderAndReadTheirLimits(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	agy := &fakeAgy{fakeClaude: &fakeClaude{signedInAs: map[string]string{"": ""}}, roomFor: map[string]float64{}}
	terminals := &argvTerminals{}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{agy}, root, terminals, nil)

	add := func(email string, used float64) string {
		t.Helper()
		start, err := svc.StartLogin(ctx, domain.AgentAccountProviderAgy, LoginRequest{})
		if err != nil {
			t.Fatal(err)
		}
		home := filepath.Join(root, "agy", start.OperationID)
		if want := []string{"agy", "--gemini_dir=" + home}; !slices.Equal(terminals.argv, want) {
			t.Fatalf("sign-in argv = %v, want %v", terminals.argv, want)
		}
		agy.signedInAs[home], agy.roomFor[home] = email, used
		if status, view, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete || view == nil || !view.SignedIn {
			t.Fatalf("sign-in = %q view=%+v err=%v", status, view, err)
		}
		return start.OperationID
	}
	busy, free := add("b@example.com", 100), add("c@example.com", 10)
	home := filepath.Join(root, "agy", busy)

	views, err := svc.List(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	for _, view := range views {
		if view.Account.Device() {
			continue
		}
		if view.Limits == nil || len(view.Limits.Windows) != 1 || view.Limits.Windows[0].UsedPercent != agy.roomFor[view.Account.Home] {
			t.Fatalf("%s: limits = %+v (%q), want its folder's own", view.Account.ID, view.Limits, view.LimitsErr)
		}
	}

	if err := svc.BindSession(ctx, "s1", domain.HarnessAgy, busy); err != nil {
		t.Fatal(err)
	}
	if env, _ := svc.SessionLaunchEnv(ctx, "s1", domain.HarnessAgy); env["GEMINI_HOME"] != home {
		t.Fatalf("session env = %v, want the account's folder", env)
	}
	if id, limits, err := svc.SessionLimits(ctx, "s1", domain.HarnessAgy, true); err != nil || id != busy || limits.Windows[0].UsedPercent != 100 {
		t.Fatalf("session limits = %q %+v, %v, want the bound account's", id, limits, err)
	}
	if target, err := svc.HandoffTarget(ctx, "s1", domain.HarnessAgy, ""); err != nil || target != free {
		t.Fatalf("handoff target = %q, %v, want %s with room", target, err, free)
	}

	// A folder whose /usage fails stays signed in, and is no handoff target:
	// it has no verified room.
	delete(agy.roomFor, filepath.Join(root, "agy", free))
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if target, err := svc.HandoffTarget(ctx, "s1", domain.HarnessAgy, ""); err != nil || target != "" {
		t.Fatalf("handoff target with unread limits = %q, %v, want none", target, err)
	}

	// The folder now holds another login: it is refused, as any account's.
	agy.signedInAs[home] = "x@example.com"
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err := svc.BindSession(ctx, "s2", domain.HarnessAgy, busy); !errors.Is(err, ports.ErrAgentAccountSignedOut) {
		t.Fatalf("bind to a folder signed in as someone else: %v", err)
	}
}

// newAgyService is an account catalog of agy alone with one saved
// account, signed in as b@example.com and made the default.
func newAgyService(t *testing.T) (*Service, *memStore, *fakeAgy, string) {
	t.Helper()
	ctx := context.Background()
	root := t.TempDir()
	agy := &fakeAgy{fakeClaude: &fakeClaude{signedInAs: map[string]string{"": ""}}, roomFor: map[string]float64{}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{agy}, root, &argvTerminals{}, nil)
	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderAgy, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	agy.signedInAs[filepath.Join(root, "agy", start.OperationID)] = "b@example.com"
	if status, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete {
		t.Fatalf("sign-in = %q, %v", status, err)
	}
	if err := svc.SetDefault(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	return svc, store, agy, start.OperationID
}

// TestAgyAccountsReachOnlyAgyLaunches: with a saved agy
// account as the default, another harness's session gets none of its
// environment, no binding to it, and no account folder set up for it; agy's
// own session runs in the account's folder.
func TestAgyAccountsReachOnlyAgyLaunches(t *testing.T) {
	ctx := context.Background()
	svc, store, agy, accountID := newAgyService(t)
	agy.prepared = nil

	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, ""} {
		env, err := svc.SessionLaunchEnv(ctx, "other", harness)
		if err != nil || len(env) != 0 {
			t.Fatalf("%q session env = %v, %v, want none of agy's", harness, env, err)
		}
		if env, err := svc.SessionLaunchEnvWith(ctx, "other", harness, accountID); err != nil || len(env) != 0 {
			t.Fatalf("%q session env with the account = %v, %v, want none of agy's", harness, env, err)
		}
	}
	if _, bound := store.bindings["other"]; bound || len(agy.prepared) != 0 {
		t.Fatalf("another harness's launch bound %q and set up %v", store.bindings["other"], agy.prepared)
	}

	env, err := svc.SessionLaunchEnv(ctx, "agy", domain.HarnessAgy)
	if err != nil || env["GEMINI_HOME"] == "" || env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"] != "true" || store.bindings["agy"] != accountID {
		t.Fatalf("agy session env = %v, %v bound to %q, want the account's folder", env, err, store.bindings["agy"])
	}
}

// TestAgyInAppSignInGetsTheFolder: the in-app sign-in of a new
// account runs agy with the account's folder on its command line, and is told
// the folder's own sign-in, not the computer's.
func TestAgyInAppSignInGetsTheFolder(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	agy := &fakeAgy{fakeClaude: &fakeClaude{signedInAs: map[string]string{"": "box@example.com"}}, roomFor: map[string]float64{}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{agy}, root, &argvTerminals{}, nil)
	ui := &fakeUILogin{}
	svc.SetUILogin(ui)

	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderAgy, LoginRequest{Method: "browser"})
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(root, "agy", start.OperationID)
	got := ui.started[0]
	if got.harness != domain.HarnessAgy || got.env["GEMINI_HOME"] != home || !slices.Equal(got.folder.Args, []string{"--gemini_dir=" + home}) {
		t.Fatalf("in-app sign-in = %+v, want agy in %s", got, home)
	}
	if got.folder.SignedIn(ctx) {
		t.Fatal("the computer's login reads as the new folder's sign-in")
	}
	agy.signedInAs[home] = "b@example.com"
	if !got.folder.SignedIn(ctx) {
		t.Fatal("the folder's own sign-in is not seen")
	}
}
