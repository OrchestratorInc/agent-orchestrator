package agentaccounts

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/shellterm"
)

type failureSink struct {
	mu     sync.Mutex
	events int
}

func (f *failureSink) Emit(context.Context, ports.TelemetryEvent) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.events++
}

func (f *failureSink) Close(context.Context) error { return nil }

func (f *failureSink) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.events
}

// memStore guards its fields with mu: listing accounts can save a color, so a
// List may write while another reads.
type memStore struct {
	onLookup func()
	mu       sync.Mutex
	accounts []domain.AgentAccount
	devices  map[string]domain.AgentAccountLabel
	defaults map[domain.AgentAccountProvider]string
	bindings map[domain.SessionID]string
	hintErr  error // fails UpdateAgentAccountKeyHint
}

func (m *memStore) RunningAgentAccounts(context.Context) (map[string]bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	running := make(map[string]bool)
	for _, id := range m.bindings {
		running[id] = true
	}
	return running, nil
}

func (m *memStore) ListAgentAccounts(context.Context) ([]domain.AgentAccount, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]domain.AgentAccount(nil), m.accounts...), nil
}
func (m *memStore) CreateAgentAccount(_ context.Context, a domain.AgentAccount) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.accounts = append(m.accounts, a)
	return nil
}
func (m *memStore) ListDeviceAgentAccountIdentities(context.Context) (map[string]domain.AgentAccountLabel, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make(map[string]domain.AgentAccountLabel, len(m.devices))
	for id, label := range m.devices {
		out[id] = label
	}
	return out, nil
}
func (m *memStore) SetDeviceAgentAccountIdentity(_ context.Context, id, name, color string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.devices == nil {
		m.devices = map[string]domain.AgentAccountLabel{}
	}
	m.devices[id] = domain.AgentAccountLabel{Name: name, Color: color}
	return nil
}
func (m *memStore) UpdateAgentAccountKeyHint(_ context.Context, id, hint string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.hintErr != nil {
		return m.hintErr
	}
	for i := range m.accounts {
		if m.accounts[i].ID == id && (m.accounts[i].APIKey() || m.accounts[i].SetupToken()) {
			m.accounts[i].KeyHint = hint
			return nil
		}
	}
	return ports.ErrAgentAccountUnknown
}
func (m *memStore) UpdateAgentAccountIdentity(_ context.Context, id, name, color string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.accounts {
		if m.accounts[i].ID == id {
			m.accounts[i].Name, m.accounts[i].Color = name, color
			return nil
		}
	}
	return ports.ErrAgentAccountUnknown
}
func (m *memStore) DeleteAgentAccount(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.accounts = slices.DeleteFunc(m.accounts, func(account domain.AgentAccount) bool { return account.ID == id })
	return nil
}
func (m *memStore) GetAgentAccountDefault(_ context.Context, p domain.AgentAccountProvider) (string, bool, error) {
	id, ok := m.defaults[p]
	return id, ok, nil
}
func (m *memStore) SetAgentAccountDefault(_ context.Context, p domain.AgentAccountProvider, id string) error {
	m.defaults[p] = id
	return nil
}
func (m *memStore) BindSessionAgentAccount(_ context.Context, id domain.SessionID, _ domain.AgentAccountProvider, accountID string, _ time.Time) error {
	m.bindings[id] = accountID
	return nil
}
func (m *memStore) GetSessionAgentAccount(_ context.Context, id domain.SessionID, _ domain.AgentAccountProvider) (string, bool, error) {
	if m.onLookup != nil {
		m.onLookup()
	}
	accountID, ok := m.bindings[id]
	return accountID, ok, nil
}
func (m *memStore) AgentAccountUsageSince(context.Context, time.Time) ([]domain.AgentAccountUsage, error) {
	return nil, nil
}

// fakeClaude reports who each folder is signed in as; "" is the device.
// unshared makes every account folder fail to link.
type fakeClaude struct {
	signedInAs map[string]string
	unshared   bool
	onIdentity func(home string) // runs as a folder's identity is read
	onLimits   func()
	apiKey     map[string]bool // folders logged in with an API key
	failing    map[string]bool // folders whose check fails (a timeout)
	pending    map[string]bool // folders whose login waits on its token's renewal
	windows    []domain.AgentAccountLimitWindow
	limitsErr  error
	orgOf      map[string]string
	orgNameOf  map[string]string
	// mu guards approved and checked, which concurrent reads of List touch.
	mu         sync.Mutex
	approved   map[string]string // the key each folder was told to accept
	approveErr error             // fails ApproveAPIKey
	checked    []string          // every folder whose identity was read
	tokens     map[string]string // each folder's saved setup token
}

func (*fakeClaude) Provider() domain.AgentAccountProvider { return domain.AgentAccountProviderClaude }
func (f *fakeClaude) ApproveAPIKey(home, key string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.approveErr != nil {
		return f.approveErr
	}
	if f.approved == nil {
		f.approved = map[string]string{}
	}
	f.approved[home] = key
	return nil
}
func (f *fakeClaude) SaveSetupToken(home, token string) error {
	if !strings.HasPrefix(token, "sk-ant-oat") {
		return ports.ErrAgentAccountKeyRejected
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.tokens == nil {
		f.tokens = map[string]string{}
	}
	f.tokens[home] = token
	return nil
}
func (f *fakeClaude) SetupTokenOf(home string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if token, ok := f.tokens[home]; ok {
		return token, nil
	}
	return "", os.ErrNotExist
}
func (f *fakeClaude) wasChecked(home string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Contains(f.checked, home)
}
func (f *fakeClaude) Identity(_ context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	f.mu.Lock()
	f.checked = append(f.checked, home)
	f.mu.Unlock()
	if hook := f.onIdentity; hook != nil {
		f.onIdentity = nil
		hook(home)
	}
	if f.failing[home] {
		return domain.AgentAccountIdentityCheck{}, errors.New("account/read: context deadline exceeded")
	}
	if f.pending[home] {
		return domain.AgentAccountIdentityCheck{}, fmt.Errorf("%w; Claude Code renews it the next time it runs", ports.ErrAgentAccountRenewalPending)
	}
	f.mu.Lock()
	token := f.tokens[home]
	f.mu.Unlock()
	if strings.HasPrefix(token, "sk-ant-oat01-good") {
		return domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true}, nil
	}
	email, ok := f.signedInAs[home]
	if f.apiKey[home] {
		return domain.AgentAccountIdentityCheck{LoggedIn: true, Email: email, OrgID: f.orgOf[home]}, nil
	}
	return domain.AgentAccountIdentityCheck{SignedIn: ok, LoggedIn: ok, Email: email, OrgID: f.orgOf[home], OrgName: f.orgNameOf[home]}, nil
}
func (f *fakeClaude) Limits(context.Context, string) (domain.AgentAccountLimits, error) {
	if hook := f.onLimits; hook != nil {
		f.onLimits = nil
		hook()
	}
	if f.limitsErr != nil {
		return domain.AgentAccountLimits{}, f.limitsErr
	}
	return domain.AgentAccountLimits{Windows: f.windows}, nil
}
func (*fakeClaude) LoginArgv(context.Context) ([]string, error) {
	return []string{"claude", "auth", "login"}, nil
}
func (f *fakeClaude) Logout(_ context.Context, home string) error {
	delete(f.signedInAs, home)
	return nil
}
func (f *fakeClaude) Prepare(string) error {
	if f.unshared {
		return fmt.Errorf("%w: link projects: permission denied", ports.ErrAgentAccountUnshared)
	}
	return nil
}
func (*fakeClaude) LaunchEnv(home string) map[string]string {
	if home == "" {
		return nil
	}
	return map[string]string{"CLAUDE_CONFIG_DIR": home}
}

type fakeTerminals struct{}

func (fakeTerminals) OpenCommandTerminal(context.Context, shellterm.OpenCommandTerminalInput) (shellterm.ShellTerminal, error) {
	return shellterm.ShellTerminal{HandleID: "term-1"}, nil
}
func (fakeTerminals) CloseShellTerminal(context.Context, string) error { return nil }

func TestAccountsRefuseTheWrongLogin(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)

	// Signing in to the device's own login again is refused, not saved twice.
	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	pending := filepath.Join(root, "claude", start.OperationID)
	if status, _, _ := svc.VerifyLogin(ctx, start.OperationID); status != LoginWaiting {
		t.Fatalf("status before sign-in = %q", status)
	}
	claude.signedInAs[pending] = "A@example.com"
	if status, view, _ := svc.VerifyLogin(ctx, start.OperationID); status != LoginDuplicate || view == nil || !view.Account.Device() {
		t.Fatalf("duplicate status = %q view=%+v", status, view)
	}
	if len(store.accounts) != 0 {
		t.Fatalf("duplicate saved: %+v", store.accounts)
	}

	// A new login is saved, and new sessions use the default until one is picked.
	start, _ = svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if status, view, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete || view == nil || view.Account.Email != "b@example.com" {
		t.Fatalf("complete status = %q view=%+v err=%v", status, view, err)
	}
	if err := svc.BindSession(ctx, "s1", domain.HarnessClaudeCode, ""); err != nil || store.bindings["s1"] != "device-claude" {
		t.Fatalf("default binding = %q err=%v", store.bindings["s1"], err)
	}
	env, _ := svc.SessionLaunchEnv(ctx, "s2", domain.HarnessClaudeCode)
	if len(env) != 0 || store.bindings["s2"] != "device-claude" {
		t.Fatalf("unbound session env = %v binding=%q", env, store.bindings["s2"])
	}
	if err := svc.BindSession(ctx, "s2", domain.HarnessClaudeCode, start.OperationID); err != nil {
		t.Fatal(err)
	}
	if env, _ := svc.SessionLaunchEnv(ctx, "s2", domain.HarnessClaudeCode); env["CLAUDE_CONFIG_DIR"] != b {
		t.Fatalf("moved session env = %v", env)
	}

	// The folder now holds someone else's login: picking it is refused.
	claude.signedInAs[b] = "c@example.com"
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err := svc.BindSession(ctx, "s3", domain.HarnessClaudeCode, start.OperationID); !errors.Is(err, ports.ErrAgentAccountSignedOut) {
		t.Fatalf("bind to a folder signed in as someone else: %v", err)
	}
	if err := svc.BindSession(ctx, "s3", domain.HarnessCodex, start.OperationID); !errors.Is(err, ports.ErrAgentAccountProviderMismatch) {
		t.Fatalf("bind a Codex session to a Claude account: %v", err)
	}
}

// TestAccountsRefuseAFolderThatCannotLink pins that an account whose folder
// cannot link to the computer's history is never signed in, bound or moved to:
// a session there would keep history of its own, and moves could not resume it.
func TestAccountsRefuseAFolderThatCannotLink(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)

	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if status, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete {
		t.Fatalf("sign-in = %q, %v", status, err)
	}
	if err := svc.SetDefault(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}

	claude.unshared = true
	if _, err := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{}); !errors.Is(err, ports.ErrAgentAccountUnshared) {
		t.Fatalf("sign-in into a folder that cannot link: %v", err)
	}
	if entries, _ := os.ReadDir(filepath.Join(root, "claude")); len(entries) != 1 {
		t.Fatalf("refused sign-in left its folder: %v", entries)
	}
	if err := svc.BindSession(ctx, "s1", domain.HarnessClaudeCode, ""); !errors.Is(err, ports.ErrAgentAccountUnshared) {
		t.Fatalf("bind to the default account: %v", err)
	}
	if err := svc.ValidateAccount(ctx, domain.HarnessClaudeCode, start.OperationID); !errors.Is(err, ports.ErrAgentAccountUnshared) {
		t.Fatalf("move to the account: %v", err)
	}
	// This computer's own login has no folder to link.
	if err := svc.BindSession(ctx, "s2", domain.HarnessClaudeCode, "device-claude"); err != nil {
		t.Fatalf("bind to this computer: %v", err)
	}
}

// A signed-out account signs in again in its own folder, so its sessions keep
// it; only the login it was saved with is kept there.
func TestSignInAgainKeepsTheAccountAndItsLogin(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if status, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete {
		t.Fatalf("sign-in = %q, %v", status, err)
	}
	accountID := start.OperationID
	delete(claude.signedInAs, b)
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}

	if _, err := svc.StartSignInAgain(ctx, "device-claude", LoginRequest{}); !errors.Is(err, ports.ErrAgentAccountDeviceFixed) {
		t.Fatalf("sign in again to this computer: %v", err)
	}
	// Cancelled: the saved folder stays.
	again, err := svc.StartSignInAgain(ctx, accountID, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.CancelLogin(ctx, again.OperationID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(b); err != nil {
		t.Fatalf("cancel removed the saved folder: %v", err)
	}
	// Another login in the folder is refused and signed out again.
	again, _ = svc.StartSignInAgain(ctx, accountID, LoginRequest{})
	claude.signedInAs[b] = "c@example.com"
	if status, _, err := svc.VerifyLogin(ctx, again.OperationID); err != nil || status != LoginMismatch {
		t.Fatalf("other login = %q, %v", status, err)
	}
	if _, signedIn := claude.signedInAs[b]; signedIn {
		t.Fatal("the other login stayed in the account's folder")
	}
	// The same login comes back on the same account.
	again, _ = svc.StartSignInAgain(ctx, accountID, LoginRequest{})
	claude.signedInAs[b] = "B@example.com"
	status, view, err := svc.VerifyLogin(ctx, again.OperationID)
	if err != nil || status != LoginComplete || view == nil || view.Account.ID != accountID || !view.SignedIn {
		t.Fatalf("same login = %q view=%+v err=%v", status, view, err)
	}
	if len(store.accounts) != 1 {
		t.Fatalf("accounts = %+v, want the one saved account", store.accounts)
	}
	if _, err := os.Stat(b); err != nil {
		t.Fatalf("the saved folder is gone: %v", err)
	}
}

// Removing an account stops its agents first; one that cannot be stopped keeps
// the account, signed in.
func TestRemoveStopsTheAccountsAgentsFirst(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if status, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete {
		t.Fatalf("sign-in = %q, %v", status, err)
	}
	var stopped []string
	stopErr := errors.New("exit agent s1: switch in progress")
	svc.SetAgentStopper(func(_ context.Context, accountID string) error {
		stopped = append(stopped, accountID)
		return stopErr
	})

	if err := svc.Remove(ctx, "device-claude"); !errors.Is(err, ports.ErrAgentAccountDeviceFixed) || len(stopped) != 0 {
		t.Fatalf("remove this computer: %v, stopped %v", err, stopped)
	}
	if err := svc.Remove(ctx, start.OperationID); !errors.Is(err, ports.ErrAgentAccountInUse) {
		t.Fatalf("remove with an agent that cannot stop: %v", err)
	}
	if _, signedIn := claude.signedInAs[b]; !signedIn {
		t.Fatal("a refused removal signed the account out")
	}
	stopErr = nil
	if err := svc.Remove(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(stopped) != fmt.Sprintf("[%s %s]", start.OperationID, start.OperationID) {
		t.Fatalf("stopped = %v", stopped)
	}
	if _, signedIn := claude.signedInAs[b]; signedIn {
		t.Fatal("the removed account stayed signed in")
	}
}

// A sign-in cancelled while it is being checked is not saved: the cancel has
// already signed the folder out and removed it.
func TestCancelDuringVerifyDoesNotSaveTheAccount(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, err := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	claude.onIdentity = func(string) {
		if err := svc.CancelLogin(ctx, start.OperationID); err != nil {
			t.Errorf("cancel: %v", err)
		}
		claude.signedInAs[b] = "b@example.com" // the CLI's answer was already on its way
	}

	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); !errors.Is(err, ports.ErrAgentAccountLoginUnknown) {
		t.Fatalf("verify of a cancelled sign-in: %v, want ErrAgentAccountLoginUnknown", err)
	}
	if len(store.accounts) != 0 {
		t.Fatalf("cancelled sign-in saved: %+v", store.accounts)
	}
}

// While an account is being removed no launch resolves to it: a session that
// starts in that window runs on the default, and a pick is refused. The
// sessions still on it stay visible, so its agents can be found and stopped.
func TestRemovingAnAccountKeepsNewLaunchesOffIt(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if status, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete {
		t.Fatalf("sign-in = %q, %v", status, err)
	}
	accountID := start.OperationID
	store.bindings["running"] = accountID
	store.bindings["launching"] = accountID
	if err := svc.SetDefault(ctx, accountID); err != nil {
		t.Fatal(err)
	}

	refuse := errors.New("an agent would not stop")
	svc.SetAgentStopper(func(ctx context.Context, id string) error {
		if got, _ := svc.SessionAccountID(ctx, "running", domain.HarnessClaudeCode); got != accountID {
			t.Errorf("session on the account reads as %q while it is removed", got)
		}
		env, _ := svc.SessionLaunchEnv(ctx, "launching", domain.HarnessClaudeCode)
		if env["CLAUDE_CONFIG_DIR"] != "" || store.bindings["launching"] != "device-claude" {
			t.Errorf("a launch during removal got %v bound to %q, want this computer", env, store.bindings["launching"])
		}
		if err := svc.BindSession(ctx, "new", domain.HarnessClaudeCode, ""); err != nil || store.bindings["new"] != "device-claude" {
			t.Errorf("a new session during removal bound to %q (%v), want this computer", store.bindings["new"], err)
		}
		if err := svc.ValidateAccount(ctx, domain.HarnessClaudeCode, accountID); !errors.Is(err, ports.ErrAgentAccountUnknown) {
			t.Errorf("picking the account during removal: %v", err)
		}
		return refuse
	})
	if err := svc.Remove(ctx, accountID); !errors.Is(err, ports.ErrAgentAccountInUse) {
		t.Fatalf("remove: %v", err)
	}
	// The refused removal leaves the account usable.
	if err := svc.ValidateAccount(ctx, domain.HarnessClaudeCode, accountID); err != nil {
		t.Fatalf("account after a refused removal: %v", err)
	}
}

// A new task on a default account that is known to be signed out, or now holds
// another login, is refused rather than started there or quietly elsewhere.
// Not knowing (no reading yet) is not a reason to refuse.
// A new task on a default that is known to be signed out, or to hold another
// login, starts on another account that is signed in, and is refused only when
// there is none.
func TestNewTaskOnAKnownBadDefaultStartsOnAnotherAccount(t *testing.T) {
	ctx := context.Background()
	failures := &failureSink{}
	t.Cleanup(failuretelemetry.Install(failures, nil))
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if status, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil || status != LoginComplete {
		t.Fatalf("sign-in = %q, %v", status, err)
	}
	if err := svc.SetDefault(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	if err := svc.BindSession(ctx, "ok", domain.HarnessClaudeCode, ""); err != nil || store.bindings["ok"] != start.OperationID {
		t.Fatalf("bind on a good default: %q %v", store.bindings["ok"], err)
	}

	for _, tc := range []struct {
		name  string
		login string // "" signs the folder out
	}{{"signed out", ""}, {"another login", "c@example.com"}} {
		t.Run(tc.name, func(t *testing.T) {
			delete(claude.signedInAs, b)
			if tc.login != "" {
				claude.signedInAs[b] = tc.login
			}
			if _, err := svc.List(ctx, true); err != nil {
				t.Fatal(err)
			}
			before := failures.count()
			if !svc.RunsOnComputerLogin(ctx, domain.HarnessClaudeCode, "") {
				t.Fatal("a new task on a bad default does not run on the computer's login it starts on")
			}
			if _, err := svc.DefaultLaunchEnv(ctx, domain.HarnessClaudeCode); err != nil {
				t.Fatal(err)
			}
			if failures.count() != before {
				t.Fatal("a lookup that starts no session reported the unusable default")
			}
			id := domain.SessionID("bad-" + tc.name)
			if err := svc.BindSession(ctx, id, domain.HarnessClaudeCode, ""); err != nil || store.bindings[id] != "device-claude" {
				t.Fatalf("bind on a bad default: %q %v", store.bindings[id], err)
			}
			if failures.count() != before+1 {
				t.Fatal("a session start on an unusable default was not reported")
			}
		})
	}
	// The computer's own login as the default follows the same rule.
	if err := svc.SetDefault(ctx, "device-claude"); err != nil {
		t.Fatal(err)
	}
	delete(claude.signedInAs, "")
	claude.signedInAs[b] = "b@example.com"
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err := svc.BindSession(ctx, "device-out", domain.HarnessClaudeCode, ""); err != nil || store.bindings["device-out"] != start.OperationID {
		t.Fatalf("bind on a signed-out CLI login default: %q %v", store.bindings["device-out"], err)
	}
	// With no account signed in, the task is refused rather than started signed out.
	delete(claude.signedInAs, b)
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err := svc.BindSession(ctx, "none", domain.HarnessClaudeCode, ""); !errors.Is(err, ports.ErrAgentAccountDefaultUnusable) {
		t.Fatalf("bind with every account signed out: %v", err)
	}
	// A custom endpoint sends its own key, not an account's sign-in, so the
	// same cached signed-out default with no fallback still starts the task.
	svc.SetCustomEndpoint(func(p domain.AgentAccountProvider) bool { return p == domain.AgentAccountProviderClaude })
	if err := svc.BindSession(ctx, "endpoint", domain.HarnessClaudeCode, ""); err != nil || store.bindings["endpoint"] != "device-claude" {
		t.Fatalf("bind on a custom endpoint with every account signed out: %q %v", store.bindings["endpoint"], err)
	}
}

// A signed-out reading of the default that is older than the cache window is
// read again first: the user may have signed it in outside AO since.
func TestAnOldSignedOutDefaultIsReadAgainBeforeMovingOn(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	now := time.Now()
	svc.now = func() time.Time { return now }
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	if err := svc.SetDefault(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	delete(claude.signedInAs, b)
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	claude.signedInAs[b] = "b@example.com"
	now = now.Add(freshFor + time.Minute)
	if err := svc.BindSession(ctx, "s1", domain.HarnessClaudeCode, ""); err != nil || store.bindings["s1"] != start.OperationID {
		t.Fatalf("bind after the default was signed in again: %q %v", store.bindings["s1"], err)
	}
}

// When a session's agent is refused for its credentials, its account is read
// again at once: it shows as signed out, and new tasks stop starting on it.
func TestRecheckSessionAccountSeesALoginThatDied(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	if err := svc.SetDefault(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	if err := svc.BindSession(ctx, "s1", domain.HarnessClaudeCode, ""); err != nil {
		t.Fatal(err)
	}
	// Claude clears a folder's login when its refresh token is refused.
	delete(claude.signedInAs, b)
	svc.RecheckSessionAccount(ctx, "s1", domain.HarnessClaudeCode)
	views, err := svc.List(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, view := range views {
		if view.Account.ID == start.OperationID && view.SignedIn {
			t.Fatal("the account still reads as signed in after its session was refused")
		}
	}
	if err := svc.BindSession(ctx, "s2", domain.HarnessClaudeCode, ""); err != nil || store.bindings["s2"] != "device-claude" {
		t.Fatalf("new task after the default's login died: %q %v", store.bindings["s2"], err)
	}
	// A harness without accounts has nothing to read.
	svc.RecheckSessionAccount(ctx, "s1", domain.HarnessGemini)
}

func TestRunsOnComputerLoginFollowsTheDefaultAndThePick(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	claude.signedInAs[filepath.Join(root, "claude", start.OperationID)] = "b@example.com"
	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	b := start.OperationID
	check := func(accountID string, want bool) {
		t.Helper()
		if got := svc.RunsOnComputerLogin(ctx, domain.HarnessClaudeCode, accountID); got != want {
			t.Fatalf("RunsOnComputerLogin(%q) = %v, want %v", accountID, got, want)
		}
	}
	check("", true)
	check(b, false)
	if err := svc.SetDefault(ctx, b); err != nil {
		t.Fatal(err)
	}
	check("", false)
	check("device-claude", true)
	if !svc.RunsOnComputerLogin(ctx, domain.HarnessGemini, "") {
		t.Fatal("a harness without accounts runs on the computer's login")
	}
}

// A CLI login that uses an API key is not a subscription, so it cannot be an
// account to switch to, but the CLI launches with it: as the default it must
// not refuse new tasks.
func TestAnAPIKeyCLILoginStillLaunchesAsTheDefault(t *testing.T) {
	ctx := context.Background()
	claude := &fakeClaude{signedInAs: map[string]string{}, apiKey: map[string]bool{"": true}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, t.TempDir(), fakeTerminals{}, nil)
	views, err := svc.List(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	// The app shows it as a login, not as signed out.
	if len(views) != 1 || views[0].SignedIn || !views[0].LoggedIn {
		t.Fatalf("API-key CLI login view = %+v, want logged in without a subscription", views)
	}
	if err := svc.BindSession(ctx, "s1", domain.HarnessClaudeCode, ""); err != nil || store.bindings["s1"] != "device-claude" {
		t.Fatalf("new task on an API-key CLI login: %q %v", store.bindings["s1"], err)
	}
}

// Agent readiness asks whether the saved account new sessions start on is
// signed in. It has no say while they start on the computer's own login, and
// the default changing tells readiness to look again.
func TestDefaultSignInAnswersOnlyForASavedDefault(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	var changed []domain.AgentAccountProvider
	svc.SetDefaultChanged(func(p domain.AgentAccountProvider) { changed = append(changed, p) })
	if _, handled := svc.DefaultSignIn(ctx, domain.HarnessClaudeCode); handled {
		t.Fatal("answered for the computer's own login")
	}
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	if err := svc.SetDefault(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	if identity, handled := svc.DefaultSignIn(ctx, domain.HarnessClaudeCode); !handled || !identity.SignedIn || identity.Email != "b@example.com" {
		t.Fatalf("saved default = %+v handled %v, want b@example.com signed in", identity, handled)
	}
	// A signed-out default sends new sessions to the computer's own login, whose
	// readiness the CLI reports itself.
	delete(claude.signedInAs, b)
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if _, handled := svc.DefaultSignIn(ctx, domain.HarnessClaudeCode); handled {
		t.Fatal("answered for a signed-out default whose sessions start on the computer's login")
	}
	delete(claude.signedInAs, "")
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if identity, handled := svc.DefaultSignIn(ctx, domain.HarnessClaudeCode); !handled || identity.SignedIn || identity.Email != "b@example.com" {
		t.Fatalf("every account signed out = %+v handled %v", identity, handled)
	}
	if len(changed) < 2 {
		t.Fatalf("readiness was told %v, want at least the sign-in and the new default", changed)
	}
}

// With the default signed out and another saved account signed in, readiness
// describes that account, which new sessions start on.
func TestDefaultSignInFollowsTheAccountNewSessionsStartOn(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	add := func(email string) string {
		t.Helper()
		start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
		claude.signedInAs[filepath.Join(root, "claude", start.OperationID)] = email
		if _, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil {
			t.Fatal(err)
		}
		return start.OperationID
	}
	b, c := add("b@example.com"), add("c@example.com")
	revBeforeDefault := svc.DefaultAccountRevision(domain.HarnessClaudeCode)
	if err := svc.SetDefault(ctx, b); err != nil {
		t.Fatal(err)
	}
	revAfterDefault := svc.DefaultAccountRevision(domain.HarnessClaudeCode)
	if revAfterDefault <= revBeforeDefault {
		t.Fatalf("DefaultAccountRevision after SetDefault = %d, want > %d", revAfterDefault, revBeforeDefault)
	}
	delete(claude.signedInAs, filepath.Join(root, "claude", b))
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	if revAfterProbe := svc.DefaultAccountRevision(domain.HarnessClaudeCode); revAfterProbe <= revAfterDefault {
		t.Fatalf("DefaultAccountRevision after sign-out probe = %d, want > %d", revAfterProbe, revAfterDefault)
	}
	if identity, handled := svc.DefaultSignIn(ctx, domain.HarnessClaudeCode); !handled || !identity.SignedIn || identity.Email != "c@example.com" {
		t.Fatalf("readiness on a signed-out default = %+v handled %v, want c@example.com signed in", identity, handled)
	}
	if err := svc.BindSession(ctx, "s1", domain.HarnessClaudeCode, ""); err != nil || store.bindings["s1"] != c {
		t.Fatalf("new task = %q %v, want %q", store.bindings["s1"], err, c)
	}
	now := time.Now()
	svc.now = func() time.Time { return now }
	if rev := svc.DefaultAccountRevision(domain.HarnessClaudeCode); rev == 0 {
		t.Fatal("DefaultAccountRevision = 0 while unusable default reading is still fresh")
	}
	now = now.Add(freshFor + time.Second)
	if rev := svc.DefaultAccountRevision(domain.HarnessClaudeCode); rev != 0 {
		t.Fatalf("DefaultAccountRevision = %d after unusable default reading expired, want 0", rev)
	}
	claude.signedInAs[filepath.Join(root, "claude", b)] = "b@example.com"
	if err := svc.BindSession(ctx, "s2", domain.HarnessClaudeCode, ""); err != nil || store.bindings["s2"] != b {
		t.Fatalf("new task after default re-sign-in = %q %v, want %q", store.bindings["s2"], err, b)
	}
	if rev := svc.DefaultAccountRevision(domain.HarnessClaudeCode); rev == 0 {
		t.Fatal("DefaultAccountRevision = 0 after expired default re-signed in")
	}
}

func TestDefaultAccountRevisionTracksEndpointPolicyChanges(t *testing.T) {
	svc := New(&memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}, nil, t.TempDir(), fakeTerminals{}, nil)
	var customEnabled atomic.Bool
	svc.SetCustomEndpoint(func(p domain.AgentAccountProvider) bool {
		return p == domain.AgentAccountProviderClaude && customEnabled.Load()
	})

	rev0 := svc.DefaultAccountRevision(domain.HarnessClaudeCode)
	if revAgain := svc.DefaultAccountRevision(domain.HarnessClaudeCode); revAgain != rev0 {
		t.Fatalf("unchanged revision = %d, want %d", revAgain, rev0)
	}

	customEnabled.Store(true)
	revEnabled := svc.DefaultAccountRevision(domain.HarnessClaudeCode)
	if revEnabled <= rev0 {
		t.Fatalf("revision after enabling custom endpoint = %d, want > %d", revEnabled, rev0)
	}

	svc.NotifyCustomEndpointChanged()
	revEdited := svc.DefaultAccountRevision(domain.HarnessClaudeCode)
	if revEdited <= revEnabled {
		t.Fatalf("revision after NotifyCustomEndpointChanged = %d, want > %d", revEdited, revEnabled)
	}

	customEnabled.Store(false)
	revDisabled := svc.DefaultAccountRevision(domain.HarnessClaudeCode)
	if revDisabled <= revEdited {
		t.Fatalf("revision after disabling custom endpoint = %d, want > %d", revDisabled, revEdited)
	}

	codexHome := t.TempDir()
	t.Setenv("CODEX_HOME", codexHome)
	revCodex0 := svc.DefaultAccountRevision(domain.HarnessCodex)
	cfg := "model_provider = \"proxy\"\n[model_providers.proxy]\nenv_key = \"PROXY_KEY\"\nrequires_openai_auth = false\n"
	if err := os.WriteFile(filepath.Join(codexHome, "config.toml"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	if revCodex1 := svc.DefaultAccountRevision(domain.HarnessCodex); revCodex1 <= revCodex0 {
		t.Fatalf("codex revision after custom model_provider = %d, want > %d", revCodex1, revCodex0)
	}
}

// The data directory may be reached through a symlink now, though the account
// was made under its real path. Removal still deletes the folder, and still
// refuses anything outside the account root.
func TestRemoveDeletesTheFolderThroughASymlinkedRoot(t *testing.T) {
	physical := t.TempDir()
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(physical, alias); err != nil {
		t.Skip("no symlinks here")
	}
	folder := filepath.Join(physical, "claude", "acct-b")
	if err := os.MkdirAll(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	svc := New(&memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}, nil, alias, fakeTerminals{}, nil)
	svc.removeFolder(outside)
	if _, err := os.Stat(outside); err != nil {
		t.Fatalf("removed a folder outside the root: %v", err)
	}
	svc.removeFolder(folder)
	if _, err := os.Stat(folder); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("account folder kept after removal through the alias: %v", err)
	}
}

func TestRemoveDeletesIsolatedClaudeFolderAndIsolatedDeviceReturnsSavedRequired(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	historyRoot := filepath.Join(t.TempDir(), "claude-history")
	sharedProjects := filepath.Join(historyRoot, "projects")
	sharedFile := filepath.Join(sharedProjects, "keep.jsonl")
	if err := os.MkdirAll(sharedProjects, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedFile, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	codex := &fakeCodex{fakeClaude: fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude, codex}, root, fakeTerminals{}, nil)
	svc.SetClaudeHistoryRoot(historyRoot)

	if _, err := svc.SessionLaunchEnvForHistory(ctx, "s-device", domain.HarnessClaudeCode, historyRoot); !errors.Is(err, ports.ErrAgentAccountSavedRequired) || !errors.Is(err, ports.ErrAgentAccountUnshared) {
		t.Fatalf("SessionLaunchEnvForHistory(device) err = %v, want ErrAgentAccountSavedRequired and ErrAgentAccountUnshared", err)
	}
	if _, err := svc.ReviewerLaunchEnvForHistory(ctx, "s-device", domain.HarnessClaudeCode, historyRoot); !errors.Is(err, ports.ErrAgentAccountSavedRequired) || !errors.Is(err, ports.ErrAgentAccountUnshared) {
		t.Fatalf("ReviewerLaunchEnvForHistory(device) err = %v, want ErrAgentAccountSavedRequired and ErrAgentAccountUnshared", err)
	}

	startClaude, err := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	claudeHome := filepath.Join(root, "claude", startClaude.OperationID)
	claude.signedInAs[claudeHome] = "b@example.com"
	if status, _, err := svc.VerifyLogin(ctx, startClaude.OperationID); err != nil || status != LoginComplete {
		t.Fatalf("claude sign-in = %q, %v", status, err)
	}
	claudeIso := filepath.Join(historyRoot, "accounts", startClaude.OperationID)
	if err := os.MkdirAll(claudeIso, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeIso, ".claude.json"), []byte(`{"oauthAccount":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(sharedProjects, filepath.Join(claudeIso, "projects")); err != nil {
		t.Skip("no symlinks here")
	}

	startCodex, err := svc.StartLogin(ctx, domain.AgentAccountProviderCodex, LoginRequest{})
	if err != nil {
		t.Fatal(err)
	}
	codexHome := filepath.Join(root, "codex", startCodex.OperationID)
	codex.signedInAs[codexHome] = "c@example.com"
	if status, _, err := svc.VerifyLogin(ctx, startCodex.OperationID); err != nil || status != LoginComplete {
		t.Fatalf("codex sign-in = %q, %v", status, err)
	}
	codexMatchingIso := filepath.Join(historyRoot, "accounts", startCodex.OperationID)
	if err := os.MkdirAll(codexMatchingIso, 0o700); err != nil {
		t.Fatal(err)
	}

	if err := svc.Remove(ctx, startCodex.OperationID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(codexMatchingIso); err != nil {
		t.Fatalf("removing codex account deleted claude-history/accounts entry: %v", err)
	}
	if err := svc.Remove(ctx, startClaude.OperationID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(claudeIso); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("isolated Claude account folder kept after removal: %v", err)
	}
	if data, err := os.ReadFile(sharedFile); err != nil || string(data) != "keep" {
		t.Fatalf("shared history target modified by account removal: data=%q err=%v", data, err)
	}
}

// A check that fails (a timeout under load) says nothing about the login: the
// account keeps reading as signed in, with the failure shown as its problem.
func TestAFailedCheckDoesNotReadAsSignedOut(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}, failing: map[string]bool{}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	claude.failing[b] = true
	views, err := svc.List(ctx, true)
	if err != nil {
		t.Fatal(err)
	}
	for _, view := range views {
		if view.Account.ID == start.OperationID && (!view.SignedIn || view.IdentityErr == "") {
			t.Fatalf("after a failed check: signed in %v, problem %q", view.SignedIn, view.IdentityErr)
		}
	}
}

// A login waiting on its token's renewal is not checked, since the CLI would
// try the renewal and a refused one wipes the login (#8724). It still reads as
// signed in: with no earlier reading, and across several skipped checks, which
// keep the last reading's limits.
func TestALoginAwaitingRenewalStaysSignedIn(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{
		signedInAs: map[string]string{"": "a@example.com"},
		pending:    map[string]bool{"": true},
		windows:    []domain.AgentAccountLimitWindow{{ID: "5h", Label: "5h", UsedPercent: 12}},
	}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	claude.pending[b] = true
	for round := 1; round <= 2; round++ {
		views, err := svc.List(ctx, true)
		if err != nil {
			t.Fatal(err)
		}
		for _, view := range views {
			if !view.SignedIn || !view.LoggedIn || !strings.Contains(view.IdentityErr, "token expired") {
				t.Fatalf("round %d, %s: signed in %v, logged in %v, note %q; want signed in, waiting on renewal",
					round, view.Account.ID, view.SignedIn, view.LoggedIn, view.IdentityErr)
			}
			if view.Account.ID == start.OperationID && view.Limits == nil {
				t.Fatalf("round %d: the account's last limits were dropped", round)
			}
		}
	}
}

func TestLimitsWithNoWindowsAreReadAgainSoon(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	now := time.Now()
	svc.now = func() time.Time { return now }
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	claude.signedInAs[filepath.Join(root, "claude", start.OperationID)] = "b@example.com"
	// The read right after sign-in answers before the limits are known.
	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	claude.windows = []domain.AgentAccountLimitWindow{{ID: "five_hour", UsedPercent: 1}}
	now = now.Add(time.Minute) // the next poll, well inside the cache window
	views, err := svc.List(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	for _, view := range views {
		if view.Account.ID == start.OperationID && (view.Limits == nil || len(view.Limits.Windows) != 1) {
			t.Fatalf("limits a minute after an empty answer: %+v", view.Limits)
		}
	}
	// An answer with windows is kept for the whole cache window.
	claude.windows = nil
	now = now.Add(time.Minute)
	views, _ = svc.List(ctx, false)
	for _, view := range views {
		if view.Account.ID == start.OperationID && (view.Limits == nil || len(view.Limits.Windows) != 1) {
			t.Fatalf("limits with windows were not kept: %+v", view.Limits)
		}
	}
}

func TestAReadingThatReachesTheProviderConfirmsTheLogin(t *testing.T) {
	ctx := context.Background()
	claude := &fakeClaude{signedInAs: map[string]string{}, failing: map[string]bool{}}
	svc := New(&memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}},
		[]ports.AgentAccountProviderCLI{claude}, t.TempDir(), fakeTerminals{}, nil)
	at := time.Date(2026, 11, 1, 5, 0, 0, 0, time.UTC)
	svc.now = func() time.Time { return at }
	var confirmed []string
	svc.SetLoginConfirmed(func(account domain.AgentAccount, checkedAt time.Time) {
		if !checkedAt.Equal(at) {
			t.Errorf("confirmed at %v, want the reading's start %v", checkedAt, at)
		}
		confirmed = append(confirmed, account.ID)
	})
	read := func() {
		if _, err := svc.List(ctx, true); err != nil {
			t.Fatal(err)
		}
	}
	read() // signed out
	claude.failing[""] = true
	read() // the check fails
	if len(confirmed) != 0 {
		t.Fatalf("confirmed without a working login: %v", confirmed)
	}
	// Signed in with the CLI's own login, outside AO.
	claude.failing[""] = false
	claude.signedInAs[""] = "a@example.com"
	read()
	if len(confirmed) != 1 || confirmed[0] != domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude) {
		t.Fatalf("confirmed = %v", confirmed)
	}
}

func TestFailedLimitsRefreshDoesNotFollowADeviceLoginAcrossOrganizations(t *testing.T) {
	svc, claude, _, _ := newDuplicateFixture(t, "a@example.com")
	claude.orgOf = map[string]string{"": "one"}
	claude.windows = []domain.AgentAccountLimitWindow{{ID: "five_hour", UsedPercent: 70}}
	id := domain.DeviceAgentAccountID(claude.Provider())
	read := func() AccountView {
		t.Helper()
		views, err := svc.List(t.Context(), true)
		if err != nil {
			t.Fatal(err)
		}
		return viewByID(t, views, id)
	}
	if v := read(); v.Limits == nil || v.OrgID != "one" {
		t.Fatalf("initial reading = %+v", v)
	}
	claude.orgOf[""] = "two"
	claude.limitsErr = context.DeadlineExceeded
	if v := read(); !v.SignedIn || v.OrgID != "two" || v.LimitsProblem != domain.AgentAccountProblemSlow || v.Limits != nil {
		t.Fatalf("failed refresh for another organization = %+v", v)
	}
}

func TestFailedLimitsRefreshKeepsTheLastReading(t *testing.T) {
	ctx := context.Background()
	claude := &fakeClaude{
		signedInAs: map[string]string{"": "a@example.com"},
		windows:    []domain.AgentAccountLimitWindow{{ID: "five_hour", UsedPercent: 40}},
	}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, t.TempDir(), fakeTerminals{}, nil)
	device := func() AccountView {
		t.Helper()
		views, err := svc.List(ctx, true)
		if err != nil || len(views) == 0 {
			t.Fatalf("List = %v, %v", views, err)
		}
		return views[0]
	}
	device()

	claude.limitsErr = errors.New("claude could not fetch its usage limits")
	if view := device(); view.LimitsErr == "" || view.Limits == nil || len(view.Limits.Windows) != 1 || view.Limits.Windows[0].UsedPercent != 40 {
		t.Fatalf("failed refresh = %+v, want the last windows and the error", view)
	}

	claude.signedInAs[""] = "b@example.com"
	if view := device(); view.Limits != nil {
		t.Fatalf("another login kept the last login's limits: %+v", view.Limits)
	}

	claude.limitsErr = nil
	if view := device(); view.Limits == nil {
		t.Fatalf("refresh = %+v, want fresh windows", view)
	}
	claude.limitsErr = ports.ErrAgentAccountNoAccess
	if view := device(); view.LimitsErr == "" || view.Limits != nil {
		t.Fatalf("account without limits = %+v, want the error and no old windows", view)
	}
}

func TestProblemKindSortsFailuresByWhatFailed(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want domain.AgentAccountProblemKind
	}{
		{fmt.Errorf("claude get_usage: %w", context.DeadlineExceeded), domain.AgentAccountProblemSlow},
		{errors.New("account/read: context deadline exceeded"), domain.AgentAccountProblemSlow},
		{fmt.Errorf("resolve claude: %w", ports.ErrAgentBinaryNotFound), domain.AgentAccountProblemCLIMissing},
		{&exec.Error{Name: "claude", Err: exec.ErrNotFound}, domain.AgentAccountProblemCLIMissing},
		{errors.New("claude get_usage: 429 Too Many Requests"), domain.AgentAccountProblemRateLimited},
		{errors.New("claude get_usage: rate_limit_error"), domain.AgentAccountProblemRateLimited},
		{errors.New("claude ended without answering get_usage"), domain.AgentAccountProblemUnavailable},
		{errors.New("claude get_usage: API error: status 429"), domain.AgentAccountProblemRateLimited},
		{errors.New("claude get_usage: HTTP 429"), domain.AgentAccountProblemRateLimited},
		// Digits in a port are not a status.
		{errors.New("dial tcp 127.0.0.1:42901: connect: connection refused"), domain.AgentAccountProblemUnavailable},
		{errors.New("dial tcp 127.0.0.1:429: connect: connection refused"), domain.AgentAccountProblemUnavailable},
	} {
		if got := problemKind(tc.err); got != tc.want {
			t.Errorf("problemKind(%q) = %q, want %q", tc.err, got, tc.want)
		}
	}
}

func TestASlowCheckIsTriedAgainSoonAndARateLimitIsNot(t *testing.T) {
	ctx := context.Background()
	claude := &fakeClaude{
		signedInAs: map[string]string{"": "a@example.com"},
		windows:    []domain.AgentAccountLimitWindow{{ID: "five_hour", UsedPercent: 40}},
	}
	svc := New(&memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}},
		[]ports.AgentAccountProviderCLI{claude}, t.TempDir(), fakeTerminals{}, nil)
	now := time.Now()
	svc.now = func() time.Time { return now }
	device := func(refresh bool) AccountView {
		t.Helper()
		views, err := svc.List(ctx, refresh)
		if err != nil || len(views) == 0 {
			t.Fatalf("List = %v, %v", views, err)
		}
		return views[0]
	}
	device(true)

	claude.limitsErr = fmt.Errorf("claude get_usage: %w", context.DeadlineExceeded)
	if view := device(true); view.LimitsProblem != domain.AgentAccountProblemSlow || view.Limits == nil {
		t.Fatalf("slow check = %+v, want kind slow and the last limits", view)
	}
	claude.limitsErr = nil
	now = now.Add(retryFailedAfter + time.Second) // well inside the five-minute window
	if view := device(false); view.LimitsProblem != "" || view.LimitsErr != "" {
		t.Fatalf("a minute after a slow check: %+v, want it read again", view)
	}

	claude.limitsErr = errors.New("claude get_usage: 429 Too Many Requests")
	if view := device(true); view.LimitsProblem != domain.AgentAccountProblemRateLimited {
		t.Fatalf("rate limited check = %+v", view)
	}
	claude.limitsErr = nil
	now = now.Add(retryFailedAfter + time.Second)
	if view := device(false); view.LimitsProblem != domain.AgentAccountProblemRateLimited {
		t.Fatalf("a refused check was asked again within a minute: %+v", view)
	}
}

func TestRateLimitedRefreshOfEmptyWindowsKeepsNormalBackoff(t *testing.T) {
	svc, claude, _, _ := newDuplicateFixture(t, "a@example.com")
	now := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	svc.now = func() time.Time { return now }
	if _, err := svc.List(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	claude.limitsErr = errors.New("HTTP 429")
	if _, err := svc.List(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	claude.limitsErr = nil
	now = now.Add(time.Minute)
	views, err := svc.List(t.Context(), false)
	if err != nil || len(views) != 1 || views[0].LimitsProblem != domain.AgentAccountProblemRateLimited {
		t.Fatalf("refused request retried after one minute: %+v, %v", views, err)
	}
}

func TestACLIThatStaysSlowIsAskedLessOften(t *testing.T) {
	ctx := context.Background()
	claude := &fakeClaude{
		signedInAs: map[string]string{"": "a@example.com"},
		limitsErr:  fmt.Errorf("claude get_usage: %w", context.DeadlineExceeded),
	}
	svc := New(&memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}},
		[]ports.AgentAccountProviderCLI{claude}, t.TempDir(), fakeTerminals{}, nil)
	now := time.Now()
	svc.now = func() time.Time { return now }
	id := domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	// Each slow check in a row doubles the wait, up to the usual five minutes.
	for _, wait := range []time.Duration{time.Minute, 2 * time.Minute, 4 * time.Minute, freshFor, freshFor} {
		now = now.Add(wait - time.Second)
		if svc.needsReading(id, false) {
			t.Fatalf("read again before %v", wait)
		}
		now = now.Add(2 * time.Second)
		if !svc.needsReading(id, false) {
			t.Fatalf("not read again after %v", wait)
		}
		if _, err := svc.List(ctx, false); err != nil {
			t.Fatal(err)
		}
	}
}

// A failed read can keep earlier limits with no windows; the failure backoff
// still applies instead of the 30-second empty-windows retry.
func TestASlowCheckOnAPlanWithoutWindowsStillBacksOff(t *testing.T) {
	ctx := context.Background()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}
	svc := New(&memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}},
		[]ports.AgentAccountProviderCLI{claude}, t.TempDir(), fakeTerminals{}, nil)
	now := time.Now()
	svc.now = func() time.Time { return now }
	id := domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
	if _, err := svc.List(ctx, true); err != nil { // limits with no windows
		t.Fatal(err)
	}
	claude.limitsErr = fmt.Errorf("claude get_usage: %w", context.DeadlineExceeded)
	if view, err := svc.List(ctx, true); err != nil || view[0].Limits == nil || len(view[0].Limits.Windows) != 0 {
		t.Fatalf("slow check = %+v, %v; want the earlier empty limits kept", view, err)
	}
	now = now.Add(retryEmptyAfter + time.Second)
	if svc.needsReading(id, false) {
		t.Fatal("a slow check was read again after 30 seconds")
	}
	now = now.Add(-retryEmptyAfter - time.Second)
	// Each slow check in a row doubles the wait: one, two, then four minutes.
	for _, wait := range []time.Duration{time.Minute, 2 * time.Minute, 4 * time.Minute} {
		now = now.Add(wait - time.Second)
		if svc.needsReading(id, false) {
			t.Fatalf("read again before %v", wait)
		}
		now = now.Add(2 * time.Second)
		if !svc.needsReading(id, false) {
			t.Fatalf("not read again after %v", wait)
		}
		if _, err := svc.List(ctx, false); err != nil {
			t.Fatal(err)
		}
	}
}

func TestConfirmedLoginsFollowTheIdentityWithoutALimitReading(t *testing.T) {
	ctx := context.Background()
	claude := &fakeClaude{
		signedInAs: map[string]string{"": "a@example.com", "/folders/s": "t@example.com"},
		failing:    map[string]bool{},
		windows:    []domain.AgentAccountLimitWindow{{ID: "seven_day", UsedPercent: 40}},
	}
	store := &memStore{
		accounts: []domain.AgentAccount{{ID: "acct-s", Provider: domain.AgentAccountProviderClaude, Home: "/folders/s", Email: "s@example.com"}},
		defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{},
	}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, t.TempDir(), fakeTerminals{}, nil)
	device := domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
	read := func() map[string]domain.AgentAccountIdentityCheck {
		t.Helper()
		if _, err := svc.List(ctx, true); err != nil {
			t.Fatal(err)
		}
		return svc.ConfirmedLogins()
	}

	got := read()
	if !got[device].SignedIn || got[device].Email != "a@example.com" {
		t.Fatalf("device = %+v, want a@", got[device])
	}
	if folder, ok := got["acct-s"]; !ok || folder.SignedIn {
		t.Fatalf("folder on another login = %+v (known %v), want known and not signed in", folder, ok)
	}

	claude.signedInAs[""] = "b@example.com"
	claude.limitsErr = errors.New("claude could not fetch its usage limits")
	if got := read()[device]; !got.SignedIn || got.Email != "b@example.com" {
		t.Fatalf("after a switch whose limits failed = %+v, want b@", got)
	}

	claude.failing[""] = true
	read()
	if got := read()[device]; !got.SignedIn || got.Email != "b@example.com" {
		t.Fatalf("after two failed checks = %+v, want b@ kept", got)
	}

	claude.failing[""] = false
	delete(claude.signedInAs, "")
	if got, ok := read()[device]; !ok || got.SignedIn {
		t.Fatalf("after signing out = %+v (known %v), want known and signed out", got, ok)
	}
}

func TestAnOlderReadDoesNotReplaceANewerOne(t *testing.T) {
	ctx := context.Background()
	claude := &fakeClaude{
		signedInAs: map[string]string{"": "a@example.com"},
		windows:    []domain.AgentAccountLimitWindow{{ID: "seven_day", UsedPercent: 40}},
	}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, t.TempDir(), fakeTerminals{}, nil)
	claude.onLimits = func() {
		claude.signedInAs[""] = "b@example.com"
		svc.read(ctx, domain.AgentAccount{ID: domain.DeviceAgentAccountID(claude.Provider()), Provider: claude.Provider()})
		claude.limitsErr = errors.New("claude could not fetch its usage limits")
	}
	svc.read(ctx, domain.AgentAccount{ID: domain.DeviceAgentAccountID(claude.Provider()), Provider: claude.Provider()})
	views, err := svc.List(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	device := domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
	if got := svc.ConfirmedLogins()[device]; got.Email != "b@example.com" {
		t.Fatalf("confirmed = %+v, want b@ from the read that started later", got)
	}
	if views[0].Account.Email != "b@example.com" || views[0].Limits == nil {
		t.Fatalf("view = %+v, want b@ with its limits", views[0])
	}
}

func TestAFailedNewerReadDoesNotHideANewerIdentity(t *testing.T) {
	ctx := context.Background()
	claude := &fakeClaude{
		signedInAs: map[string]string{"": "a@example.com"},
		failing:    map[string]bool{},
		windows:    []domain.AgentAccountLimitWindow{{ID: "seven_day", UsedPercent: 40}},
	}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, t.TempDir(), fakeTerminals{}, nil)
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	claude.signedInAs[""] = "b@example.com"
	claude.onLimits = func() {
		claude.failing[""] = true
		svc.read(ctx, domain.AgentAccount{ID: domain.DeviceAgentAccountID(claude.Provider()), Provider: claude.Provider()})
		claude.failing[""] = false
	}
	svc.read(ctx, domain.AgentAccount{ID: domain.DeviceAgentAccountID(claude.Provider()), Provider: claude.Provider()})
	views, err := svc.List(ctx, false)
	if err != nil {
		t.Fatal(err)
	}
	device := domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
	if got := svc.ConfirmedLogins()[device]; got.Email != "b@example.com" {
		t.Fatalf("confirmed = %+v, want b@ from the last successful check", got)
	}
	if views[0].Account.Email != "b@example.com" || views[0].IdentityErr != "" {
		t.Fatalf("view = %+v, want the successful b@ reading", views[0])
	}
}

// A pending renewal says nothing about whose login a folder holds, so a folder
// last found holding another login stays refused while its token waits.
func TestAWrongLoginStaysRefusedWhileItsTokenAwaitsRenewal(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}, pending: map[string]bool{}}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	claude.signedInAs[b] = "someone-else@example.com" // the folder now holds another login
	if _, err := svc.List(ctx, true); err != nil {
		t.Fatal(err)
	}
	claude.pending[b] = true
	for round := 1; round <= 2; round++ {
		views, err := svc.List(ctx, true)
		if err != nil {
			t.Fatal(err)
		}
		for _, view := range views {
			if view.Account.ID == start.OperationID && (view.SignedIn || view.IdentityProblem != domain.AgentAccountProblemOtherLogin) {
				t.Fatalf("round %d: signed in %v, problem %q; want the wrong login still refused", round, view.SignedIn, view.IdentityProblem)
			}
		}
	}
	if err := svc.ValidateAccount(ctx, domain.HarnessClaudeCode, start.OperationID); !errors.Is(err, ports.ErrAgentAccountSignedOut) {
		t.Fatalf("ValidateAccount = %v, want the wrong login refused", err)
	}
}

// A timeout between a good check and a pending renewal keeps the last good
// reading, and a timeout after a mismatch keeps the account refused.
func TestFailedChecksInARowKeepTheLastGoodReadingAndAnyMismatch(t *testing.T) {
	ctx := context.Background()
	root := t.TempDir()
	claude := &fakeClaude{
		signedInAs: map[string]string{"": "a@example.com"}, failing: map[string]bool{}, pending: map[string]bool{},
		windows: []domain.AgentAccountLimitWindow{{ID: "5h", Label: "5h", UsedPercent: 12}},
	}
	store := &memStore{defaults: map[domain.AgentAccountProvider]string{}, bindings: map[domain.SessionID]string{}}
	svc := New(store, []ports.AgentAccountProviderCLI{claude}, root, fakeTerminals{}, nil)
	start, _ := svc.StartLogin(ctx, domain.AgentAccountProviderClaude, LoginRequest{})
	b := filepath.Join(root, "claude", start.OperationID)
	claude.signedInAs[b] = "b@example.com"
	if _, _, err := svc.VerifyLogin(ctx, start.OperationID); err != nil {
		t.Fatal(err)
	}
	view := func() AccountView {
		t.Helper()
		views, err := svc.List(ctx, true)
		if err != nil {
			t.Fatal(err)
		}
		for _, v := range views {
			if v.Account.ID == start.OperationID {
				return v
			}
		}
		t.Fatal("account missing")
		return AccountView{}
	}
	// Good, then a timeout, then a pending renewal.
	view()
	claude.failing[b] = true
	view()
	claude.failing[b], claude.pending[b] = false, true
	if got := view(); !got.SignedIn || got.Limits == nil {
		t.Fatalf("after a timeout and a pending renewal: signed in %v, limits %v; want the last good reading", got.SignedIn, got.Limits)
	}
	// Another login, then a timeout, then a pending renewal.
	claude.pending[b] = false
	claude.signedInAs[b] = "someone-else@example.com"
	view()
	claude.failing[b] = true
	view()
	claude.failing[b], claude.pending[b] = false, true
	if got := view(); got.SignedIn || got.IdentityProblem != domain.AgentAccountProblemOtherLogin {
		t.Fatalf("after a mismatch, a timeout and a pending renewal: signed in %v, problem %q; want still refused", got.SignedIn, got.IdentityProblem)
	}
	if err := svc.ValidateAccount(ctx, domain.HarnessClaudeCode, start.OperationID); !errors.Is(err, ports.ErrAgentAccountSignedOut) {
		t.Fatalf("ValidateAccount = %v, want the wrong login refused", err)
	}
}

type scriptedClaudeIdentity struct {
	*fakeClaude
	identity func(context.Context, string) (domain.AgentAccountIdentityCheck, error)
}

func (p *scriptedClaudeIdentity) Identity(ctx context.Context, home string) (domain.AgentAccountIdentityCheck, error) {
	return p.identity(ctx, home)
}

// readPublishGate pauses a read after it has copied the previous reading but
// before it publishes. It lets the test place another result in that gap.
type readPublishGate struct {
	context.Context
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (g *readPublishGate) Err() error {
	g.once.Do(func() {
		close(g.entered)
		<-g.release
	})
	return g.Context.Err()
}

func TestFailedReadKeepsLatestLimitsAcrossDeviceLoginChanges(t *testing.T) {
	svc, claude, _, _ := newDuplicateFixture(t, "a@example.com")
	account := domain.AgentAccount{Provider: claude.Provider(), ID: domain.DeviceAgentAccountID(claude.Provider())}
	read := func(email string, used float64) {
		claude.signedInAs[""] = email
		claude.windows = []domain.AgentAccountLimitWindow{{ID: "5h", UsedPercent: used}}
		svc.read(t.Context(), account)
	}
	read("a@example.com", 10)
	read("b@example.com", 20)
	gate := &readPublishGate{Context: t.Context(), entered: make(chan struct{}), release: make(chan struct{})}
	done := make(chan *reading, 1)
	claude.onLimits = func() {
		claude.failing = map[string]bool{"": true}
		go func() { done <- svc.probe(gate, account) }()
		waitRefreshSignal(t, gate.entered)
	}
	read("a@example.com", 30)
	close(gate.release)
	got := <-done
	if got.identityProblem != domain.AgentAccountProblemSlow || got.identity.Email != "a@example.com" ||
		got.limits == nil || got.limits.Windows[0].UsedPercent != 30 {
		t.Fatalf("failure replaced the latest login or its limits: %+v", got)
	}
}

func TestFailedReadKeepsMismatchPublishedAfterItsSnapshot(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
	}{
		{"timeout", context.DeadlineExceeded},
		{"pending renewal", ports.ErrAgentAccountRenewalPending},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mismatchStarted := make(chan struct{})
			releaseMismatch := make(chan struct{})
			gate := &readPublishGate{Context: context.Background(), entered: make(chan struct{}), release: make(chan struct{})}
			var releaseMismatchOnce, releaseFailedOnce sync.Once
			releaseMismatchRead := func() { releaseMismatchOnce.Do(func() { close(releaseMismatch) }) }
			releaseFailedRead := func() { releaseFailedOnce.Do(func() { close(gate.release) }) }
			t.Cleanup(releaseMismatchRead)
			t.Cleanup(releaseFailedRead)

			calls := 0
			var callsMu sync.Mutex
			provider := &scriptedClaudeIdentity{fakeClaude: &fakeClaude{}}
			provider.identity = func(context.Context, string) (domain.AgentAccountIdentityCheck, error) {
				callsMu.Lock()
				calls++
				call := calls
				callsMu.Unlock()
				switch call {
				case 1:
					return domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Email: "expected@example.com"}, nil
				case 2:
					close(mismatchStarted)
					<-releaseMismatch
					return domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Email: "other@example.com"}, nil
				default:
					return domain.AgentAccountIdentityCheck{}, tc.err
				}
			}
			account := domain.AgentAccount{ID: "saved", Provider: domain.AgentAccountProviderClaude, Home: t.TempDir(), Email: "expected@example.com"}
			svc := New(&memStore{}, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), fakeTerminals{}, nil)
			if first := svc.read(context.Background(), account); first == nil || !first.identity.SignedIn {
				t.Fatalf("initial reading = %+v, want the saved login", first)
			}

			mismatchDone := make(chan *reading, 1)
			go func() { mismatchDone <- svc.read(context.Background(), account) }()
			select {
			case <-mismatchStarted:
			case <-time.After(5 * time.Second):
				t.Fatal("mismatch read did not start")
			}
			failedDone := make(chan *reading, 1)
			go func() { failedDone <- svc.probe(gate, account) }()
			select {
			case <-gate.entered:
			case <-time.After(5 * time.Second):
				t.Fatal("failed read did not reach publication")
			}
			releaseMismatchRead()
			select {
			case mismatch := <-mismatchDone:
				if !mismatch.mismatch {
					t.Fatal("the earlier read did not record the wrong login")
				}
			case <-time.After(5 * time.Second):
				t.Fatal("mismatch read did not finish")
			}
			releaseFailedRead()
			var failed *reading
			select {
			case failed = <-failedDone:
			case <-time.After(5 * time.Second):
				t.Fatal("failed read did not finish")
			}
			if !failed.mismatch || failed.identity.SignedIn || failed.identity.LoggedIn || failed.identityProblem != domain.AgentAccountProblemOtherLogin {
				t.Fatalf("failed read = %+v, want the wrong-login refusal preserved", failed)
			}
			svc.mu.Lock()
			stored := svc.readings[account.ID]
			svc.mu.Unlock()
			if stored != failed {
				t.Fatal("the failed read did not publish the checked result")
			}
		})
	}
}

type checkedCombinedCLI struct {
	*fakeClaude
	identity   domain.AgentAccountIdentityCheck
	usageReads int
}

func (c *checkedCombinedCLI) ReadAccount(ctx context.Context, home string) ports.AgentAccountProbe {
	return c.ReadAccountChecked(ctx, home, nil)
}

func (c *checkedCombinedCLI) ReadAccountChecked(_ context.Context, _ string, acceptIdentity func(domain.AgentAccountIdentityCheck) bool) ports.AgentAccountProbe {
	probe := ports.AgentAccountProbe{Identity: c.identity, Limits: &domain.AgentAccountLimits{FetchedAt: time.Now().UTC()}}
	if acceptIdentity == nil || acceptIdentity(c.identity) {
		c.usageReads++
		probe.Limits.Activity = &domain.AgentAccountActivity{}
	}
	return probe
}

func TestReadChecksSavedIdentityBeforeCombinedUsage(t *testing.T) {
	for _, tc := range []struct {
		name, email, org string
		device, metered  bool
		problem          domain.AgentAccountProblemKind
		usageReads       int
	}{
		{name: "matching", email: "a@example.com", org: "ws-1", usageReads: 1},
		{name: "email case", email: "A@example.com", org: "ws-1", usageReads: 1},
		{name: "other login", email: "b@example.com", org: "ws-1", problem: domain.AgentAccountProblemOtherLogin},
		{name: "other workspace", email: "a@example.com", org: "ws-2", problem: domain.AgentAccountProblemOtherOrg},
		{name: "omitted workspace", email: "a@example.com", usageReads: 1},
		{name: "device login changed", email: "b@example.com", org: "ws-2", device: true, usageReads: 1},
		{name: "metered", email: "a@example.com", org: "ws-1", metered: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			provider := &checkedCombinedCLI{fakeClaude: &fakeClaude{}, identity: domain.AgentAccountIdentityCheck{
				SignedIn: true, LoggedIn: true, Email: tc.email, OrgID: tc.org,
			}}
			account := domain.AgentAccount{ID: "saved", Provider: domain.AgentAccountProviderClaude, Home: "/account",
				Email: "a@example.com", Kind: domain.AgentAccountKindSubscription}
			if tc.device {
				account.ID, account.Home = "device-claude", ""
			}
			if tc.metered {
				account.Kind = domain.AgentAccountKindMetered
			}
			svc := New(&memStore{}, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), fakeTerminals{}, nil)
			svc.lastOrg[account.ID] = seenOrg{id: "ws-1"}
			got := svc.read(context.Background(), account)
			if got.identityProblem != tc.problem || got.mismatch != (tc.problem != "") || provider.usageReads != tc.usageReads {
				t.Fatalf("problem = %q, mismatch = %v, usage reads = %d", got.identityProblem, got.mismatch, provider.usageReads)
			}
			if (got.limits != nil) != (tc.usageReads != 0) {
				t.Fatalf("limits = %+v", got.limits)
			}
		})
	}
}

type refreshProvider struct {
	*fakeAgy
	probe func(context.Context, string) ports.AgentAccountProbe
}

func (p *refreshProvider) ReadAccount(ctx context.Context, home string) ports.AgentAccountProbe {
	return p.probe(ctx, home)
}

type refreshWaitContext struct {
	context.Context
	waiting chan struct{}
	once    sync.Once
}

func (c *refreshWaitContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.waiting) })
	return c.Context.Done()
}

func waitRefreshSignal(t *testing.T, ch <-chan struct{}) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatal("refresh did not reach the expected state")
	}
}

func startRefreshList(ctx context.Context, t *testing.T, svc *Service, force bool) <-chan []AccountView {
	t.Helper()
	waiting := &refreshWaitContext{Context: ctx, waiting: make(chan struct{})}
	done := make(chan []AccountView, 1)
	go func() {
		views, err := svc.List(waiting, force)
		if err != nil {
			t.Error(err)
		}
		done <- views
	}()
	waitRefreshSignal(t, waiting.waiting)
	return done
}

func refreshListResult(t *testing.T, done <-chan []AccountView) []AccountView {
	t.Helper()
	select {
	case views := <-done:
		return views
	case <-time.After(5 * time.Second):
		t.Fatal("List did not finish")
		return nil
	}
}

func refreshProbe(used float64) ports.AgentAccountProbe {
	return ports.AgentAccountProbe{
		Identity: domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Email: "test@example.com"},
		Limits:   &domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{{ID: "5h", UsedPercent: used}}},
	}
}

func TestConcurrentAccountRefreshes(t *testing.T) {
	for _, mode := range []string{"cold", "stale", "forced", "failure"} {
		t.Run(mode, func(t *testing.T) {
			var calls atomic.Int32
			release := make(chan struct{})
			var once sync.Once
			unblock := func() { once.Do(func() { close(release) }) }
			t.Cleanup(unblock)
			provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
			provider.probe = func(ctx context.Context, _ string) ports.AgentAccountProbe {
				calls.Add(1)
				select {
				case <-release:
				case <-ctx.Done():
					return ports.AgentAccountProbe{IdentityErr: ctx.Err()}
				}
				if mode == "failure" {
					return ports.AgentAccountProbe{IdentityErr: context.DeadlineExceeded}
				}
				return refreshProbe(42)
			}
			svc := New(&memStore{}, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
			id := domain.DeviceAgentAccountID(provider.Provider())
			if mode != "cold" {
				svc.readings[id] = &reading{at: svc.now(), identity: refreshProbe(10).Identity, limits: refreshProbe(10).Limits}
				if mode == "stale" || mode == "failure" {
					svc.readings[id].at = svc.now().Add(-2 * freshFor)
				}
			}
			log := &fakeLimitLog{}
			svc.SetLimitLog(log)
			var results []<-chan []AccountView
			for range 4 {
				results = append(results, startRefreshList(context.Background(), t, svc, mode == "forced"))
			}
			if got := calls.Load(); got > 1 {
				t.Fatalf("overlapping provider calls = %d, want 1", got)
			}
			unblock()
			for _, done := range results {
				views := refreshListResult(t, done)
				if len(views) != 1 || !views[0].SignedIn || views[0].Limits == nil {
					t.Fatalf("views = %+v", views)
				}
				want := 42.0
				if mode == "failure" {
					want = 10
					if views[0].IdentityProblem != domain.AgentAccountProblemSlow {
						t.Fatalf("failure = %+v", views[0])
					}
				}
				if got := views[0].Limits.Windows[0].UsedPercent; got != want {
					t.Fatalf("usage = %v, want %v", got, want)
				}
			}
			if got := calls.Load(); got != 1 {
				t.Fatalf("provider calls = %d, want 1", got)
			}
			wantHistory := 1
			if mode == "failure" {
				wantHistory = 0
				if svc.cachedReading(id).failures != 1 {
					t.Fatal("shared failure increased backoff more than once")
				}
			}
			if got := len(log.all()); got != wantHistory {
				t.Fatalf("history rows = %d, want %d", got, wantHistory)
			}
			if _, err := svc.List(context.Background(), false); err != nil || calls.Load() != 1 {
				t.Fatalf("cached List: calls = %d, error = %v", calls.Load(), err)
			}
			if _, err := svc.List(context.Background(), true); err != nil || calls.Load() != 2 {
				t.Fatalf("later forced List: calls = %d, error = %v", calls.Load(), err)
			}
			t.Logf("four overlapping %s callers: provider calls=1", mode)
		})
	}
}

func TestAccountRefreshCallerCancellation(t *testing.T) {
	for _, tc := range []struct {
		name                   string
		cancelFirst, cancelAll bool
	}{
		{"first cancels, second succeeds", true, false},
		{"first cancels, then second cancels", true, true},
		{"second cancels, then first cancels", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			started := make(chan struct{})
			stopped := make(chan struct{})
			release := make(chan struct{})
			var once sync.Once
			unblock := func() { once.Do(func() { close(release) }) }
			t.Cleanup(unblock)
			provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
			provider.probe = func(ctx context.Context, _ string) ports.AgentAccountProbe {
				close(started)
				defer close(stopped)
				select {
				case <-ctx.Done():
					return ports.AgentAccountProbe{IdentityErr: ctx.Err()}
				case <-release:
					return refreshProbe(42)
				}
			}
			svc := New(&memStore{}, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
			log := &fakeLimitLog{}
			svc.SetLimitLog(log)
			firstCtx, cancelFirstCtx := context.WithCancel(context.Background())
			defer cancelFirstCtx()
			secondCtx, cancelSecondCtx := context.WithCancel(context.Background())
			defer cancelSecondCtx()
			first := startRefreshList(firstCtx, t, svc, true)
			waitRefreshSignal(t, started)
			svc.mu.Lock()
			flight := svc.refreshes[domain.DeviceAgentAccountID(provider.Provider())]
			svc.mu.Unlock()
			second := startRefreshList(secondCtx, t, svc, true)
			canceled, remaining := first, second
			cancelOne, cancelOther := cancelFirstCtx, cancelSecondCtx
			if !tc.cancelFirst {
				canceled, remaining = second, first
				cancelOne, cancelOther = cancelSecondCtx, cancelFirstCtx
			}
			cancelOne()
			refreshListResult(t, canceled)
			select {
			case <-stopped:
				t.Fatal("one caller canceled another caller's refresh")
			default:
			}
			if !tc.cancelAll {
				unblock()
				views := refreshListResult(t, remaining)
				if len(views) != 1 || views[0].Limits == nil || views[0].Limits.Windows[0].UsedPercent != 42 || len(log.all()) != 1 {
					t.Fatalf("surviving caller = %+v, history rows = %d", views, len(log.all()))
				}
				return
			}
			cancelOther()
			refreshListResult(t, remaining)
			waitRefreshSignal(t, stopped)
			waitRefreshSignal(t, flight.done)
			if svc.cachedReading(domain.DeviceAgentAccountID(provider.Provider())) != nil || len(log.all()) != 0 {
				t.Fatal("canceled refresh updated cache or history")
			}
		})
	}
}

func TestAccountRefreshInvalidationAndIsolation(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	var calls atomic.Int32
	provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
	provider.probe = func(_ context.Context, home string) ports.AgentAccountProbe {
		if home == "other" {
			return refreshProbe(70)
		}
		if calls.Add(1) == 1 {
			close(started)
			<-release
			return refreshProbe(10)
		}
		return refreshProbe(90)
	}
	svc := New(&memStore{}, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
	log := &fakeLimitLog{}
	svc.SetLimitLog(log)
	first := startRefreshList(context.Background(), t, svc, true)
	waitRefreshSignal(t, started)
	id := domain.DeviceAgentAccountID(provider.Provider())
	svc.mu.Lock()
	old := svc.refreshes[id]
	svc.mu.Unlock()
	other := domain.AgentAccount{ID: "other", Home: "other", Provider: provider.Provider()}
	if r := svc.refreshReading(context.Background(), other, true); r == nil || r.limits.Windows[0].UsedPercent != 70 {
		t.Fatalf("other account reading = %+v", r)
	}
	fresh := svc.read(context.Background(), domain.AgentAccount{ID: id, Provider: provider.Provider()})
	if fresh == nil || fresh.limits.Windows[0].UsedPercent != 90 {
		t.Fatalf("forced reading = %+v", fresh)
	}
	refreshListResult(t, first)
	release <- struct{}{}
	waitRefreshSignal(t, old.done)
	if got := svc.cachedReading(id); got == nil || got.limits == nil || got.limits.Windows[0].UsedPercent != 90 {
		t.Fatalf("cached reading = %+v, want current limits", got)
	}
	for _, row := range log.all() {
		if row.UsedPercent == 10 {
			t.Fatal("invalidated refresh added history")
		}
	}
}

func TestAccountRefreshRemoval(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
	provider.probe = func(_ context.Context, home string) ports.AgentAccountProbe {
		if home != "" {
			close(started)
			<-release
		}
		return refreshProbe(10)
	}
	root := t.TempDir()
	account := domain.AgentAccount{ID: "saved", Provider: provider.Provider(), Home: filepath.Join(root, "agy", "saved"), Email: "test@example.com"}
	store := &memStore{accounts: []domain.AgentAccount{account}}
	svc := New(store, []ports.AgentAccountProviderCLI{provider}, root, nil, nil)
	log := &fakeLimitLog{}
	svc.SetLimitLog(log)
	first := startRefreshList(context.Background(), t, svc, true)
	waitRefreshSignal(t, started)
	svc.mu.Lock()
	old := svc.refreshes[account.ID]
	svc.mu.Unlock()
	if err := svc.Remove(context.Background(), account.ID); err != nil {
		t.Fatal(err)
	}
	accounts, err := store.ListAgentAccounts(context.Background())
	if err != nil || len(accounts) != 0 {
		t.Fatalf("accounts after removal = %+v, %v", accounts, err)
	}
	for _, kind := range []domain.AgentAccountKind{domain.AgentAccountKindSubscription, domain.AgentAccountKindAPIKey} {
		stale := account
		stale.Kind = kind
		if r := svc.refreshReading(context.Background(), stale, true); r != nil {
			t.Fatalf("removed snapshot registered a %s refresh", kind)
		}
	}
	refreshListResult(t, first)
	release <- struct{}{}
	waitRefreshSignal(t, old.done)
	if svc.cachedReading(account.ID) != nil {
		t.Fatal("removed account regained a cached reading")
	}
	for _, row := range log.all() {
		if row.AccountID == account.ID {
			t.Fatal("removed account added history from its invalidated refresh")
		}
	}
}

func TestColdListWaitsAfterSessionLimitsSupersedesItsRefresh(t *testing.T) {
	started, superseding := make(chan struct{}), make(chan struct{})
	oldRelease, release := make(chan struct{}), make(chan struct{})
	var oldOnce, releaseOnce sync.Once
	releaseOld := func() { oldOnce.Do(func() { close(oldRelease) }) }
	releaseCurrent := func() { releaseOnce.Do(func() { close(release) }) }
	t.Cleanup(releaseOld)
	t.Cleanup(releaseCurrent)
	var calls atomic.Int32
	provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
	provider.probe = func(context.Context, string) ports.AgentAccountProbe {
		switch calls.Add(1) {
		case 1:
			close(started)
			<-oldRelease
		case 2:
			close(superseding)
			<-release
		default:
			t.Error("List started a third provider call")
			<-release
		}
		return refreshProbe(42)
	}
	id := domain.DeviceAgentAccountID(provider.Provider())
	store := &memStore{bindings: map[domain.SessionID]string{"session": id}}
	svc := New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
	listed := startRefreshList(context.Background(), t, svc, false)
	waitRefreshSignal(t, started)
	limitsDone := make(chan error, 1)
	go func() {
		_, limits, err := svc.SessionLimits(context.Background(), "session", domain.HarnessAgy, true)
		if err == nil && (len(limits.Windows) != 1 || limits.Windows[0].UsedPercent != 42) {
			err = fmt.Errorf("limits = %+v", limits)
		}
		limitsDone <- err
	}()
	waitRefreshSignal(t, superseding)
	timeout := time.NewTimer(5 * time.Second)
	defer timeout.Stop()
	for {
		svc.mu.Lock()
		direct := svc.refreshes[id]
		joined := direct != nil && direct.waiters == 2
		svc.mu.Unlock()
		if joined {
			break
		}
		select {
		case views := <-listed:
			t.Fatalf("List returned before replacement limits: %+v", views)
		case <-timeout.C:
			t.Fatal("List did not join the direct refresh")
		case <-time.After(time.Millisecond):
		}
	}
	releaseCurrent()
	views := refreshListResult(t, listed)
	if len(views) != 1 || !views[0].SignedIn || views[0].Limits == nil || views[0].Limits.Windows[0].UsedPercent != 42 {
		t.Fatalf("List after replacement = %+v", views)
	}
	select {
	case err := <-limitsDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("SessionLimits did not finish")
	}
	releaseOld()
	if calls.Load() != 2 {
		t.Fatalf("provider calls = %d, want 2", calls.Load())
	}
}

func TestOverlappingSessionLimitsKeepsSuccessfulHistory(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	t.Cleanup(unblock)
	var calls atomic.Int32
	provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
	provider.probe = func(context.Context, string) ports.AgentAccountProbe {
		if calls.Add(1) == 1 {
			close(started)
			<-release
			return refreshProbe(42)
		}
		result := refreshProbe(0)
		result.Limits, result.LimitsErr = nil, context.DeadlineExceeded
		return result
	}
	id := domain.DeviceAgentAccountID(provider.Provider())
	store := &memStore{bindings: map[domain.SessionID]string{"first": id, "second": id}}
	svc := New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
	startedAt := time.Unix(100, 0)
	now := startedAt
	svc.now = func() time.Time { return now }
	var confirmations []time.Time
	svc.SetLoginConfirmed(func(_ domain.AgentAccount, at time.Time) {
		confirmations = append(confirmations, at)
	})
	log := &fakeLimitLog{}
	svc.SetLimitLog(log)
	first := make(chan struct{})
	go func() {
		_, _, _ = svc.SessionLimits(context.Background(), "first", domain.HarnessAgy, true)
		close(first)
	}()
	waitRefreshSignal(t, started)
	now = startedAt.Add(time.Second)
	if _, _, err := svc.SessionLimits(context.Background(), "second", domain.HarnessAgy, true); err == nil {
		t.Fatal("later limits failure was lost")
	}
	latest := svc.cachedReading(id)
	unblock()
	waitRefreshSignal(t, first)
	got := svc.cachedReading(id)
	if got.seq != latest.seq || got.limitsErr != latest.limitsErr || got.limitsProblem != domain.AgentAccountProblemSlow {
		t.Fatal("older successful limits replaced the newer cache entry")
	}
	if got.limits == nil || len(got.limits.Windows) != 1 || got.limits.Windows[0].UsedPercent != 42 {
		t.Errorf("missing last good reading after timeout: %v", got.limits)
	}
	if len(confirmations) != 1 || !confirmations[0].Equal(startedAt) {
		t.Errorf("login confirmations = %v, want only %v", confirmations, startedAt)
	}
	if rows := log.all(); len(rows) != 1 || rows[0].UsedPercent != 42 || rows[0].AccountID != id {
		t.Fatalf("history = %+v, want the successful sample", rows)
	}
}

func TestLateLimitsDoNotConfirmAnUnverifiedDeviceLogin(t *testing.T) {
	for _, change := range []string{"account", "organization", "unknown", "signed out", "conflict", "round trip", "reversed round trip"} {
		t.Run(change, func(t *testing.T) {
			provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
			id := domain.DeviceAgentAccountID(provider.Provider())
			account := domain.AgentAccount{ID: id, Provider: provider.Provider()}
			svc := New(&memStore{}, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
			svc.SetLoginConfirmed(func(domain.AgentAccount, time.Time) { t.Error("confirmed superseded login") })
			first := refreshProbe(42)
			next := refreshProbe(0)
			next.Limits, next.LimitsErr = nil, context.DeadlineExceeded
			switch change {
			case "account":
				next.Identity.Email = "other@example.com"
			case "organization":
				next.Identity.OrgID = "other"
			case "unknown":
				first.Identity.Email, next.Identity.Email = "", ""
			case "signed out":
				next.Identity = domain.AgentAccountIdentityCheck{}
			case "conflict":
				next.LimitsErr = ports.ErrAgentAccountChanged
			}
			provider.probe = func(ctx context.Context, _ string) ports.AgentAccountProbe {
				final := func(context.Context, string) ports.AgentAccountProbe { return next }
				provider.probe = final
				if change == "round trip" || change == "reversed round trip" {
					provider.probe = func(context.Context, string) ports.AgentAccountProbe {
						provider.probe = final
						if change == "reversed round trip" {
							svc.read(ctx, account)
						}
						other := next
						other.Identity.Email = "other@example.com"
						return other
					}
				}
				svc.read(ctx, account)
				if change == "round trip" {
					svc.read(ctx, account)
				}
				return first
			}
			if got := svc.read(t.Context(), account); got.limits != nil || (got.limitsConflict != nil) != (change == "conflict") {
				t.Fatalf("late usage crossed a login change: %+v", got)
			}
		})
	}
}

func TestAccountRefreshSharesLabelEditsAndIgnoresCanceledReads(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	t.Cleanup(unblock)
	var calls atomic.Int32
	provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
	provider.probe = func(ctx context.Context, _ string) ports.AgentAccountProbe {
		if calls.Add(1) == 1 {
			close(started)
		}
		select {
		case <-release:
			return refreshProbe(42)
		case <-ctx.Done():
			return ports.AgentAccountProbe{IdentityErr: ctx.Err()}
		}
	}
	svc := New(&memStore{}, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
	listed := startRefreshList(context.Background(), t, svc, false)
	waitRefreshSignal(t, started)
	id := domain.DeviceAgentAccountID(provider.Provider())
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	svc.read(canceled, domain.AgentAccount{ID: id, Provider: provider.Provider()})
	updated := make(chan AccountView, 1)
	observed := &refreshWaitContext{Context: context.Background(), waiting: make(chan struct{})}
	name, color := "Renamed", domain.AgentAccountAutoColors[2]
	go func() {
		view, err := svc.UpdateIdentity(observed, id, &name, &color)
		if err != nil {
			t.Error(err)
		}
		updated <- view
	}()
	waitRefreshSignal(t, observed.waiting)
	unblock()
	views := refreshListResult(t, listed)
	if len(views) != 1 || !views[0].SignedIn {
		t.Fatalf("original List = %+v", views)
	}
	select {
	case view := <-updated:
		if view.Account.Name != name || view.Account.Color != color || !view.SignedIn {
			t.Fatalf("updated view = %+v", view)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("identity update did not finish")
	}
	if calls.Load() != 1 {
		t.Fatalf("provider calls = %d, want 1", calls.Load())
	}
}

type gatedRemovalHistory struct {
	*fakeLimitLog
	accountID string
	entered   chan struct{}
	release   chan struct{}
}

func (l *gatedRemovalHistory) RecordAgentLimitReadings(ctx context.Context, readings []domain.AgentLimitReading) error {
	if len(readings) != 0 && readings[0].AccountID == l.accountID {
		close(l.entered)
		<-l.release
	}
	return l.fakeLimitLog.RecordAgentLimitReadings(ctx, readings)
}

func TestAccountRemovalWaitsForPendingHistory(t *testing.T) {
	provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
	provider.probe = func(context.Context, string) ports.AgentAccountProbe { return refreshProbe(42) }
	root := t.TempDir()
	account := domain.AgentAccount{ID: "saved", Provider: provider.Provider(), Home: filepath.Join(root, "agy", "saved"), Email: "test@example.com"}
	store := &memStore{accounts: []domain.AgentAccount{account}}
	svc := New(store, []ports.AgentAccountProviderCLI{provider}, root, nil, nil)
	log := &gatedRemovalHistory{fakeLimitLog: &fakeLimitLog{}, accountID: account.ID, entered: make(chan struct{}), release: make(chan struct{})}
	var once sync.Once
	unblock := func() { once.Do(func() { close(log.release) }) }
	t.Cleanup(unblock)
	svc.SetLimitLog(log)
	listed := make(chan struct{})
	go func() {
		if _, err := svc.List(context.Background(), true); err != nil {
			t.Error(err)
		}
		close(listed)
	}()
	waitRefreshSignal(t, log.entered)
	stopping := make(chan struct{})
	svc.SetAgentStopper(func(context.Context, string) error { close(stopping); return nil })
	removed := make(chan error, 1)
	go func() { removed <- svc.Remove(context.Background(), account.ID) }()
	waitRefreshSignal(t, stopping)
	select {
	case err := <-removed:
		t.Fatalf("removal finished during a pending history write: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	unblock()
	waitRefreshSignal(t, listed)
	select {
	case err := <-removed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("removal did not finish")
	}
	accounts, err := store.ListAgentAccounts(context.Background())
	if err != nil || len(accounts) != 0 || svc.cachedReading(account.ID) != nil {
		t.Fatalf("removed account state = %+v, %v", accounts, err)
	}
	var samples int
	for _, row := range log.all() {
		if row.AccountID == account.ID {
			samples++
		}
	}
	if samples != 1 {
		t.Fatalf("history samples = %d, want the sample recorded before removal", samples)
	}
}

type directResultWaitContext struct {
	context.Context
	blockAt int32
	calls   atomic.Int32
	blocked chan struct{}
	release chan struct{}
}

func (c *directResultWaitContext) Done() <-chan struct{} {
	if c.calls.Add(1) == c.blockAt {
		close(c.blocked)
		<-c.release
	}
	return c.Context.Done()
}

func TestDirectRefreshCallerCancellation(t *testing.T) {
	for _, beforeCompletion := range []bool{false, true} {
		for _, beforeJoin := range []bool{false, true} {
			t.Run(fmt.Sprintf("before completion=%t/before join=%t", beforeCompletion, beforeJoin), func(t *testing.T) {
				started, directStarted := make(chan struct{}), make(chan struct{})
				oldRelease, directRelease := make(chan struct{}), make(chan struct{})
				gate := &directResultWaitContext{Context: context.Background(), blockAt: 2, blocked: make(chan struct{}), release: make(chan struct{})}
				if beforeJoin {
					gate.blockAt = 1
				}
				var oldOnce, directOnce, gateOnce sync.Once
				releaseOld := func() { oldOnce.Do(func() { close(oldRelease) }) }
				releaseDirect := func() { directOnce.Do(func() { close(directRelease) }) }
				releaseWaiter := func() { gateOnce.Do(func() { close(gate.release) }) }
				t.Cleanup(releaseOld)
				t.Cleanup(releaseDirect)
				t.Cleanup(releaseWaiter)
				var calls atomic.Int32
				provider := &refreshProvider{fakeAgy: &fakeAgy{fakeClaude: &fakeClaude{}}}
				provider.probe = func(ctx context.Context, _ string) ports.AgentAccountProbe {
					switch calls.Add(1) {
					case 1:
						close(started)
						<-oldRelease
					case 2:
						close(directStarted)
						<-directRelease
						if beforeCompletion {
							return ports.AgentAccountProbe{IdentityErr: ctx.Err()}
						}
					default:
						if beforeCompletion {
							return refreshProbe(42)
						}
						result := refreshProbe(0)
						result.Limits, result.LimitsErr = nil, context.DeadlineExceeded
						return result
					}
					return refreshProbe(42)
				}
				id := domain.DeviceAgentAccountID(provider.Provider())
				store := &memStore{bindings: map[domain.SessionID]string{"session": id}}
				svc := New(store, []ports.AgentAccountProviderCLI{provider}, t.TempDir(), nil, nil)
				listed := make(chan []AccountView, 1)
				go func() {
					views, err := svc.List(gate, true)
					if err != nil {
						t.Error(err)
					}
					listed <- views
				}()
				waitRefreshSignal(t, started)
				directCtx, cancel := context.WithCancel(context.Background())
				defer cancel()
				directDone := make(chan error, 1)
				go func() {
					_, limits, err := svc.SessionLimits(directCtx, "session", domain.HarnessAgy, true)
					cancel()
					if err == nil && (len(limits.Windows) != 1 || limits.Windows[0].UsedPercent != 42) {
						err = fmt.Errorf("direct limits = %+v", limits)
					}
					directDone <- err
				}()
				waitRefreshSignal(t, directStarted)
				waitRefreshSignal(t, gate.blocked)
				if beforeCompletion {
					cancel()
				}
				releaseDirect()
				select {
				case err := <-directDone:
					if beforeCompletion {
						if !errors.Is(err, context.Canceled) {
							t.Fatalf("direct error = %v, want cancellation", err)
						}
					} else if err != nil {
						t.Fatal(err)
					}
				case <-time.After(5 * time.Second):
					t.Fatal("direct refresh did not finish")
				}
				releaseWaiter()
				views := refreshListResult(t, listed)
				want := int32(2)
				if beforeCompletion {
					want = 3
				}
				if calls.Load() != want {
					t.Fatalf("provider calls = %d, want %d", calls.Load(), want)
				}
				if len(views) != 1 || !views[0].SignedIn || views[0].Limits == nil || views[0].LimitsErr != "" || views[0].Limits.Windows[0].UsedPercent != 42 {
					t.Fatalf("completed direct reading = %+v", views)
				}
				releaseOld()
			})
		}
	}
}

func TestFailedConcurrentRemovalKeepsCompletedInvalidation(t *testing.T) {
	provider := &fakeClaude{}
	root := t.TempDir()
	account := domain.AgentAccount{ID: "saved", Provider: provider.Provider(), Home: filepath.Join(root, "claude", "saved"), Kind: domain.AgentAccountKindAPIKey}
	store := &memStore{accounts: []domain.AgentAccount{account}}
	svc := New(store, []ports.AgentAccountProviderCLI{provider}, root, nil, nil)
	stopping, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	t.Cleanup(unblock)
	svc.SetAgentStopper(func(context.Context, string) error {
		if calls.Add(1) == 1 {
			close(stopping)
			<-release
			return errors.New("stop failed")
		}
		return nil
	})
	failed := make(chan error, 1)
	go func() { failed <- svc.Remove(context.Background(), account.ID) }()
	waitRefreshSignal(t, stopping)
	if err := svc.Remove(context.Background(), account.ID); err != nil {
		t.Fatal(err)
	}
	unblock()
	select {
	case err := <-failed:
		if !errors.Is(err, ports.ErrAgentAccountInUse) {
			t.Fatalf("failed removal = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("failed removal did not finish")
	}
	if r := svc.refreshReading(context.Background(), account, true); r != nil || svc.cachedReading(account.ID) != nil {
		t.Fatal("failed removal cleared the completed invalidation")
	}
}

type displayAccountProvider struct {
	*fakeClaude
	started chan struct{}
	release chan struct{}
	calls   atomic.Int32
}

func (p *displayAccountProvider) ReadAccount(ctx context.Context, _ string) ports.AgentAccountProbe {
	call := p.calls.Add(1)
	if call > 1 {
		select {
		case p.started <- struct{}{}:
		default:
		}
		select {
		case <-p.release:
		case <-ctx.Done():
			return ports.AgentAccountProbe{IdentityErr: ctx.Err()}
		}
	}
	return ports.AgentAccountProbe{
		Identity: domain.AgentAccountIdentityCheck{SignedIn: true, LoggedIn: true, Email: fmt.Sprintf("display%d@example.com", call)},
		Limits:   &domain.AgentAccountLimits{Windows: []domain.AgentAccountLimitWindow{{ID: "5h", UsedPercent: float64(call)}}},
	}
}

func TestListDisplayRefreshesStaleAccounts(t *testing.T) {
	p := &displayAccountProvider{fakeClaude: &fakeClaude{}, started: make(chan struct{}, 1), release: make(chan struct{})}
	unblock := sync.OnceFunc(func() { close(p.release) })
	defer unblock()
	svc := New(&memStore{}, []ports.AgentAccountProviderCLI{p}, t.TempDir(), nil, nil)
	history := &fakeLimitLog{}
	svc.SetLimitLog(history)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	views, err := svc.ListDisplay(ctx, false)
	if err != nil || len(views) != 1 || views[0].Account.Email != "display1@example.com" {
		t.Fatalf("cold list = %+v, %v", views, err)
	}
	svc.mu.Lock()
	svc.readings[views[0].Account.ID].at = svc.now().Add(-freshFor - time.Second)
	svc.mu.Unlock()
	type result struct {
		views []AccountView
		err   error
	}
	done := make(chan result, 1)
	start := time.Now()
	go func() {
		views, err := svc.ListDisplay(ctx, false)
		done <- result{views, err}
	}()
	select {
	case <-p.started:
	case <-time.After(time.Second):
		t.Fatal("refresh did not start")
	}
	select {
	case got := <-done:
		t.Logf("stale display returned in %s while provider remained blocked", time.Since(start))
		if got.err != nil || len(got.views) != 1 || got.views[0].Account.Email != "display1@example.com" || got.views[0].Limits.Windows[0].UsedPercent != 1 || !got.views[0].Refreshing {
			t.Fatalf("cached display = %+v, %v", got.views, got.err)
		}
	case <-time.After(250 * time.Millisecond):
		t.Fatalf("stale display still blocked after %s", time.Since(start))
	}
	latencies := make([]time.Duration, 100)
	for i := range latencies {
		start := time.Now()
		cached, err := svc.ListDisplay(ctx, false)
		latencies[i] = time.Since(start)
		if err != nil || len(cached) != 1 || cached[0].Account.Email != "display1@example.com" {
			t.Fatalf("cached poll = %+v, %v", cached, err)
		}
	}
	slices.Sort(latencies)
	t.Logf("100 stale display polls: p95=%s max=%s with provider blocked", latencies[94], latencies[99])
	forcedCtx, stopForced := context.WithCancel(context.Background())
	defer stopForced()
	waiting := &refreshWaitContext{Context: forcedCtx, waiting: make(chan struct{})}
	forced := make(chan struct{})
	go func() {
		_, _ = svc.ListDisplay(waiting, true)
		close(forced)
	}()
	waitRefreshSignal(t, waiting.waiting)
	select {
	case <-forced:
		t.Fatal("explicit refresh returned before provider")
	case <-time.After(20 * time.Millisecond):
	}
	stopForced()
	waitRefreshSignal(t, forced)
	cancel()
	unblock()
	deadline := time.Now().Add(5 * time.Second)
	for {
		views, err = svc.ListDisplay(context.Background(), false)
		if err != nil {
			t.Fatal(err)
		}
		if views[0].Account.Email == "display2@example.com" && views[0].Limits.Windows[0].UsedPercent == 2 && len(history.all()) == 2 && !views[0].Refreshing {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("background reading did not become visible")
		}
		time.Sleep(time.Millisecond)
	}
	if got := p.calls.Load(); got != 2 {
		t.Fatalf("provider calls = %d, want 2", got)
	}
	if got := len(history.all()); got != 2 {
		t.Fatalf("history readings = %d, want 2", got)
	}
}

func TestListDisplayWaitsForColdAndExplicitRefresh(t *testing.T) {
	for _, mode := range []string{"cold", "explicit", "non-display"} {
		t.Run(mode, func(t *testing.T) {
			p := &displayAccountProvider{fakeClaude: &fakeClaude{}, started: make(chan struct{}, 1), release: make(chan struct{})}
			unblock := sync.OnceFunc(func() { close(p.release) })
			defer unblock()
			svc := New(&memStore{}, []ports.AgentAccountProviderCLI{p}, t.TempDir(), nil, nil)
			if mode == "cold" {
				p.calls.Store(1)
			} else {
				views, err := svc.List(context.Background(), false)
				if err != nil || len(views) != 1 {
					t.Fatalf("initial list = %+v, %v", views, err)
				}
				if mode == "non-display" {
					svc.mu.Lock()
					svc.readings[views[0].Account.ID].at = svc.now().Add(-freshFor - time.Second)
					svc.mu.Unlock()
				}
			}
			done := make(chan error, 1)
			go func() {
				list := svc.ListDisplay
				if mode == "non-display" {
					list = svc.List
				}
				views, err := list(context.Background(), mode == "explicit")
				if err == nil && (len(views) != 1 || views[0].Account.Email != "display2@example.com") {
					err = fmt.Errorf("list = %+v", views)
				}
				done <- err
			}()
			select {
			case <-p.started:
			case <-time.After(time.Second):
				t.Fatal("provider did not start")
			}
			select {
			case err := <-done:
				t.Fatalf("list returned before provider: %v", err)
			case <-time.After(20 * time.Millisecond):
			}
			unblock()
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(time.Second):
				t.Fatal("list did not return refreshed data")
			}
		})
	}
}

func TestListDisplayRetriesCanceledSessionLimits(t *testing.T) {
	p := &displayAccountProvider{fakeClaude: &fakeClaude{}, started: make(chan struct{}, 1), release: make(chan struct{})}
	unblock := sync.OnceFunc(func() { close(p.release) })
	defer unblock()
	id := domain.DeviceAgentAccountID(domain.AgentAccountProviderClaude)
	svc := New(&memStore{bindings: map[domain.SessionID]string{"session": id}}, []ports.AgentAccountProviderCLI{p}, t.TempDir(), nil, nil)
	history := &fakeLimitLog{}
	svc.SetLimitLog(history)
	if _, err := svc.ListDisplay(context.Background(), false); err != nil {
		t.Fatal(err)
	}
	svc.mu.Lock()
	svc.readings[id].at = svc.now().Add(-freshFor - time.Second)
	svc.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	direct := make(chan error, 1)
	go func() {
		_, _, err := svc.SessionLimits(ctx, "session", domain.HarnessClaudeCode, true)
		direct <- err
	}()
	waitRefreshSignal(t, p.started)
	for range 100 {
		views, err := svc.ListDisplay(context.Background(), false)
		if err != nil || len(views) != 1 || views[0].Account.Email != "display1@example.com" {
			t.Fatalf("cached display = %+v, %v", views, err)
		}
	}
	svc.mu.Lock()
	waiters := svc.refreshes[id].waiters
	svc.mu.Unlock()
	if waiters > 2 || p.calls.Load() != 2 {
		t.Fatalf("direct refresh: waiters=%d calls=%d", waiters, p.calls.Load())
	}
	cancel()
	select {
	case err := <-direct:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("session limits = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("session limits did not cancel")
	}
	waitRefreshSignal(t, p.started)
	for range 100 {
		if _, err := svc.ListDisplay(context.Background(), false); err != nil {
			t.Fatal(err)
		}
	}
	if p.calls.Load() != 3 {
		t.Fatalf("provider calls = %d, want one canceled read and one background retry", p.calls.Load())
	}
	svc.mu.Lock()
	waiters, background := svc.refreshes[id].waiters, len(svc.backgroundWaiters)
	svc.mu.Unlock()
	if waiters != 1 || background != 1 {
		t.Fatalf("background retry: waiters=%d owners=%d", waiters, background)
	}
	unblock()
	deadline := time.Now().Add(5 * time.Second)
	for {
		views, err := svc.ListDisplay(context.Background(), false)
		svc.mu.Lock()
		background := len(svc.backgroundWaiters)
		svc.mu.Unlock()
		if err == nil && len(views) == 1 && views[0].Account.Email == "display3@example.com" && views[0].Limits.Windows[0].UsedPercent == 3 && len(history.all()) == 2 && background == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("background retry did not update display and history")
		}
		time.Sleep(time.Millisecond)
	}
}

type clockedLimits struct {
	*fakeClaude
	windows func() []domain.AgentAccountLimitWindow
}

func (p *clockedLimits) Limits(context.Context, string) (domain.AgentAccountLimits, error) {
	return domain.AgentAccountLimits{Windows: p.windows()}, nil
}

func pollForADay(t *testing.T, bindings map[domain.SessionID]string, window func(elapsed time.Duration) domain.AgentAccountLimitWindow) []time.Duration {
	t.Helper()
	start := time.Date(2026, 12, 18, 0, 0, 0, 0, time.UTC)
	now := start
	p := &clockedLimits{fakeClaude: &fakeClaude{signedInAs: map[string]string{"": "a@example.com"}}}
	p.windows = func() []domain.AgentAccountLimitWindow {
		return []domain.AgentAccountLimitWindow{window(now.Sub(start))}
	}
	svc := New(&memStore{bindings: bindings}, []ports.AgentAccountProviderCLI{p}, t.TempDir(), nil, nil)
	svc.now = func() time.Time { return now }
	history := &fakeLimitLog{}
	svc.SetLimitLog(history)
	for ; now.Before(start.Add(24 * time.Hour)); now = now.Add(time.Minute) {
		if err := svc.pollLimits(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	var reads []time.Duration
	for _, r := range history.all() {
		reads = append(reads, r.ReadAt.Sub(start))
	}
	return reads
}

func TestBackgroundReadsBackOffWhileAnAccountIsIdle(t *testing.T) {
	idle := func(time.Duration) domain.AgentAccountLimitWindow {
		return domain.AgentAccountLimitWindow{ID: "7d", UsedPercent: 10}
	}
	reads := pollForADay(t, nil, idle)
	want := []time.Duration{0, 5 * time.Minute, 15 * time.Minute, 35 * time.Minute, 65 * time.Minute, 95 * time.Minute}
	if len(reads) != 50 || !slices.Equal(reads[:len(want)], want) {
		t.Fatalf("idle day: %d reads, starting %v", len(reads), reads[:min(len(reads), len(want))])
	}
	if reads := pollForADay(t, nil, func(elapsed time.Duration) domain.AgentAccountLimitWindow {
		reset := time.Date(2026, 12, 25, 0, 0, 0, int(elapsed.Minutes())%7*100_000_000, time.UTC)
		return domain.AgentAccountLimitWindow{ID: "7d", UsedPercent: 10, ResetsAt: &reset}
	}); len(reads) != 50 {
		t.Fatalf("idle day with a moving reset time: %d reads, want 50", len(reads))
	}
	if reads := pollForADay(t, map[domain.SessionID]string{"s1": "device-claude"}, idle); len(reads) != 288 {
		t.Fatalf("day with a running session: %d reads, want 288", len(reads))
	}
	if reads := pollForADay(t, nil, func(elapsed time.Duration) domain.AgentAccountLimitWindow {
		return domain.AgentAccountLimitWindow{ID: "7d", UsedPercent: elapsed.Minutes() / 100}
	}); len(reads) != 288 {
		t.Fatalf("day with usage elsewhere: %d reads, want 288", len(reads))
	}
}

// The history calls a window final only when its last reading is within six minutes of its reset.
func TestBackgroundReadsCoverEachWindowReset(t *testing.T) {
	const length = 5 * time.Hour
	reads := pollForADay(t, nil, func(elapsed time.Duration) domain.AgentAccountLimitWindow {
		reset := time.Date(2026, 12, 18, 0, 0, 0, 0, time.UTC).Add((elapsed/length + 1) * length)
		return domain.AgentAccountLimitWindow{ID: "5h", UsedPercent: 10, ResetsAt: &reset}
	})
	for reset := length; reset < 24*time.Hour; reset += length {
		near := func(from, to time.Duration) bool {
			return slices.ContainsFunc(reads, func(at time.Duration) bool { return at >= reset+from && at <= reset+to })
		}
		if !near(-6*time.Minute, -time.Nanosecond) || !near(0, time.Minute) {
			t.Fatalf("reset at %s: no reading just before and just after it in %v", reset, reads)
		}
	}
	if len(reads) > 80 {
		t.Fatalf("%d reads in an idle day with five-hour windows", len(reads))
	}
	t.Logf("%d reads", len(reads))
}
