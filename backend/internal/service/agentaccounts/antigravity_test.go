package agentaccounts

import (
	"context"
	"errors"
	"maps"
	"path/filepath"
	"slices"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
)

// fakeAgy is a provider whose CLI reads its folder from its command line,
// whose accounts have no limits and serve only its own harness, as
// Antigravity's.
type fakeAgy struct {
	*fakeClaude
	limitsRead int
	prepared   []string
}

func (*fakeAgy) Provider() domain.AgentAccountProvider {
	return domain.AgentAccountProviderAntigravity
}
func (*fakeAgy) HasLimits() bool     { return false }
func (*fakeAgy) HarnessScoped() bool { return true }
func (f *fakeAgy) Limits(context.Context, string) (domain.AgentAccountLimits, error) {
	f.limitsRead++
	return domain.AgentAccountLimits{}, ports.ErrAgentAccountNoLimits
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

// TestAntigravityAccountsSignInInTheirFolderAndHaveNoLimits pins how a
// provider without limits works: its sign-in names the account folder on the
// command line, its accounts are read for their login only, a session on one
// launches in its folder, and no session moves between them at a limit.
func TestAntigravityAccountsSignInInTheirFolderAndHaveNoLimits(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	agy := &fakeAgy{fakeClaude: &fakeClaude{signedInAs: map[string]string{"": ""}}}
	terminals := &argvTerminals{}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{agy}, root, terminals, nil)

	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderAntigravity, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(root, "antigravity", start.OperationID)
	if want := []string{"agy", "--gemini_dir=" + home}; !slices.Equal(terminals.argv, want) {
		t.Fatalf("sign-in argv = %v, want %v", terminals.argv, want)
	}
	agy.signedInAs[home] = "b@example.com"
	if status, view, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete || view == nil || !view.SignedIn {
		t.Fatalf("sign-in = %q view=%+v err=%v", status, view, err)
	}

	views, err := svc.List(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	for _, view := range views {
		if view.Limits != nil || view.LimitsErr != "" || !view.SignedIn {
			t.Fatalf("%s: signed in=%v limits=%+v err=%q, want signed in with no limits", view.Account.ID, view.SignedIn, view.Limits, view.LimitsErr)
		}
	}
	if agy.limitsRead != 0 {
		t.Fatalf("limits read %d times for a provider without limits", agy.limitsRead)
	}

	if err := svc.BindSession(ctx, "s1", domain.HarnessAgy, start.OperationID); err != nil {
		t.Fatal(err)
	}
	if env, _ := svc.SessionLaunchEnv(ctx, "s1", domain.HarnessAgy); env["GEMINI_HOME"] != home {
		t.Fatalf("session env = %v, want the account's folder", env)
	}
	if _, _, err := svc.SessionLimits(ctx, "s1", domain.HarnessAgy, true); !errors.Is(err, ports.ErrAgentAccountNoLimits) {
		t.Fatalf("session limits = %v, want ErrAgentAccountNoLimits", err)
	}
	if target, err := svc.HandoffTarget(ctx, "s1", domain.HarnessAgy, ""); err != nil || target != "" {
		t.Fatalf("handoff target = %q, %v, want none", target, err)
	}

	// The folder now holds another login: it is refused, as any account's.
	agy.signedInAs[home] = "c@example.com"
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err := svc.BindSession(ctx, "s2", domain.HarnessAgy, start.OperationID); !errors.Is(err, ports.ErrAgentAccountSignedOut) {
		t.Fatalf("bind to a folder signed in as someone else: %v", err)
	}
}

// newAgyService is an account catalog of Antigravity alone with one saved
// account, signed in as b@example.com and made the default.
func newAgyService(t *testing.T) (*Service, *memStore, *fakeAgy, string) {
	t.Helper()
	ctx := context.Background()
	root := t.TempDir()
	agy := &fakeAgy{fakeClaude: &fakeClaude{signedInAs: map[string]string{"": ""}}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{agy}, root, &argvTerminals{}, nil)
	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderAntigravity, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	agy.signedInAs[filepath.Join(root, "antigravity", start.OperationID)] = "b@example.com"
	if status, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete {
		t.Fatalf("sign-in = %q, %v", status, err)
	}
	if err := svc.SetDefault(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	return svc, store, agy, start.OperationID
}

// TestAntigravityAccountsReachOnlyAgyLaunches: with a saved Antigravity
// account as the default, another harness's session gets none of its
// environment, no binding to it, and no account folder set up for it; agy's
// own session runs in the account's folder.
func TestAntigravityAccountsReachOnlyAgyLaunches(t *testing.T) {
	ctx := context.Background()
	svc, store, agy, accountID := newAgyService(t)
	agy.prepared = nil

	for _, harness := range []domain.AgentHarness{domain.HarnessClaudeCode, ""} {
		env, err := svc.SessionLaunchEnv(ctx, "other", harness)
		if err != nil || len(env) != 0 {
			t.Fatalf("%q session env = %v, %v, want none of Antigravity's", harness, env, err)
		}
		if env, err := svc.SessionLaunchEnvWith(ctx, "other", harness, accountID); err != nil || len(env) != 0 {
			t.Fatalf("%q session env with the account = %v, %v, want none of Antigravity's", harness, env, err)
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

// TestAntigravityInAppSignInGetsTheFolder: the in-app sign-in of a new
// account runs agy with the account's folder on its command line, and is told
// the folder's own sign-in, not the computer's.
func TestAntigravityInAppSignInGetsTheFolder(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	agy := &fakeAgy{fakeClaude: &fakeClaude{signedInAs: map[string]string{"": "box@example.com"}}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{agy}, root, &argvTerminals{}, nil)
	ui := &fakeUILogin{}
	svc.SetUILogin(ui)

	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderAntigravity, LoginRequest{Method: "browser"})
	if err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(root, "antigravity", start.OperationID)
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

// TestAccountsSayWhetherTheirProviderHasLimits: the list tells the app which
// providers' accounts have limits AO reads, so it offers moving at a limit
// only for those.
func TestAccountsSayWhetherTheirProviderHasLimits(t *testing.T) {
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	agy := &fakeAgy{fakeClaude: &fakeClaude{signedInAs: map[string]string{"": ""}}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude, agy}, t.TempDir(), &argvTerminals{}, nil)
	views, err := svc.List(context.Background(), false)
	if err != nil {
		t.Fatal(err)
	}
	got := map[domain.AgentAccountProvider]bool{}
	for _, view := range views {
		got[view.Account.Provider] = view.ProviderHasLimits
	}
	want := map[domain.AgentAccountProvider]bool{domain.AgentAccountProviderClaude: true, domain.AgentAccountProviderAntigravity: false}
	if !maps.Equal(got, want) {
		t.Fatalf("provider has limits = %v, want %v", got, want)
	}
}
