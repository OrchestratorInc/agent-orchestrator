package sessionmanager

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/agy"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// transitionAccounts is a fake account catalog: each account is a config
// folder, and the device account launches with no folder variable.
type transitionAccounts struct {
	mu              sync.Mutex
	log             *[]string
	bound           map[domain.SessionID]string
	homes           map[string]string
	validateErrs    []error // consumed one per ValidateAccount call
	bindErr         error
	launchOverrides []string
	onLaunchWith    func() // runs as SessionLaunchEnvWith resolves, outside the lock
	homeKey         string // the folder variable; CLAUDE_CONFIG_DIR when empty
}

func newTransitionAccounts(log *[]string) *transitionAccounts {
	return &transitionAccounts{
		log:   log,
		bound: map[domain.SessionID]string{"session-1": "device-claude"},
		homes: map[string]string{"device-claude": "", "acct-b": "/accounts/b"},
	}
}

func (a *transitionAccounts) env(accountID string) map[string]string {
	if home := a.homes[accountID]; home != "" {
		key := a.homeKey
		if key == "" {
			key = "CLAUDE_CONFIG_DIR"
		}
		return map[string]string{key: home}
	}
	return map[string]string{}
}

func (a *transitionAccounts) SessionLaunchEnv(_ context.Context, id domain.SessionID, _ domain.AgentHarness) (map[string]string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.env(a.bound[id]), nil
}

func (a *transitionAccounts) SessionLaunchEnvWith(_ context.Context, _ domain.SessionID, _ domain.AgentHarness, accountID string) (map[string]string, error) {
	a.mu.Lock()
	hook := a.onLaunchWith
	a.launchOverrides = append(a.launchOverrides, accountID)
	env := a.env(accountID)
	a.mu.Unlock()
	if hook != nil {
		hook()
	}
	return env, nil
}

func (a *transitionAccounts) BindSession(_ context.Context, id domain.SessionID, _ domain.AgentHarness, accountID string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.bindErr != nil {
		return a.bindErr
	}
	if accountID == "" {
		accountID = "device-claude"
	}
	*a.log = append(*a.log, "bind:"+accountID)
	a.bound[id] = accountID
	return nil
}

func (a *transitionAccounts) CommitSession(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, accountID string) error {
	return a.BindSession(ctx, id, harness, accountID)
}

func (a *transitionAccounts) SessionAccountID(_ context.Context, id domain.SessionID, _ domain.AgentHarness) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.bound[id], nil
}

func (a *transitionAccounts) ValidateAccount(context.Context, domain.AgentHarness, string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.validateErrs) == 0 {
		return nil
	}
	err := a.validateErrs[0]
	a.validateErrs = a.validateErrs[1:]
	return err
}

func (a *transitionAccounts) boundTo(id domain.SessionID) string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.bound[id]
}

func newAccountTransitionManager(t *testing.T, mode domain.SessionMode) (*Manager, *transitionStore, *transitionRuntime, *transitionChat, *transitionAccounts, *[]string) {
	t.Helper()
	manager, store, runtime, chat, log := newTransitionManager(t, mode)
	useFastInterfaceTransitionTimings(manager)
	accounts := newTransitionAccounts(log)
	manager.SetAgentAccounts(accounts)
	return manager, store, runtime, chat, accounts, log
}

// The move is a transaction: the agent restarts on the new account first, and
// the session's binding changes only once that agent is live.
func TestAccountTransitionMovesATerminalSessionAndCommitsAfterTheTargetStarts(t *testing.T) {
	manager, store, runtime, _, accounts, log := newAccountTransitionManager(t, domain.SessionModeTUI)

	transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatal(err)
	}
	if transition.SourceMode != domain.SessionModeTUI || transition.TargetMode != domain.SessionModeTUI ||
		transition.SourceAccountID != "device-claude" || transition.TargetAccountID != "acct-b" {
		t.Fatalf("transition = %+v, want a same-mode move from device-claude to acct-b", transition)
	}
	settled := awaitTransition(t, store, transition.ID)
	if settled.Phase != domain.SessionInterfaceTransitionCompleted {
		t.Fatalf("phase = %s, error = %s %s", settled.Phase, settled.ErrorCode, settled.ErrorDetail)
	}
	if got := fmt.Sprint(*log); got != "[stop:tui:runtime-1 start:tui bind:acct-b]" {
		t.Fatalf("order = %s, want stop, start on the new account, then bind", got)
	}
	if got := runtime.lastCfg.Env["CLAUDE_CONFIG_DIR"]; got != "/accounts/b" {
		t.Fatalf("target launched with CLAUDE_CONFIG_DIR=%q, want /accounts/b", got)
	}
	if got := accounts.boundTo("session-1"); got != "acct-b" {
		t.Fatalf("binding = %q, want acct-b", got)
	}
	if store.sessions["session-1"].Mode != domain.SessionModeTUI {
		t.Fatal("an account move changed the session mode")
	}
	if manager.accountOverride("session-1") != "" {
		t.Fatal("account override outlived the transition")
	}
}

func TestAccountTransitionResumesTheSameChatConversationOnTheNewAccount(t *testing.T) {
	manager, store, _, chat, accounts, log := newAccountTransitionManager(t, domain.SessionModeChat)

	transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatal(err)
	}
	settled := awaitTransition(t, store, transition.ID)
	if settled.Phase != domain.SessionInterfaceTransitionCompleted {
		t.Fatalf("phase = %s, error = %s %s", settled.Phase, settled.ErrorCode, settled.ErrorDetail)
	}
	if got := fmt.Sprint(*log); got != "[prepare:chat:drain stop:chat start:chat bind:acct-b]" {
		t.Fatalf("order = %s", got)
	}
	if chat.start.ProviderConversationID != "native-1" {
		t.Fatalf("provider conversation = %q, want the same native-1", chat.start.ProviderConversationID)
	}
	if got := chat.start.Env["CLAUDE_CONFIG_DIR"]; got != "/accounts/b" {
		t.Fatalf("chat started with CLAUDE_CONFIG_DIR=%q, want /accounts/b", got)
	}
	if accounts.boundTo("session-1") != "acct-b" {
		t.Fatal("binding did not move to acct-b")
	}
}

func TestAccountTransitionFencesTheChatAWakeIsStarting(t *testing.T) {
	manager, store, _, chat, accounts, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	if err := manager.beginAgentResume(context.Background(), "session-1"); err != nil {
		t.Fatal(err)
	}
	accepted := make(chan error, 1)
	var transition domain.SessionInterfaceTransition
	go func() {
		var err error
		transition, err = manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
		accepted <- err
	}()
	awaitMoveStarted(t, store, chat)
	select {
	case policy := <-chat.armed:
		t.Fatalf("armed %s before the wake's controller existed", policy)
	case err := <-accepted:
		t.Fatalf("move accepted before the wake's controller existed: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	manager.endAgentResume("session-1")
	select {
	case err := <-accepted:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the move never returned after the wake ended")
	}
	select {
	case <-chat.armed:
	default:
		t.Fatal("the move never fenced the woken chat")
	}
	if settled := awaitTransition(t, store, transition.ID); settled.Phase != domain.SessionInterfaceTransitionCompleted {
		t.Fatalf("phase = %s, error = %s %s", settled.Phase, settled.ErrorCode, settled.ErrorDetail)
	}
	if accounts.boundTo("session-1") != "acct-b" {
		t.Fatal("binding did not move to acct-b")
	}
}

func awaitMoveStarted(t *testing.T, store *transitionStore, chat *transitionChat) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, active, _ := store.GetActiveSessionInterfaceTransition(context.Background(), "session-1"); active || len(chat.armed) > 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the move never started")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestAccountTransitionCancelledBehindAWakeDoesNotFenceTheChat(t *testing.T) {
	manager, store, _, chat, accounts, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	if err := manager.beginAgentResume(context.Background(), "session-1"); err != nil {
		t.Fatal(err)
	}
	accepted := make(chan error, 1)
	go func() {
		_, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
		accepted <- err
	}()
	awaitMoveStarted(t, store, chat)
	if err := manager.CancelInterfaceTransition(context.Background(), "session-1"); err != nil {
		t.Fatal(err)
	}
	manager.endAgentResume("session-1")
	select {
	case err := <-accepted:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the move never returned after the wake ended")
	}
	select {
	case <-chat.armed:
		t.Fatal("a cancelled move fenced the chat")
	default:
	}
	if accounts.boundTo("session-1") != "device-claude" {
		t.Fatal("a cancelled move changed the binding")
	}
}

func TestAccountTransitionFailsBeforeStoppingWhenTheWakeOutlastsTheWait(t *testing.T) {
	manager, store, _, chat, accounts, log := newAccountTransitionManager(t, domain.SessionModeChat)
	manager.killResumeWait = 50 * time.Millisecond
	if err := manager.beginAgentResume(context.Background(), "session-1"); err != nil {
		t.Fatal(err)
	}
	defer manager.endAgentResume("session-1")
	if _, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain); !errors.Is(err, ErrResumeInProgress) {
		t.Fatalf("err = %v, want ErrResumeInProgress", err)
	}
	if len(chat.armed) != 0 || len(*log) != 0 {
		t.Fatalf("armed = %d, controllers = %v, want the source untouched", len(chat.armed), *log)
	}
	if _, active, _ := store.GetActiveSessionInterfaceTransition(context.Background(), "session-1"); active {
		t.Fatal("the refused move still claims the session")
	}
	if accounts.boundTo("session-1") != "device-claude" {
		t.Fatal("the refused move changed the binding")
	}
}

// A chat that was never messaged has no native conversation to name, yet its
// session row still holds the reserved provider handle. The move must resume
// (replacing that unpersisted provider) rather than start fresh, which blanked
// the handle only in memory and failed the controller-owner fence.
func TestAccountTransitionMovesANeverMessagedChat(t *testing.T) {
	manager, store, _, chat, accounts, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	manager.agents = singleAgent{agent: emptyTransitionAgent{}}
	manager.browserCapabilities = fixedBrowserCapability("capability-1")
	withFreshChatHistory(manager, store)

	transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatal(err)
	}
	if transition.NativeConversationID != "" {
		t.Fatalf("native conversation = %q, want none for a never-messaged chat", transition.NativeConversationID)
	}
	settled := awaitTransition(t, store, transition.ID)
	if settled.Phase != domain.SessionInterfaceTransitionCompleted {
		t.Fatalf("phase = %s, error = %s %s", settled.Phase, settled.ErrorCode, settled.ErrorDetail)
	}
	if got := chat.start.Env["CLAUDE_CONFIG_DIR"]; got != "/accounts/b" {
		t.Fatalf("chat started with CLAUDE_CONFIG_DIR=%q, want /accounts/b", got)
	}
	if accounts.boundTo("session-1") != "acct-b" {
		t.Fatal("binding did not move to acct-b")
	}
}

// If the new account's agent fails to start, neither half happens: the old
// agent restarts on the old account and the binding never changed.
func TestAccountTransitionRollsBackToTheOldAccountWhenTheTargetFails(t *testing.T) {
	manager, store, runtime, _, accounts, log := newAccountTransitionManager(t, domain.SessionModeTUI)
	runtime.createErrSequence = []error{errors.New("claude exited: not logged in"), nil}

	transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatal(err)
	}
	settled := awaitTransition(t, store, transition.ID)
	if settled.Phase != domain.SessionInterfaceTransitionFailed || settled.ErrorCode != "TARGET_RESUME_FAILED" {
		t.Fatalf("transition = %s %s %s, want failed after rollback", settled.Phase, settled.ErrorCode, settled.ErrorDetail)
	}
	if got := accounts.boundTo("session-1"); got != "device-claude" {
		t.Fatalf("binding = %q, want unchanged device-claude", got)
	}
	if _, set := runtime.lastCfg.Env["CLAUDE_CONFIG_DIR"]; set {
		t.Fatalf("restored agent launched with %v, want the old account's environment", runtime.lastCfg.Env)
	}
	if runtime.created != 1 {
		t.Fatalf("created = %d, want only the restored source", runtime.created)
	}
	for _, entry := range *log {
		if entry == "bind:acct-b" {
			t.Fatalf("binding moved on a failed start: %v", *log)
		}
	}
}

// Everything that can fail without touching the conversation is checked while
// the old agent still runs, so a bad target never stops it.
func TestAccountTransitionPreflightFailureLeavesTheAgentRunning(t *testing.T) {
	manager, store, _, _, accounts, log := newAccountTransitionManager(t, domain.SessionModeTUI)
	accounts.validateErrs = []error{nil, ports.ErrAgentAccountSignedOut}

	transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatal(err)
	}
	settled := awaitTransition(t, store, transition.ID)
	if settled.Phase != domain.SessionInterfaceTransitionFailed {
		t.Fatalf("phase = %s, want failed", settled.Phase)
	}
	if len(*log) != 0 {
		t.Fatalf("controllers touched on a failed preflight: %v", *log)
	}
	if accounts.boundTo("session-1") != "device-claude" {
		t.Fatal("binding changed on a failed preflight")
	}
}

func TestAccountTransitionRefusesAnUnusableOrUnchangedAccountBeforeClaiming(t *testing.T) {
	manager, store, _, _, accounts, log := newAccountTransitionManager(t, domain.SessionModeTUI)

	if _, err := manager.StartAccountTransition(context.Background(), "session-1", "device-claude", domain.SessionInterfaceTransitionDrain); !errors.Is(err, ports.ErrAgentAccountUnchanged) {
		t.Fatalf("same account: err = %v, want ErrAgentAccountUnchanged", err)
	}
	accounts.validateErrs = []error{ports.ErrAgentAccountSignedOut}
	if _, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain); !errors.Is(err, ports.ErrAgentAccountSignedOut) {
		t.Fatalf("signed-out account: err = %v, want ErrAgentAccountSignedOut", err)
	}
	if _, active, _ := store.GetActiveSessionInterfaceTransition(context.Background(), "session-1"); active {
		t.Fatal("a refused move claimed the session")
	}
	if len(*log) != 0 {
		t.Fatalf("controllers touched: %v", *log)
	}
}

// An imported agy session resumes in the import's own folder whatever the
// account, so a move to a saved account in another folder is refused before
// the session is claimed. The computer's own login, which agy uses there, and
// an account whose folder is the import's stay targets.
func TestAccountTransitionRefusesMovingAnImportedAgySessionOutOfItsFolder(t *testing.T) {
	ctx := context.Background()
	manager, store, _, _, accounts, log := newAccountTransitionManager(t, domain.SessionModeTUI)
	accounts.homeKey = "GEMINI_HOME"
	accounts.homes["acct-import"] = "/imports/agy"
	rec := store.sessions["session-1"]
	rec.Harness = domain.HarnessAgy
	rec.Metadata.ProviderConversationID = "native-1"
	rec.Metadata.ImportSource = &domain.SessionImportSource{NativeID: "native-1", ConfigDir: "/imports/agy"}
	store.sessions[rec.ID] = rec

	if _, err := manager.StartAccountTransition(ctx, rec.ID, "acct-b", domain.SessionInterfaceTransitionDrain); !errors.Is(err, ports.ErrAgentAccountImportPinned) {
		t.Fatalf("move out of the import's folder: err = %v, want ErrAgentAccountImportPinned", err)
	}
	if _, active, _ := store.GetActiveSessionInterfaceTransition(ctx, rec.ID); active {
		t.Fatal("a refused move claimed the session")
	}
	if len(*log) != 0 {
		t.Fatalf("controllers touched: %v", *log)
	}
	for _, target := range []string{"device-claude", "acct-import"} {
		if err := manager.refuseImportPinnedMove(ctx, rec, target); err != nil {
			t.Fatalf("move to %s refused: %v", target, err)
		}
	}
	// A session that left the imported conversation launches in the account's
	// folder again, so it moves like any other.
	for _, conversation := range []string{"", "fresh-2"} {
		rec.Metadata.ProviderConversationID = conversation
		if err := manager.refuseImportPinnedMove(ctx, rec, "acct-b"); err != nil {
			t.Fatalf("conversation %q: move refused: %v", conversation, err)
		}
	}
}

// An imported agy launch runs in the import's folder, which holds no account's
// file sign-in: it signs in with the computer's own login, and the session
// records that login rather than the account it was bound to. Only a launch
// whose agent goes live records it; building the environment, as a check made
// while the session's agent still runs does, changes nothing, and a launch that
// fails first leaves the session on its account.
func TestImportedAgyLaunchRunsOnTheComputersLogin(t *testing.T) {
	ctx := context.Background()
	manager, store, _, _, accounts, _ := newAccountTransitionManager(t, domain.SessionModeTUI)
	accounts.homeKey = "GEMINI_HOME"
	rec := store.sessions["session-1"]
	rec.Harness = domain.HarnessAgy
	rec.Metadata.ProviderConversationID = "native-1"
	rec.Metadata.ImportSource = &domain.SessionImportSource{NativeID: "native-1", ConfigDir: "/imports/agy"}
	accounts.bound[rec.ID] = "acct-b"
	accountEnv := func() map[string]string {
		return map[string]string{"GEMINI_HOME": "/accounts/b", agy.FileTokenEnv: "true"}
	}
	launchEnv := func() map[string]string {
		env := accountEnv()
		manager.applyImportedConfigEnv(ctx, rec, env)
		return env
	}
	onComputersLogin := func(env map[string]string) bool {
		_, set := env[agy.FileTokenEnv]
		return !set && env["GEMINI_HOME"] == "/imports/agy"
	}

	// A check's environment: the import's folder, the record and the account's
	// sign-in left as they are.
	if env := launchEnv(); env["GEMINI_HOME"] != "/imports/agy" || env[agy.FileTokenEnv] != "true" {
		t.Fatalf("check env = %v, want the import's folder with the account's sign-in", env)
	}
	if got := accounts.boundTo(rec.ID); got != "acct-b" {
		t.Fatalf("building an environment changed the binding to %q", got)
	}

	// An account move owns the override and the binding while it runs, and
	// commits its own target.
	manager.setAccountOverride(rec.ID, "device-agy")
	commit, release := manager.beginImportedComputerLogin(ctx, rec)
	commit(ctx)
	release()
	if got := manager.accountOverride(rec.ID); got != "device-agy" {
		t.Fatalf("a launch inside an account move changed its override to %q", got)
	}
	manager.clearAccountOverride(rec.ID)
	if got := accounts.boundTo(rec.ID); got != "acct-b" {
		t.Fatalf("a launch inside an account move changed the binding to %q", got)
	}

	// A launch that fails before its agent is live runs its environment on the
	// computer's login but leaves the session on its account.
	_, release = manager.beginImportedComputerLogin(ctx, rec)
	if got := manager.accountOverride(rec.ID); got != "device-agy" {
		t.Fatalf("launch override = %q, want the computer's own login", got)
	}
	if env := launchEnv(); !onComputersLogin(env) {
		t.Fatalf("launch env = %v, want the import's folder on the computer's login", env)
	}
	release()
	if got, override := accounts.boundTo(rec.ID), manager.accountOverride(rec.ID); got != "acct-b" || override != "" {
		t.Fatalf("after a failed launch: binding = %q, override = %q, want acct-b and none", got, override)
	}

	// A binding that cannot change once the agent is live is left to the next
	// launch; the override still ends.
	accounts.bindErr = errors.New("store unavailable")
	commit, release = manager.beginImportedComputerLogin(ctx, rec)
	commit(ctx)
	release()
	if got, override := accounts.boundTo(rec.ID), manager.accountOverride(rec.ID); got != "acct-b" || override != "" {
		t.Fatalf("after a failed record: binding = %q, override = %q, want acct-b and none", got, override)
	}

	// A launch whose agent goes live records the computer's login.
	accounts.bindErr = nil
	commit, release = manager.beginImportedComputerLogin(ctx, rec)
	commit(ctx)
	release()
	if got, override := accounts.boundTo(rec.ID), manager.accountOverride(rec.ID); got != "device-agy" || override != "" {
		t.Fatalf("after a live launch: binding = %q, override = %q, want device-agy and none", got, override)
	}
	if env := launchEnv(); !onComputersLogin(env) {
		t.Fatalf("next launch env = %v, want the import's folder on the computer's login", env)
	}
}

// A bind failure after the target is live is still before the commit point:
// the target stops and the old account's agent comes back.
func TestAccountTransitionRollsBackWhenTheCommitFails(t *testing.T) {
	manager, store, runtime, _, accounts, log := newAccountTransitionManager(t, domain.SessionModeTUI)
	accounts.bindErr = errors.New("database is locked")

	transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatal(err)
	}
	settled := awaitTransition(t, store, transition.ID)
	if settled.Phase != domain.SessionInterfaceTransitionFailed || settled.ErrorCode != "ACCOUNT_BIND_FAILED" {
		t.Fatalf("transition = %s %s, want failed bind", settled.Phase, settled.ErrorCode)
	}
	if accounts.boundTo("session-1") != "device-claude" {
		t.Fatal("binding changed")
	}
	if _, set := runtime.lastCfg.Env["CLAUDE_CONFIG_DIR"]; set {
		t.Fatalf("restored agent launched with %v, want the old account's environment", runtime.lastCfg.Env)
	}
	want := "[stop:tui:runtime-1 start:tui stop:tui:h1 stop:tui:runtime-1 start:tui]"
	if got := fmt.Sprint(*log); got != want {
		t.Fatalf("order = %s, want %s", got, want)
	}
}

// A daemon exit after the target may have started but before the commit leaves
// nothing running on an account the session does not name.
func TestAccountTransitionRecoveryStopsAnUncommittedTarget(t *testing.T) {
	manager, store, _, _, accounts, log := newAccountTransitionManager(t, domain.SessionModeTUI)
	now := time.Now()
	if _, _, err := store.CreateSessionInterfaceTransition(context.Background(), domain.SessionInterfaceTransition{
		ID: "move-1", SessionID: "session-1", SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeTUI,
		Policy: domain.SessionInterfaceTransitionDrain, HistoryPolicy: domain.SessionInterfaceTransitionHistoryStrict,
		Phase: domain.SessionInterfaceTransitionTargetStarting, NativeConversationID: "native-1",
		SourceAccountID: "device-claude", TargetAccountID: "acct-b", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}

	recovered, err := manager.recoverInterruptedInterfaceTransitions(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(recovered) != 1 || recovered[0].Phase != domain.SessionInterfaceTransitionRecovery || recovered[0].ErrorCode != "DAEMON_RESTARTED" {
		t.Fatalf("recovered = %+v", recovered)
	}
	if got := fmt.Sprint(*log); got != "[stop:tui:runtime-1]" {
		t.Fatalf("recovery controllers = %s, want the possibly-started target stopped", got)
	}
	if accounts.boundTo("session-1") != "device-claude" {
		t.Fatal("recovery moved the binding")
	}
}

// A daemon exit after the binding committed but before the transition row
// moved on leaves the target as the session's agent: recovery keeps it.
func TestAccountTransitionRecoveryKeepsACommittedTarget(t *testing.T) {
	manager, store, _, _, accounts, log := newAccountTransitionManager(t, domain.SessionModeTUI)
	accounts.bound["session-1"] = "acct-b"
	now := time.Now()
	if _, _, err := store.CreateSessionInterfaceTransition(context.Background(), domain.SessionInterfaceTransition{
		ID: "move-1", SessionID: "session-1", SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeTUI,
		Policy: domain.SessionInterfaceTransitionDrain, HistoryPolicy: domain.SessionInterfaceTransitionHistoryStrict,
		Phase: domain.SessionInterfaceTransitionTargetStarting, NativeConversationID: "native-1",
		SourceAccountID: "device-claude", TargetAccountID: "acct-b", CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}

	recovered, err := manager.recoverInterruptedInterfaceTransitions(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(recovered) != 1 || recovered[0].Phase != domain.SessionInterfaceTransitionRecovery ||
		!strings.Contains(recovered[0].ErrorDetail, "stays on its new account") {
		t.Fatalf("recovered = %+v", recovered)
	}
	if len(*log) != 0 {
		t.Fatalf("recovery touched the committed agent: %v", *log)
	}
	if accounts.boundTo("session-1") != "acct-b" {
		t.Fatal("recovery moved the binding")
	}
}

// The preflight resolves the target account's env while the source agent still
// runs. A restart of that agent meanwhile must keep the session's own account.
func TestAccountPreflightEnvLeavesOtherLaunchesOnTheBoundAccount(t *testing.T) {
	manager, store, _, _, accounts, _ := newAccountTransitionManager(t, domain.SessionModeTUI)
	rec, _, err := store.GetSession(context.Background(), "session-1")
	if err != nil {
		t.Fatal(err)
	}
	var concurrent map[string]string
	accounts.onLaunchWith = func() {
		concurrent = manager.runtimeEnv(rec.ID, rec.ProjectID, rec.IssueID, nil)
	}

	env, err := manager.runtimeEnvOnAccount(rec, nil, "acct-b")
	if err != nil {
		t.Fatal(err)
	}
	if env["CLAUDE_CONFIG_DIR"] != "/accounts/b" {
		t.Fatalf("preflight env = %v, want the target account's folder", env)
	}
	if _, set := concurrent["CLAUDE_CONFIG_DIR"]; set {
		t.Fatalf("a launch during the preflight got %v, want the bound account's environment", concurrent)
	}
}

func TestAccountPreflightKeepsConfiguredCodexSQLiteHome(t *testing.T) {
	manager, store, _, _, accounts, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	record, _, err := store.GetSession(context.Background(), "session-1")
	if err != nil {
		t.Fatal(err)
	}
	record.Harness = domain.HarnessCodex
	accounts.homeKey = "CODEX_SQLITE_HOME"
	projectSQLiteHome := t.TempDir()
	env, err := manager.runtimeEnvOnAccount(record, map[string]string{"CODEX_SQLITE_HOME": projectSQLiteHome}, "acct-b")
	if err != nil {
		t.Fatal(err)
	}
	if got := env["CODEX_SQLITE_HOME"]; got != projectSQLiteHome {
		t.Fatalf("CODEX_SQLITE_HOME = %q, want project directory %q", got, projectSQLiteHome)
	}
}

// TestAccountMoveFailuresSpeakOfTheAccount pins the wording an account move
// shows: never "interface", and never an action the account switch hides.
func TestAccountMoveFailuresSpeakOfTheAccount(t *testing.T) {
	move := domain.SessionInterfaceTransition{SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeTUI, TargetAccountID: "acct-b"}
	for _, code := range []string{"DRAIN_QUIESCENCE_UNVERIFIED", "DRAIN_DECISION_PENDING", "TRANSITION_CANCELLED", "SESSION_CHANGED"} {
		got := transitionDetail(move, code, "The source interface was left untouched; choose Cancel request and switch")
		if strings.Contains(got, "interface") || strings.Contains(got, "Cancel request") || !strings.Contains(got, "account") {
			t.Fatalf("%s: %q", code, got)
		}
	}
	modeSwitch := domain.SessionInterfaceTransition{SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat}
	if got := transitionDetail(modeSwitch, "TRANSITION_CANCELLED", "The interface switch was cancelled."); got != "The interface switch was cancelled." {
		t.Fatalf("interface switch detail changed: %q", got)
	}
}

// Removing an account first stops the agents that run on it, and only those.
// Their sessions stay, with the agent exited, so each can continue elsewhere.
func TestExitAgentsOnAccountStopsOnlyThatAccountsRunningAgents(t *testing.T) {
	m, st, runtime, _ := newManager()
	session := func(id string, state domain.ActivityState) domain.SessionRecord {
		return domain.SessionRecord{
			ID: domain.SessionID(id), ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
			Activity: domain.Activity{State: state},
			Metadata: domain.SessionMetadata{
				WorkspacePath: "/ws/" + id, RuntimeHandleID: "pane-" + id, RuntimeLaunchID: "launch-" + id, AgentSessionID: "native-" + id,
			},
		}
	}
	st.sessions["mer-1"] = session("mer-1", domain.ActivityIdle)
	st.sessions["mer-2"] = session("mer-2", domain.ActivityIdle)
	st.sessions["mer-3"] = session("mer-3", domain.ActivityExited)
	runtime.aliveByHandle = map[string]bool{"pane-mer-1": true, "pane-mer-2": true}
	var log []string
	accounts := newTransitionAccounts(&log)
	accounts.bound = map[domain.SessionID]string{"mer-1": "acct-b", "mer-2": "device-claude", "mer-3": "acct-b"}
	m.SetAgentAccounts(accounts)

	if err := m.ExitAgentsOnAccount(ctx, "acct-b"); err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(runtime.destroyedIDs) != "[pane-mer-1]" {
		t.Fatalf("stopped = %v, want only the running agent on the account", runtime.destroyedIDs)
	}
	if got := st.sessions["mer-1"]; got.IsTerminated || got.Activity.State != domain.ActivityExited {
		t.Fatalf("mer-1 = %+v, want its agent exited and the session kept", got)
	}
	if got := st.sessions["mer-2"]; got.Activity.State != domain.ActivityIdle {
		t.Fatalf("mer-2 on another account changed: %+v", got.Activity)
	}
}

// An agent stopped by an account's removal continues on the account picked in
// its session: the move finds nothing to drain and starts it there.
func TestAccountTransitionContinuesAnExitedAgentOnTheNewAccount(t *testing.T) {
	for _, mode := range []domain.SessionMode{domain.SessionModeTUI, domain.SessionModeChat} {
		t.Run(string(mode), func(t *testing.T) {
			manager, store, runtime, chat, accounts, _ := newAccountTransitionManager(t, mode)
			rec := store.sessions["session-1"]
			rec.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: time.Now()}
			store.sessions["session-1"] = rec

			transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
			if err != nil {
				t.Fatal(err)
			}
			settled := awaitTransition(t, store, transition.ID)
			if settled.Phase != domain.SessionInterfaceTransitionCompleted {
				t.Fatalf("phase = %s, error = %s %s", settled.Phase, settled.ErrorCode, settled.ErrorDetail)
			}
			env := runtime.lastCfg.Env
			if mode == domain.SessionModeChat {
				env = chat.start.Env
			}
			if env["CLAUDE_CONFIG_DIR"] != "/accounts/b" {
				t.Fatalf("agent started with %v, want the new account", env)
			}
			if accounts.boundTo("session-1") != "acct-b" {
				t.Fatal("binding did not move")
			}
		})
	}
}

type usageLimitedChat struct {
	*transitionChat
	manager   *Manager
	sourceErr error
	targetErr error
	target    string
	moves     int
	open      bool
	live      bool
	moving    func()
}

func (c *usageLimitedChat) HasLiveChatController(domain.SessionID) bool { return c.live }

func (c *usageLimitedChat) HasChatView(domain.SessionID) bool { return c.open }

func (c *usageLimitedChat) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	c.open = false
	c.startErr = c.sourceErr
	if cfg.Env["CLAUDE_CONFIG_DIR"] == "/accounts/b" {
		c.startErr = c.targetErr
	}
	started, err := c.transitionChat.StartChat(ctx, cfg)
	c.live = err == nil
	return started, err
}

func (c *usageLimitedChat) MoveUsageLimitedSession(ctx context.Context, id domain.SessionID) bool {
	c.moves++
	_, err := c.manager.StartAccountTransition(ctx, id, c.target, domain.SessionInterfaceTransitionDrain)
	c.moving()
	return err == nil
}

func TestUsageLimitedResumeWaitsForTheAccountMove(t *testing.T) {
	limited := fmt.Errorf("%w: configure ACP session: %w", ports.ErrChatResumeFailed, ports.ErrChatUsageLimited)
	for _, tc := range []struct {
		name      string
		sourceErr error
		targetErr error
		target    string
		closed    bool
		want      error
		bound     string
		moves     int
	}{
		{"resumes on the other account", limited, nil, "acct-b", false, nil, "acct-b", 1},
		{"no account to move to", limited, nil, "device-claude", false, ports.ErrChatUsageLimited, "device-claude", 1},
		{"nobody has it open", limited, nil, "acct-b", true, ports.ErrChatUsageLimited, "device-claude", 0},
		{"the other account refuses too", limited, limited, "acct-b", false, ports.ErrChatUsageLimited, "device-claude", 1},
		{"other failures stay", ports.ErrChatResumeFailed, nil, "acct-b", false, ports.ErrChatResumeFailed, "device-claude", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			manager, store, _, base, accounts, _ := newAccountTransitionManager(t, domain.SessionModeChat)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			chat := &usageLimitedChat{transitionChat: base, manager: manager, sourceErr: tc.sourceErr, targetErr: tc.targetErr, target: tc.target, open: !tc.closed, moving: cancel}
			manager.chat = chat
			rec := store.sessions["session-1"]
			rec.Activity = domain.Activity{State: domain.ActivityExited, LastActivityAt: time.Now()}
			store.sessions["session-1"] = rec

			result, err := manager.ResumeAgentWithMode(ctx, "session-1")
			if !errors.Is(err, tc.want) {
				t.Fatalf("resume error = %v, want %v", err, tc.want)
			}
			if tc.want == nil && (result.Session.ID != "session-1" || result.Mode != RestoreModeNative || !chat.live) {
				t.Fatalf("resume result = %+v, live = %v", result, chat.live)
			}
			if got := accounts.boundTo("session-1"); got != tc.bound {
				t.Fatalf("binding = %q, want %q", got, tc.bound)
			}
			if chat.moves != tc.moves {
				t.Fatalf("move attempts = %d, want %d", chat.moves, tc.moves)
			}
		})
	}
}

// A move that stops the turn tells the chat that the switch ended it, so the
// conversation shows the switch rather than a failed turn. A drain lets the
// turn finish, so there is nothing to explain.
func TestAccountTransitionThatStopsTheTurnMarksTheSwitchInChat(t *testing.T) {
	for _, tc := range []struct {
		policy domain.SessionInterfaceTransitionPolicy
		want   string
	}{
		{domain.SessionInterfaceTransitionInterrupt, "[acct-b]"},
		{domain.SessionInterfaceTransitionDrain, "[]"},
	} {
		t.Run(string(tc.policy), func(t *testing.T) {
			manager, store, _, chat, _, _ := newAccountTransitionManager(t, domain.SessionModeChat)
			transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", tc.policy)
			if err != nil {
				t.Fatal(err)
			}
			if settled := awaitTransition(t, store, transition.ID); settled.Phase != domain.SessionInterfaceTransitionCompleted {
				t.Fatalf("phase = %s %s", settled.Phase, settled.ErrorDetail)
			}
			if got := fmt.Sprint(chat.switchMarks); got != tc.want {
				t.Fatalf("switch marks = %s, want %s", got, tc.want)
			}
		})
	}
}

// A terminal move keeps its mode, so the reaper probes the session all through
// it and finds the old terminal dead while the new one starts. The move must
// fence it, or the session is ended (and its containers reaped) mid-move.
func TestAccountTransitionFencesTheReaperWhileTheTargetStarts(t *testing.T) {
	manager, store, runtime, _, _, _ := newAccountTransitionManager(t, domain.SessionModeTUI)
	fenced := false
	runtime.onCreate = func() { fenced = manager.SessionMutationInProgress("session-1") }

	transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatal(err)
	}
	if settled := awaitTransition(t, store, transition.ID); settled.Phase != domain.SessionInterfaceTransitionCompleted {
		t.Fatalf("phase = %s %s", settled.Phase, settled.ErrorDetail)
	}
	if !fenced {
		t.Fatal("the reaper was not fenced while the target terminal started")
	}
	deadline := time.Now().Add(2 * time.Second)
	for manager.SessionMutationInProgress("session-1") {
		if time.Now().After(deadline) {
			t.Fatal("the fence outlived the move")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// A resume already underway read the account's folder while the session still
// reads as exited. Removing the account then refuses instead of deleting the
// folder under it.
func TestExitAgentsOnAccountRefusesWhileAResumeIsStarting(t *testing.T) {
	m, st, _, _ := newManager()
	st.sessions["mer-1"] = domain.SessionRecord{
		ID: "mer-1", ProjectID: "mer", Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Activity: domain.Activity{State: domain.ActivityExited},
		Metadata: domain.SessionMetadata{RuntimeHandleID: "pane-mer-1", RuntimeLaunchID: "launch-1"},
	}
	var log []string
	accounts := newTransitionAccounts(&log)
	accounts.bound = map[domain.SessionID]string{"mer-1": "acct-b"}
	m.SetAgentAccounts(accounts)
	if err := m.beginAgentResume(ctx, "mer-1"); err != nil {
		t.Fatal(err)
	}

	if err := m.ExitAgentsOnAccount(ctx, "acct-b"); err == nil {
		t.Fatal("removal went ahead while a resume on the account was starting")
	}
	m.endAgentResume("mer-1")
	if err := m.ExitAgentsOnAccount(ctx, "acct-b"); err != nil {
		t.Fatalf("an exited session with nothing starting: %v", err)
	}
}

type slowMacChat struct {
	*transitionChat
	budgets []time.Duration
}

func (c *slowMacChat) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	deadline, _ := ctx.Deadline()
	c.budgets = append(c.budgets, time.Until(deadline))
	c.startErr = nil
	if cfg.Env["CLAUDE_CONFIG_DIR"] == "/accounts/b" {
		c.startErr = errors.New("history load timed out")
	}
	return c.transitionChat.StartChat(ctx, cfg)
}

func TestAccountTransitionGivesEachChatStartRoomForASlowHistoryLoad(t *testing.T) {
	manager, store, _, base, _, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	chat := &slowMacChat{transitionChat: base}
	manager.chat = chat

	transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatal(err)
	}
	settled := awaitTransition(t, store, transition.ID)
	if settled.Phase != domain.SessionInterfaceTransitionFailed {
		t.Fatalf("transition = %s %s %s, want failed after rollback", settled.Phase, settled.ErrorCode, settled.ErrorDetail)
	}
	if len(chat.budgets) != 2 {
		t.Fatalf("chat starts = %d, want the target and the restored source", len(chat.budgets))
	}
	for i, budget := range chat.budgets {
		if budget < ports.ChatStartLimit-time.Second {
			t.Fatalf("chat start %d had %s, want the full %s", i, budget.Round(time.Second), ports.ChatStartLimit)
		}
	}
}

func TestAccountTransitionKeepsTheStepLimitForTerminalStarts(t *testing.T) {
	manager, store, runtime, _, _, _ := newAccountTransitionManager(t, domain.SessionModeTUI)
	runtime.createErrSequence = []error{errors.New("claude exited: not logged in"), nil}

	transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatal(err)
	}
	awaitTransition(t, store, transition.ID)
	if len(runtime.budgets) != 2 {
		t.Fatalf("terminal starts = %d, want the target and the restored source", len(runtime.budgets))
	}
	for i, budget := range runtime.budgets {
		if budget > interfaceTransitionStepLimit {
			t.Fatalf("terminal start %d had %s, want at most %s", i, budget.Round(time.Second), interfaceTransitionStepLimit)
		}
	}
}

type fakeHistoryAccounts struct {
	*transitionAccounts
	prepared       map[domain.SessionID]string
	lastHistoryDir string
	historyErr     error
}

func (a *fakeHistoryAccounts) IsSavedClaudeAccount(_ context.Context, id domain.SessionID) (bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.homes[a.bound[id]] != "", nil
}

func (a *fakeHistoryAccounts) PrepareClaudeHistory(_ context.Context, id domain.SessionID, dir string) error {
	a.prepared[id] = dir
	return nil
}

func (a *fakeHistoryAccounts) SessionLaunchEnvForHistory(ctx context.Context, id domain.SessionID, h domain.AgentHarness, dir string) (map[string]string, error) {
	a.lastHistoryDir = dir
	if a.historyErr != nil {
		return map[string]string{}, a.historyErr
	}
	return a.SessionLaunchEnv(ctx, id, h)
}

func (a *fakeHistoryAccounts) SessionLaunchEnvWithForHistory(ctx context.Context, id domain.SessionID, h domain.AgentHarness, accountID, _ string) (map[string]string, error) {
	return a.SessionLaunchEnvWith(ctx, id, h, accountID)
}

func TestAssignClaudeHistoryDirAndRefuseDeviceMove(t *testing.T) {
	manager, store, _, _, _, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	ctx := context.Background()
	historyRoot := filepath.Join(t.TempDir(), "claude-history")
	base := manager.agentAccounts.(*transitionAccounts)
	accounts := &fakeHistoryAccounts{transitionAccounts: base, prepared: map[domain.SessionID]string{}}
	manager.agentAccounts = accounts
	manager.SetClaudeHistory(historyRoot, func(context.Context) bool { return true }, nil)

	deviceRec := domain.SessionRecord{ID: "dev-1", Harness: domain.HarnessClaudeCode}
	base.bound["dev-1"] = "device-claude"
	if err := manager.assignClaudeHistoryDir(ctx, &deviceRec, ""); err != nil || deviceRec.Metadata.ClaudeHistoryDir != "" {
		t.Fatalf("device login isolated: dir=%q err=%v", deviceRec.Metadata.ClaudeHistoryDir, err)
	}

	importedRec := domain.SessionRecord{ID: "imp-1", Harness: domain.HarnessClaudeCode, Metadata: domain.SessionMetadata{ImportSource: &domain.SessionImportSource{}}}
	base.bound["imp-1"] = "acct-b"
	if err := manager.assignClaudeHistoryDir(ctx, &importedRec, ""); err != nil || importedRec.Metadata.ClaudeHistoryDir != "" {
		t.Fatalf("imported chat isolated: dir=%q err=%v", importedRec.Metadata.ClaudeHistoryDir, err)
	}

	savedRec := domain.SessionRecord{ID: "saved-1", Harness: domain.HarnessClaudeCode}
	base.bound["saved-1"] = "acct-b"
	if err := manager.assignClaudeHistoryDir(ctx, &savedRec, ""); err != nil || savedRec.Metadata.ClaudeHistoryDir != historyRoot || accounts.prepared["saved-1"] != historyRoot {
		t.Fatalf("saved account not isolated: dir=%q prepared=%q err=%v", savedRec.Metadata.ClaudeHistoryDir, accounts.prepared["saved-1"], err)
	}

	savedRec.ProjectID = "proj-1"
	savedRec.Metadata.WorkspacePath = t.TempDir()
	savedRec.Mode = domain.SessionModeChat
	created, err := store.CreateSession(ctx, savedRec)
	if err != nil {
		t.Fatal(err)
	}
	manager.SetClaudeHistory(historyRoot, func(context.Context) bool { return false }, nil)
	forkRec := domain.SessionRecord{ID: "fork-1", Harness: domain.HarnessClaudeCode}
	base.bound["fork-1"] = "acct-b"
	if err := manager.assignClaudeHistoryDir(ctx, &forkRec, created.ID); err != nil || forkRec.Metadata.ClaudeHistoryDir != historyRoot {
		t.Fatalf("fork did not inherit history dir: dir=%q err=%v", forkRec.Metadata.ClaudeHistoryDir, err)
	}
	deviceForkRec := domain.SessionRecord{ID: "fork-dev", Harness: domain.HarnessClaudeCode}
	base.bound["fork-dev"] = "device-claude"
	if err := manager.assignClaudeHistoryDir(ctx, &deviceForkRec, created.ID); !errors.Is(err, ErrNativeConversationMissing) || deviceForkRec.Metadata.ClaudeHistoryDir != "" {
		t.Fatalf("device fork of isolated session: dir=%q err=%v, want ErrNativeConversationMissing", deviceForkRec.Metadata.ClaudeHistoryDir, err)
	}

	err = manager.preflightAccountTarget(ctx, created, domain.SessionInterfaceTransition{TargetAccountID: "device-claude"})
	if !errors.Is(err, ports.ErrAgentAccountSavedRequired) || !errors.Is(err, ports.ErrAgentAccountUnshared) {
		t.Fatalf("move isolated session to device account err = %v, want ErrAgentAccountSavedRequired and ErrAgentAccountUnshared", err)
	}
	store.projects["proj-1"] = domain.ProjectRecord{
		ID: "proj-1",
		Config: domain.ProjectConfig{
			Env: map[string]string{"CLAUDE_CONFIG_DIR": "/project/override"},
		},
	}
	err = manager.preflightAccountTarget(ctx, created, domain.SessionInterfaceTransition{TargetAccountID: "device-claude"})
	if !errors.Is(err, ports.ErrAgentAccountSavedRequired) || !errors.Is(err, ports.ErrAgentAccountUnshared) {
		t.Fatalf("move isolated session to device account with project CLAUDE_CONFIG_DIR err = %v, want ErrAgentAccountSavedRequired and ErrAgentAccountUnshared", err)
	}

	accounts.historyErr = ports.ErrAgentAccountUnshared
	if env, envErr := manager.runtimeEnvForHarness(created.ID, created.ProjectID, "", nil, domain.HarnessClaudeCode); env != nil || !errors.Is(envErr, ports.ErrAgentAccountUnshared) {
		t.Fatalf("isolated session with ErrAgentAccountUnshared = (%v, %v), want (nil, ErrAgentAccountUnshared)", env, envErr)
	}
	accounts.historyErr = ports.ErrAgentAccountUnknown
	if env, envErr := manager.runtimeEnvForHarness(created.ID, created.ProjectID, "", nil, domain.HarnessClaudeCode); env != nil || !errors.Is(envErr, ports.ErrAgentAccountUnknown) {
		t.Fatalf("isolated session with ErrAgentAccountUnknown = (%v, %v), want (nil, ErrAgentAccountUnknown)", env, envErr)
	}
	accounts.historyErr = nil
	lookupErr := errors.New("sqlite busy")
	origStore := manager.store
	manager.store = &failingGetSessionStore{Store: origStore, err: lookupErr}
	if env, envErr := manager.runtimeEnvForHarness(created.ID, created.ProjectID, "", nil, domain.HarnessClaudeCode); env != nil || !errors.Is(envErr, lookupErr) {
		t.Fatalf("history lookup error = (%v, %v), want (nil, %v)", env, envErr, lookupErr)
	}
	manager.store = origStore
}

func TestAccountTransitionSwitchesStoppedIsolatedChatAfterAccountRemoval(t *testing.T) {
	manager, store, _, chat, base, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	ctx := context.Background()
	historyRoot := filepath.Join(t.TempDir(), "claude-history")
	rec := store.sessions["session-1"]
	rec.Metadata.ClaudeHistoryDir = historyRoot
	rec.Activity.State = domain.ActivityExited
	store.sessions["session-1"] = rec
	accounts := &fakeHistoryAccounts{
		transitionAccounts: base,
		prepared:           map[domain.SessionID]string{},
		historyErr:         fmt.Errorf("%w: %w", ports.ErrAgentAccountUnshared, ports.ErrAgentAccountSavedRequired),
	}
	manager.agentAccounts = accounts
	manager.SetClaudeHistory(historyRoot, func(context.Context) bool { return true }, nil)

	transition, err := manager.StartAccountTransition(ctx, "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatalf("StartAccountTransition on stranded isolated chat failed: %v", err)
	}
	settled := awaitTransition(t, store, transition.ID)
	if settled.Phase != domain.SessionInterfaceTransitionCompleted {
		t.Fatalf("phase = %s, error = %s %s", settled.Phase, settled.ErrorCode, settled.ErrorDetail)
	}
	if got := chat.start.Env["CLAUDE_CONFIG_DIR"]; got != "/accounts/b" {
		t.Fatalf("chat started with CLAUDE_CONFIG_DIR=%q, want /accounts/b", got)
	}
	if got := base.boundTo("session-1"); got != "acct-b" {
		t.Fatalf("binding = %q, want acct-b", got)
	}
	if _, err := manager.StartAccountTransition(ctx, "session-1", "device-claude", domain.SessionInterfaceTransitionDrain); !errors.Is(err, ports.ErrAgentAccountSavedRequired) {
		t.Fatalf("move isolated session to device account err = %v, want ErrAgentAccountSavedRequired", err)
	}
}

type historyDirTransitionStore struct {
	*transitionStore
}

func (s *historyDirTransitionStore) SetSessionClaudeHistoryDir(_ context.Context, id domain.SessionID, dir string, now time.Time) (bool, error) {
	rec, ok := s.sessions[id]
	if !ok {
		return false, nil
	}
	rec.Metadata.ClaudeHistoryDir = dir
	rec.UpdatedAt = now
	s.sessions[id] = rec
	return true, nil
}

func TestSwitchFromCodexToClaudeAssignsIsolatedHistory(t *testing.T) {
	manager, store, _, _, base, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	manager.store = &historyDirTransitionStore{transitionStore: store}
	ctx := context.Background()
	historyRoot := filepath.Join(t.TempDir(), "claude-history")
	rec := store.sessions["session-1"]
	rec.Harness = domain.HarnessCodex
	rec.ProjectID = "proj-1"
	rec.Metadata.ClaudeHistoryDir = ""
	store.sessions["session-1"] = rec
	store.projects["proj-1"] = domain.ProjectRecord{ID: "proj-1", Config: domain.ProjectConfig{}}
	base.bound["session-1"] = "acct-b"
	accounts := &fakeHistoryAccounts{transitionAccounts: base, prepared: map[domain.SessionID]string{}}
	manager.agentAccounts = accounts
	manager.SetClaudeHistory(historyRoot, func(context.Context) bool { return true }, nil)

	env, err := manager.PrepareChatEnvForHarness(ctx, "session-1", domain.HarnessClaudeCode, rec.ControllerOwner())
	if err != nil {
		t.Fatalf("PrepareChatEnvForHarness: %v", err)
	}
	if store.sessions["session-1"].Metadata.ClaudeHistoryDir != historyRoot || accounts.prepared["session-1"] != historyRoot || accounts.lastHistoryDir != historyRoot {
		t.Fatalf("switched session history dir=%q prepared=%q launchHistory=%q, want %q", store.sessions["session-1"].Metadata.ClaudeHistoryDir, accounts.prepared["session-1"], accounts.lastHistoryDir, historyRoot)
	}
	if env["CLAUDE_CONFIG_DIR"] != "/accounts/b" {
		t.Fatalf("CLAUDE_CONFIG_DIR = %q, want /accounts/b", env["CLAUDE_CONFIG_DIR"])
	}
}

type failingGetSessionStore struct {
	Store
	err error
}

func (s *failingGetSessionStore) GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error) {
	return domain.SessionRecord{}, false, s.err
}

type limitedQueueChat struct {
	*transitionChat
	mu      sync.Mutex
	limited bool
	stopped bool
	// readErr fails the reads of the limit; resumeErr fails a resume.
	readErr, resumeErr error
	drainErrs          []error
	drainTries         int
	resumed            []string
	since              []time.Time
	drained            []bool
}

func (c *limitedQueueChat) set(change func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	change()
}

func (c *limitedQueueChat) HasLiveChatController(domain.SessionID) bool { return !c.stopped }

func (c *limitedQueueChat) QueueWaitsForResume(_ context.Context, _ domain.SessionID, since time.Time) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.since = append(c.since, since)
	return c.limited && c.readErr == nil, c.readErr
}

func (c *limitedQueueChat) UsageLimitedTurnID(context.Context, domain.SessionID) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.limited {
		return "", errNothingLimited
	}
	return "turn-limited", nil
}

func (c *limitedQueueChat) ResumePending(_ context.Context, _ domain.SessionID, turnID string) (bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.limited && c.readErr == nil && turnID == "turn-limited", c.readErr
}

func (c *limitedQueueChat) DrainChatQueue(context.Context, domain.SessionID) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.drained = append(c.drained, c.limited)
	return nil
}

func (c *limitedQueueChat) DrainChatQueueOnAccount(ctx context.Context, id domain.SessionID, _ string) error {
	var err error
	c.set(func() {
		c.drainTries++
		if len(c.drainErrs) > 0 {
			err, c.drainErrs = c.drainErrs[0], c.drainErrs[1:]
		}
	})
	if err != nil {
		return err
	}
	return c.DrainChatQueue(ctx, id)
}

func (c *limitedQueueChat) ResumeUsageLimitedTurn(_ context.Context, _ domain.SessionID, turnID, accountID string, harness domain.AgentHarness) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.resumed = append(c.resumed, turnID+" on "+accountID+" as "+string(harness))
	if c.resumeErr != nil {
		return c.resumeErr
	}
	c.limited = false
	return nil
}

var errNothingLimited = errors.New("no request waits at a usage limit")

// drains lists each delivery, true for one that did not wait for the resume.
func (c *limitedQueueChat) drains() []bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.drained)
}

func TestAccountTransitionDeliversTheQueueAfterTheResume(t *testing.T) {
	grace := accountMoveResumeGrace
	t.Cleanup(func() { accountMoveResumeGrace = grace })
	for _, tc := range []struct {
		name          string
		resumeFollows bool
		resumes       bool
		failStart     bool
		grace         time.Duration
		want          []bool
	}{
		{name: "after the resume", resumeFollows: true, resumes: true, grace: time.Minute, want: []bool{false}},
		{name: "after the daemon's resume when the caller is gone", resumeFollows: true, grace: 300 * time.Millisecond, want: []bool{false}},
		{name: "at once without a resume", grace: time.Minute, want: []bool{true}},
		{name: "not on the old account after a failed move", failStart: true, grace: time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			accountMoveResumeGrace = tc.grace
			manager, store, _, inner, _, _ := newAccountTransitionManager(t, domain.SessionModeChat)
			chat := &limitedQueueChat{transitionChat: inner, limited: true}
			manager.chat = chat
			if tc.failStart {
				manager.chat = &usageLimitedQueueChat{limitedQueueChat: chat}
			}
			start := func() (domain.SessionInterfaceTransition, error) {
				if tc.resumeFollows {
					return manager.StartAccountTransitionToResume(context.Background(), "session-1", "acct-b")
				}
				return manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
			}
			transition, err := start()
			if err != nil {
				t.Fatal(err)
			}
			settled := awaitTransition(t, store, transition.ID)
			if (settled.Phase == domain.SessionInterfaceTransitionFailed) != tc.failStart {
				t.Fatalf("phase = %s %s", settled.Phase, settled.ErrorDetail)
			}
			if tc.resumes {
				time.Sleep(2 * interfaceTransitionPoll)
				if got := chat.drains(); len(got) != 0 {
					t.Fatalf("the queue was delivered before the resume: %v", got)
				}
				chat.mu.Lock()
				chat.limited = false
				chat.mu.Unlock()
			}
			deadline := time.Now().Add(3 * time.Second)
			for len(chat.drains()) < len(tc.want) && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			time.Sleep(50 * time.Millisecond)
			if got := chat.drains(); !slices.Equal(got, tc.want) {
				t.Fatalf("deliveries = %v, want %v", got, tc.want)
			}
			chat.mu.Lock()
			defer chat.mu.Unlock()
			var want []string
			if tc.resumeFollows && !tc.resumes {
				want = []string{"turn-limited on acct-b as claude-code"}
			}
			if !slices.Equal(chat.resumed, want) {
				t.Fatalf("the daemon resumed %v, want %v", chat.resumed, want)
			}
			if tc.failStart && (len(chat.since) != 1 || !chat.since[0].Equal(transition.CreatedAt)) {
				t.Fatalf("a failed move asked for messages since %v, want its start %v", chat.since, transition.CreatedAt)
			}
		})
	}
}

func TestAccountTransitionToResumeNeedsALimitedRequest(t *testing.T) {
	manager, store, _, inner, accounts, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	chat := &limitedQueueChat{transitionChat: inner}
	manager.chat = chat
	refused := func(when string, reason error) {
		t.Helper()
		if _, err := manager.StartAccountTransitionToResume(context.Background(), "session-1", "acct-b"); !errors.Is(err, reason) {
			t.Fatalf("move with nothing to resume %s = %v", when, err)
		}
		if accounts.boundTo("session-1") == "acct-b" {
			t.Fatalf("the session moved with nothing to resume %s", when)
		}
	}
	refused("at the start", errNothingLimited)
	if _, found, _ := store.GetLatestSessionInterfaceTransition(context.Background(), "session-1"); found {
		t.Fatal("a refused move was recorded")
	}
	manager.chat = &resumedWhileArming{limitedQueueChat: chat}
	chat.set(func() { chat.limited = true })
	refused("once the source is armed", ErrResumeTurnChanged)
	if latest, _, _ := store.GetLatestSessionInterfaceTransition(context.Background(), "session-1"); latest.Phase != domain.SessionInterfaceTransitionFailed {
		t.Fatalf("refused move left %s", latest.Phase)
	}
	select {
	case <-inner.aborted:
	default:
		t.Fatal("the source stayed armed")
	}
}

// resumedWhileArming is a chat whose limited request another resume runs just before arming.
type resumedWhileArming struct{ *limitedQueueChat }

func (c *resumedWhileArming) ArmChatHandoff(ctx context.Context, id domain.SessionID, policy domain.SessionInterfaceTransitionPolicy) error {
	c.set(func() { c.limited = false })
	return c.limitedQueueChat.ArmChatHandoff(ctx, id, policy)
}

// The daemon's own resume waits out what it cannot read and any later move, and
// leaves the request to a later move that completed.
func TestAccountTransitionResumeFallbackFollowsLaterMoves(t *testing.T) {
	grace := accountMoveResumeGrace
	accountMoveResumeGrace = 200 * time.Millisecond
	t.Cleanup(func() { accountMoveResumeGrace = grace })
	resumed := []string{"turn-limited on acct-b as claude-code"}
	for _, tc := range []struct {
		name    string
		later   domain.SessionInterfaceTransitionPhase
		readErr error
		moved   bool
		refused bool
		fails   bool
		drain   []error
		want    []string
		drains  int
	}{
		{name: "a queue it cannot deliver at first", drain: []error{errors.New("database is locked")}, want: resumed, drains: 1},
		{name: "an account changed before the queue", drain: []error{ports.ErrAgentAccountChanged}, want: resumed},
		{name: "a limit it cannot read", readErr: errors.New("database is locked"), want: resumed, drains: 1},
		{name: "a later move that completed", later: domain.SessionInterfaceTransitionCompleted},
		{name: "a later move that failed", later: domain.SessionInterfaceTransitionFailed, want: resumed, drains: 1},
		{name: "a later move still running", later: domain.SessionInterfaceTransitionDraining},
		{name: "a long later move that failed", later: domain.SessionInterfaceTransitionDraining, fails: true, want: resumed, drains: 1},
		{name: "a request the agent cannot take", refused: true},
		{name: "an account changed by the time it resumes", moved: true, want: resumed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			manager, store, _, inner, _, _ := newAccountTransitionManager(t, domain.SessionModeChat)
			chat := &limitedQueueChat{transitionChat: inner, limited: true}
			if tc.moved {
				chat.resumeErr = ports.ErrAgentAccountChanged
			}
			if tc.refused {
				chat.resumeErr = errors.New("the agent cannot take a prompt")
			}
			chat.drainErrs = tc.drain
			tries := len(tc.drain) + tc.drains
			manager.chat = chat
			watched := &watchedTransitions{transitionStore: store}
			manager.store = watched
			transition, err := manager.StartAccountTransitionToResume(context.Background(), "session-1", "acct-b")
			if err != nil {
				t.Fatal(err)
			}
			if transition.ResumeTurnID != "turn-limited" {
				t.Fatalf("resume turn = %q", transition.ResumeTurnID)
			}
			awaitTransition(t, store, transition.ID)
			chat.set(func() { chat.readErr = tc.readErr })
			if tc.later != "" {
				later := transition
				later.ID, later.TargetAccountID, later.Phase = "later", "acct-c", tc.later
				later.CreatedAt = transition.CreatedAt.Add(time.Second)
				store.mu.Lock()
				store.transitions[later.ID] = later
				store.mu.Unlock()
			}
			settleLater := func() {
				store.mu.Lock()
				defer store.mu.Unlock()
				later := store.transitions["later"]
				later.Phase = domain.SessionInterfaceTransitionFailed
				store.transitions[later.ID] = later
			}
			if tc.later == domain.SessionInterfaceTransitionDraining {
				begun := time.Now()
				awaitCondition(t, func() bool {
					return watched.running.Load() > 2 && time.Since(begun) > 5*accountMoveResumeGrace
				})
				chat.set(func() {
					if len(chat.resumed)+chat.drainTries != 0 {
						t.Errorf("resumed %v during the later move", chat.resumed)
					}
				})
			}
			if tc.fails {
				settleLater()
			}
			if len(tc.want) > 0 {
				awaitCondition(t, func() (done bool) {
					chat.set(func() { done = len(chat.resumed) >= len(tc.want) && chat.drainTries >= tries })
					return done
				})
			}
			time.Sleep(accountMoveResumeGrace + 3*interfaceTransitionPoll)
			defer settleLater()
			chat.set(func() {
				if tc.refused {
					if len(chat.resumed) == 0 || len(chat.drained) != 0 {
						t.Fatalf("resumed %v and delivered the queue %d times, want the queue kept behind the request", chat.resumed, len(chat.drained))
					}
					return
				}
				if !slices.Equal(chat.resumed, tc.want) || len(chat.drained) != tc.drains {
					t.Fatalf("resumed %v and delivered the queue %d times, want %v and %d", chat.resumed, len(chat.drained), tc.want, tc.drains)
				}
			})
		})
	}
}

// The outbox worker runs on its own schedule, so it can meet a completed move
// whose stopped request has not resumed yet.
func TestAMessageSentDuringAnAccountMoveWaitsForTheResume(t *testing.T) {
	grace := accountMoveResumeGrace
	accountMoveResumeGrace = 2 * time.Second
	t.Cleanup(func() { accountMoveResumeGrace = grace })
	manager, store, _, inner, _, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	chat := &limitedQueueChat{transitionChat: inner, limited: true}
	manager.chat = chat
	transition, err := manager.StartAccountTransitionToResume(t.Context(), "session-1", "acct-b")
	if err != nil {
		t.Fatal(err)
	}
	failed := transition
	failed.ID, failed.ResumeTurnID, failed.Phase = "earlier", "", domain.SessionInterfaceTransitionFailed
	failed.CreatedAt = transition.CreatedAt.Add(-time.Second)
	store.mu.Lock()
	store.transitions[failed.ID] = failed
	store.mu.Unlock()
	for _, id := range []string{transition.ID, failed.ID} {
		if err := store.EnqueueSessionInterfaceTransitionMessage(t.Context(), id, "during-"+id, "one more thing", time.Now(), ports.MessageDeliveryOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	awaitTransition(t, store, transition.ID)
	if err := manager.deliverAllTransitionMessages(t.Context()); err != nil {
		t.Fatal(err)
	}
	chat.set(func() {
		if len(chat.resumed) != 0 || len(inner.relayIDs) != 0 {
			t.Fatalf("resumed %v and sent %v, want both to wait", chat.resumed, inner.relayIDs)
		}
	})
	awaitCondition(t, func() bool {
		pending, err := store.ListPendingSessionInterfaceTransitionMessages(t.Context(), transition.ID)
		return err == nil && len(pending) == 0
	})
	chat.set(func() {
		if len(chat.resumed) != 1 {
			t.Fatalf("the message was sent after %d resumes, want 1", len(chat.resumed))
		}
	})
	if err := manager.deliverAllTransitionMessages(t.Context()); err != nil || len(inner.relayIDs) != 2 {
		t.Fatalf("sent %v, %v; want both messages after the resume", inner.relayIDs, err)
	}
}

// The move's row is all a restarted daemon has: it names the request, the
// account and the agent.
func TestARestartedDaemonFinishesTheAccountMovesResume(t *testing.T) {
	grace := accountMoveResumeGrace
	accountMoveResumeGrace = 200 * time.Millisecond
	t.Cleanup(func() { accountMoveResumeGrace = grace })
	resumed := []string{"turn-limited on acct-b as claude-code"}
	for _, tc := range []struct {
		name      string
		phase     domain.SessionInterfaceTransitionPhase
		stopped   bool
		change    func(*Manager, *transitionStore) error
		resumeErr error
		want      []string
		sends     int
	}{
		{name: "after a completed move", phase: domain.SessionInterfaceTransitionCompleted, want: resumed, sends: 1},
		{name: "after a move whose completion was not recorded", phase: domain.SessionInterfaceTransitionRecovery, want: resumed, sends: 1},
		{name: "after a failed move", phase: domain.SessionInterfaceTransitionFailed, sends: 1},
		{name: "not on another account", phase: domain.SessionInterfaceTransitionRecovery, resumeErr: ports.ErrAgentAccountChanged, want: resumed, sends: 1},
		{name: "not while its agent is stopped", phase: domain.SessionInterfaceTransitionCompleted, stopped: true},
		{name: "not once the session ended", phase: domain.SessionInterfaceTransitionCompleted, change: func(_ *Manager, store *transitionStore) error {
			rec := store.sessions["session-1"]
			rec.IsTerminated = true
			store.sessions["session-1"] = rec
			return nil
		}},
		{name: "not once it was taken back", phase: domain.SessionInterfaceTransitionCompleted, change: func(manager *Manager, _ *transitionStore) error {
			return manager.dropAccountMoveResume(t.Context(), "session-1")
		}, sends: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			manager, store, _, inner, _, _ := newAccountTransitionManager(t, domain.SessionModeChat)
			chat := &limitedQueueChat{transitionChat: inner, limited: true, stopped: tc.stopped, resumeErr: tc.resumeErr}
			manager.chat = chat
			at := manager.clock().Add(-time.Minute)
			move := domain.SessionInterfaceTransition{ID: "move", SessionID: "session-1", Phase: tc.phase,
				SourceMode: domain.SessionModeChat, TargetMode: domain.SessionModeChat, SourceAccountID: "device-claude", TargetAccountID: "acct-b",
				ResumeTurnID: "turn-limited", ResumeHarness: domain.HarnessClaudeCode, CreatedAt: at, UpdatedAt: at, CompletedAt: at}
			store.transitions[move.ID] = move
			if err := store.EnqueueSessionInterfaceTransitionMessage(t.Context(), move.ID, "during", "one more thing", at, ports.MessageDeliveryOptions{}); err != nil {
				t.Fatal(err)
			}
			if tc.change != nil {
				if err := tc.change(manager, store); err != nil {
					t.Fatal(err)
				}
			}
			for range 3 {
				_ = manager.deliverAllTransitionMessages(t.Context())
			}
			if tc.stopped {
				time.Sleep(5 * accountMoveResumeGrace)
				if awaiting, err := store.ListSessionInterfaceTransitionsAwaitingResume(t.Context()); err != nil || len(awaiting) != 1 {
					t.Fatalf("awaiting = %v, %v; want the resume kept for when the agent starts", awaiting, err)
				}
			} else {
				awaitCondition(t, func() bool {
					awaiting, err := store.ListSessionInterfaceTransitionsAwaitingResume(t.Context())
					return err == nil && len(awaiting) == 0
				})
			}
			if tc.sends > 0 {
				awaitCondition(t, func() bool {
					pending, err := store.ListPendingSessionInterfaceTransitionMessages(t.Context(), move.ID)
					return err == nil && len(pending) == 0
				})
			}
			time.Sleep(2 * accountMoveResumeGrace)
			chat.set(func() {
				if !slices.Equal(chat.resumed, tc.want) || len(inner.relayIDs) != tc.sends {
					t.Fatalf("resumed %v and sent %d messages, want %v and %d", chat.resumed, len(inner.relayIDs), tc.want, tc.sends)
				}
			})
		})
	}
}

func TestFailedAccountTransitionKeepsAQueueItCannotRead(t *testing.T) {
	manager, store, _, inner, _, _ := newAccountTransitionManager(t, domain.SessionModeChat)
	chat := &limitedQueueChat{transitionChat: inner, readErr: errors.New("database is locked")}
	manager.chat = &usageLimitedQueueChat{limitedQueueChat: chat}
	transition, err := manager.StartAccountTransition(context.Background(), "session-1", "acct-b", domain.SessionInterfaceTransitionDrain)
	if err != nil {
		t.Fatal(err)
	}
	if settled := awaitTransition(t, store, transition.ID); settled.Phase != domain.SessionInterfaceTransitionFailed {
		t.Fatalf("phase = %s", settled.Phase)
	}
	time.Sleep(100 * time.Millisecond)
	if got := chat.drains(); len(got) != 0 {
		t.Fatalf("delivered the queue on the old account without knowing whether it waits: %v", got)
	}
}

// watchedTransitions counts the reads that found the later move still running.
type watchedTransitions struct {
	*transitionStore
	running atomic.Int32
}

func (s *watchedTransitions) GetLatestSessionInterfaceTransition(ctx context.Context, id domain.SessionID) (domain.SessionInterfaceTransition, bool, error) {
	latest, found, err := s.transitionStore.GetLatestSessionInterfaceTransition(ctx, id)
	if latest.ID == "later" && !latest.Phase.Terminal() {
		s.running.Add(1)
	}
	return latest, found, err
}

func awaitCondition(t *testing.T, done func() bool) {
	t.Helper()
	for deadline := time.Now().Add(10 * time.Second); !done(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the daemon's resume did not get there in time")
		}
	}
}

type usageLimitedQueueChat struct{ *limitedQueueChat }

func (c *usageLimitedQueueChat) StartChat(ctx context.Context, cfg ChatStart) (ChatStarted, error) {
	if cfg.Env["CLAUDE_CONFIG_DIR"] == "/accounts/b" {
		return ChatStarted{}, errors.New("the new account cannot open the conversation")
	}
	return c.limitedQueueChat.StartChat(ctx, cfg)
}
