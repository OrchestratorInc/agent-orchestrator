package store_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/agentaccounts"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

// TestAgentAccountUsageFollowsBindingHistory pins the per-account statistics:
// each usage event counts for the account the session was on when it happened,
// so a session moved from one account to another splits its usage between them.
func TestAgentAccountUsageFollowsBindingHistory(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	t0 := time.Date(2026, 10, 14, 9, 0, 0, 0, time.UTC)
	session := seedUsageSession(t, s, domain.HarnessClaudeCode)
	source := seedUsageSource(t, s, session, t0)
	mustNoError(t, s.CreateAgentAccount(ctx, domain.AgentAccount{
		ID: "acct-b", Provider: domain.AgentAccountProviderClaude, Home: "/tmp/acct-b", Email: "b@example.com", CreatedAt: t0,
	}))
	mustNoError(t, s.BindSessionAgentAccount(ctx, session.ID, domain.AgentAccountProviderClaude, "device-claude", t0))
	mustNoError(t, s.BindSessionAgentAccount(ctx, session.ID, domain.AgentAccountProviderClaude, "acct-b", t0.Add(24*time.Hour)))

	before := anthropicUsageEvent("before-move", 10, 0, 0, 5)
	before.CreatedAt = t0.Add(time.Hour)
	after := anthropicUsageEvent("after-move", 20, 0, 0, 7)
	after.CreatedAt = t0.Add(25 * time.Hour)
	mustNoError(t, s.ApplyUsageChunk(ctx, source.ID, 0, source.UpdatedAt, domain.SourceCursorState{
		ByteOffset: 100, State: domain.UsageSourceActive, ParserStateJSON: `{}`, UpdatedAt: t0,
	}, []domain.ModelUsageEvent{before, after}))

	rows, err := s.AgentAccountUsageSince(ctx, t0.Add(-time.Hour))
	mustNoError(t, err)
	got := map[string]domain.AgentAccountUsage{}
	for _, row := range rows {
		got[row.AccountID] = row
	}
	if len(rows) != 2 || got["device-claude"].InputTokens != 10 || got["device-claude"].Day != "2026-10-14" ||
		got["acct-b"].InputTokens != 20 || got["acct-b"].OutputTokens != 7 || got["acct-b"].Day != "2026-10-15" {
		t.Fatalf("usage rows = %+v", rows)
	}

	current, bound, err := s.GetSessionAgentAccount(ctx, session.ID, domain.AgentAccountProviderClaude)
	mustNoError(t, err)
	if !bound || current != "acct-b" {
		t.Fatalf("current binding = %q bound=%v, want acct-b", current, bound)
	}

	// Removing the account keeps the session's history attributable and drops
	// any default that named it.
	mustNoError(t, s.SetAgentAccountDefault(ctx, domain.AgentAccountProviderClaude, "acct-b"))
	mustNoError(t, s.DeleteAgentAccount(ctx, "acct-b"))
	if _, ok, err := s.GetAgentAccountDefault(ctx, domain.AgentAccountProviderClaude); err != nil || ok {
		t.Fatalf("default after delete: ok=%v err=%v", ok, err)
	}
}

func TestAgentAccountUsageIncludesOpenCodeV2(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	t0 := time.Date(2026, 10, 14, 9, 0, 0, 0, time.UTC)
	session := seedUsageSession(t, s, domain.HarnessOpenCodeV2)
	binding := mustUpsertUsageBinding(t, s, session, t0, domain.UsageBindingRecord{
		NativeRootID: "ses_root", State: domain.UsageBindingActive,
	})
	source := mustInsertUsageSource(t, s, t0, domain.UsageSourceRecord{
		BindingID: binding.ID, Kind: domain.UsageSourceOpenCodeDB,
		NativeSessionID: "ses_root", ArtifactPath: "/tmp/opencode/opencode.db",
		FileIdentity: "dev:ino", State: domain.UsageSourcePending,
	})
	mustNoError(t, s.BindSessionAgentAccount(ctx, session.ID, domain.AgentAccountProviderOpencode, "device-opencode", t0))
	event := usageEvent("opencode-v2-event", canonicalUsageTokens(100, 20, 80, 20))
	event.ProviderID = domain.UsageProviderAnthropic
	event.ModelID = "claude-sonnet-4-5"
	event.CreatedAt = t0.Add(time.Hour)
	mustNoError(t, s.ApplyUsageChunk(ctx, source.ID, 0, source.UpdatedAt, domain.SourceCursorState{
		ByteOffset: 2, State: domain.UsageSourceActive, ParserStateJSON: `{}`, UpdatedAt: t0,
	}, []domain.ModelUsageEvent{event}))

	rows, err := s.AgentAccountUsageSince(ctx, t0.Add(-time.Hour))
	mustNoError(t, err)
	if len(rows) != 1 || rows[0].AccountID != "device-opencode" || rows[0].InputTokens != 100 || rows[0].OutputTokens != 20 {
		t.Fatalf("usage rows = %+v, want the OpenCode 2 session counted for device-opencode", rows)
	}
}

// A controller handoff must change the mode or the account: an account move is
// a same-mode transition that names both accounts.
func TestInterfaceTransitionsAllowSameModeOnlyForAnAccountMove(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	session := seedUsageSession(t, s, domain.HarnessClaudeCode)
	now := time.Date(2026, 10, 17, 9, 0, 0, 0, time.UTC)
	move := domain.SessionInterfaceTransition{
		ID: "same-mode", SessionID: session.ID, SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeTUI,
		Policy: domain.SessionInterfaceTransitionDrain, HistoryPolicy: domain.SessionInterfaceTransitionHistoryStrict,
		Phase: domain.SessionInterfaceTransitionRequested, CreatedAt: now, UpdatedAt: now,
	}
	if _, _, err := s.CreateSessionInterfaceTransition(ctx, move); err == nil {
		t.Fatal("a same-mode transition without an account change was accepted")
	}
	move.ID, move.SourceAccountID, move.TargetAccountID = "account-move", "device-claude", "acct-b"
	created, ok, err := s.CreateSessionInterfaceTransition(ctx, move)
	mustNoError(t, err)
	if !ok || created.SourceAccountID != "device-claude" || created.TargetAccountID != "acct-b" || !created.AccountMove() {
		t.Fatalf("created = %+v", created)
	}
	active, found, err := s.GetActiveSessionInterfaceTransition(ctx, session.ID)
	mustNoError(t, err)
	if !found || active.TargetAccountID != "acct-b" {
		t.Fatalf("active = %+v", active)
	}
}

// An API key account keeps its kind, name and key hint; an account saved
// without a kind is a subscription, and only an API key account takes a hint.
func TestAgentAccountKindsRoundTrip(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	t0 := time.Date(2026, 11, 16, 9, 0, 0, 0, time.UTC)
	mustNoError(t, s.CreateAgentAccount(ctx, domain.AgentAccount{
		ID: "acct-sub", Provider: domain.AgentAccountProviderClaude, Home: "/tmp/acct-sub", Email: "b@example.com", CreatedAt: t0,
	}))
	mustNoError(t, s.CreateAgentAccount(ctx, domain.AgentAccount{
		ID: "acct-key", Provider: domain.AgentAccountProviderClaude, Home: "/tmp/acct-key", Kind: domain.AgentAccountKindAPIKey,
		Name: "Work key", KeyHint: "a1b2", CreatedAt: t0.Add(time.Minute),
	}))
	mustNoError(t, s.UpdateAgentAccountKeyHint(ctx, "acct-key", "c3d4"))
	if err := s.UpdateAgentAccountKeyHint(ctx, "acct-sub", "e5f6"); !errors.Is(err, ports.ErrAgentAccountUnknown) {
		t.Fatalf("hint on a subscription account: err = %v, want ErrAgentAccountUnknown", err)
	}

	accounts, err := s.ListAgentAccounts(ctx)
	mustNoError(t, err)
	got := map[string]domain.AgentAccount{}
	for _, account := range accounts {
		got[account.ID] = account
	}
	if sub := got["acct-sub"]; sub.Kind != domain.AgentAccountKindSubscription || sub.APIKey() || sub.KeyHint != "" {
		t.Fatalf("subscription account = %+v", sub)
	}
	if key := got["acct-key"]; !key.APIKey() || key.Name != "Work key" || key.KeyHint != "c3d4" {
		t.Fatalf("API key account = %+v", key)
	}
}

// An account's name and color round-trip, and an empty color clears to NULL.
func TestAgentAccountIdentityRoundTrip(t *testing.T) {
	dir := t.TempDir()
	s := sqlitetest.MustOpenAt(t, dir)
	raw, err := sql.Open("sqlite", "file:"+filepath.ToSlash(filepath.Join(dir, "ao.db")))
	mustNoError(t, err)
	t.Cleanup(func() { _ = raw.Close() })
	ctx := context.Background()
	t0 := time.Date(2026, 11, 25, 9, 0, 0, 0, time.UTC)
	mustNoError(t, s.CreateAgentAccount(ctx, domain.AgentAccount{
		ID: "acct-a", Provider: domain.AgentAccountProviderClaude, Home: "/tmp/acct-a", Email: "a@example.com", Color: "teal", CreatedAt: t0,
	}))
	read := func() domain.AgentAccount {
		t.Helper()
		accounts, err := s.ListAgentAccounts(ctx)
		mustNoError(t, err)
		if len(accounts) != 1 {
			t.Fatalf("accounts = %+v", accounts)
		}
		return accounts[0]
	}
	if got := read(); got.Color != "teal" || got.Name != "" {
		t.Fatalf("created = %+v", got)
	}
	mustNoError(t, s.UpdateAgentAccountIdentity(ctx, "acct-a", "Work", "violet"))
	if got := read(); got.Name != "Work" || got.Color != "violet" {
		t.Fatalf("updated = %+v", got)
	}
	mustNoError(t, s.UpdateAgentAccountIdentity(ctx, "acct-a", "Work", ""))
	if got := read(); got.Color != "" {
		t.Fatalf("cleared color = %q", got.Color)
	}
	var stored sql.NullString
	mustNoError(t, raw.QueryRowContext(ctx, `SELECT color FROM agent_accounts WHERE id = 'acct-a'`).Scan(&stored))
	if stored.Valid {
		t.Fatalf("cleared color stored %q, want NULL", stored.String)
	}
	if err := s.UpdateAgentAccountIdentity(ctx, "missing", "x", ""); !errors.Is(err, ports.ErrAgentAccountUnknown) {
		t.Fatalf("unknown id: err = %v", err)
	}
}

// The computer's own accounts keep a name and color by account id; saving
// again replaces both, and an empty color stores NULL.
func TestDeviceAgentAccountIdentityRoundTrip(t *testing.T) {
	s := sqlitetest.MustOpenAt(t, t.TempDir())
	ctx := context.Background()
	got, err := s.ListDeviceAgentAccountIdentities(ctx)
	mustNoError(t, err)
	if len(got) != 0 {
		t.Fatalf("fresh store = %+v", got)
	}
	mustNoError(t, s.SetDeviceAgentAccountIdentity(ctx, "device-claude", "Personal", "blue"))
	mustNoError(t, s.SetDeviceAgentAccountIdentity(ctx, "device-codex", "", "teal"))
	mustNoError(t, s.SetDeviceAgentAccountIdentity(ctx, "device-claude", "Home", ""))
	got, err = s.ListDeviceAgentAccountIdentities(ctx)
	mustNoError(t, err)
	want := map[string]domain.AgentAccountLabel{
		"device-claude": {Name: "Home"},
		"device-codex":  {Color: "teal"},
	}
	if len(got) != len(want) || got["device-claude"] != want["device-claude"] || got["device-codex"] != want["device-codex"] {
		t.Fatalf("identities = %+v, want %+v", got, want)
	}
}

// TestAgentAccountUsageCountsAgyForItsAntigravityAccount: an agy session's
// usage counts for its Antigravity account, never for a Codex one, both while
// the session exists and after its delete folds the usage away.
func TestAgentAccountUsageCountsAgyForItsAntigravityAccount(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	t0 := time.Date(2026, 11, 30, 9, 0, 0, 0, time.UTC)
	session := seedUsageSession(t, s, domain.HarnessAgy)
	mustNoError(t, s.CreateAgentAccount(ctx, domain.AgentAccount{
		ID: "acct-g", Provider: domain.AgentAccountProviderAgy, Home: "/tmp/acct-g", Email: "g@example.com", CreatedAt: t0,
	}))
	mustNoError(t, s.BindSessionAgentAccount(ctx, session.ID, domain.AgentAccountProviderAgy, "acct-g", t0))
	binding := mustUpsertUsageBinding(t, s, session, t0, domain.UsageBindingRecord{NativeRootID: "ses_root", State: domain.UsageBindingActive})
	source := mustInsertUsageSource(t, s, t0, domain.UsageSourceRecord{
		BindingID: binding.ID, Kind: domain.UsageSourceAgyConversation, NativeSessionID: "ses_root",
		ArtifactPath: "/tmp/gemini/antigravity-cli/conversations/ses_root.db", FileIdentity: "dev:ino", State: domain.UsageSourcePending,
	})
	event := anthropicUsageEvent("agy-turn", 30, 0, 0, 9)
	event.CreatedAt = t0.Add(time.Hour)
	mustNoError(t, s.ApplyUsageChunk(ctx, source.ID, 0, source.UpdatedAt, domain.SourceCursorState{
		ByteOffset: 2, State: domain.UsageSourceActive, ParserStateJSON: `{}`, UpdatedAt: t0,
	}, []domain.ModelUsageEvent{event}))

	check := func(when string) {
		t.Helper()
		rows, err := s.AgentAccountUsageSince(ctx, t0.Truncate(24*time.Hour))
		mustNoError(t, err)
		if len(rows) != 1 || rows[0].AccountID != "acct-g" || rows[0].InputTokens != 30 || rows[0].OutputTokens != 9 {
			t.Fatalf("%s: usage rows = %+v, want 30 in and 9 out on acct-g", when, rows)
		}
	}
	check("live")

	session.IsTerminated = true
	mustNoError(t, s.UpdateSession(ctx, session))
	if deleted, err := s.DeleteTerminatedSession(ctx, session.ID); err != nil || !deleted {
		t.Fatalf("delete = %v, %v", deleted, err)
	}
	check("after delete")
}

func TestRunningAgentAccountsNamesEachSessionsAccount(t *testing.T) {
	s := newTestStore(t)
	ctx := context.Background()
	at := time.Date(2026, 12, 18, 9, 0, 0, 0, time.UTC)
	want := func(ids ...string) {
		t.Helper()
		got, err := s.RunningAgentAccounts(ctx)
		mustNoError(t, err)
		if len(got) != len(ids) {
			t.Fatalf("running accounts = %v, want %v", got, ids)
		}
		for _, id := range ids {
			if !got[id] {
				t.Fatalf("running accounts = %v, want %v", got, ids)
			}
		}
	}
	want()
	session := seedUsageSession(t, s, domain.HarnessClaudeCode)
	want("device-claude")
	for _, id := range []string{"acct-a", "acct-b"} {
		mustNoError(t, s.CreateAgentAccount(ctx, domain.AgentAccount{
			ID: id, Provider: domain.AgentAccountProviderClaude, Home: "/tmp/" + id, Email: id + "@example.com", CreatedAt: at,
		}))
	}
	mustNoError(t, s.SetAgentAccountDefault(ctx, domain.AgentAccountProviderClaude, "acct-a"))
	want("acct-a")
	mustNoError(t, s.BindSessionAgentAccount(ctx, session.ID, domain.AgentAccountProviderClaude, "acct-b", at))
	want("acct-b")
	session.IsTerminated = true
	mustNoError(t, s.UpdateSession(ctx, session))
	want()
}

type upgradingClaude struct {
	ports.AgentAccountProviderCLI
	signedIn bool
}

func (*upgradingClaude) Provider() domain.AgentAccountProvider {
	return domain.AgentAccountProviderClaude
}
func (c *upgradingClaude) Identity(context.Context, string) (domain.AgentAccountIdentityCheck, error) {
	return domain.AgentAccountIdentityCheck{LoggedIn: c.signedIn, SignedIn: c.signedIn}, nil
}
func (*upgradingClaude) Limits(context.Context, string) (domain.AgentAccountLimits, error) {
	return domain.AgentAccountLimits{}, nil
}

func TestRetireLocalClaudeLogins(t *testing.T) {
	for _, test := range []struct {
		name, file          string
		native, nextRelease bool
	}{
		{"menu", "setup-token", false, false}, {"fallback", "oauth-token", false, false}, {"native", "oauth-token", true, false}, {"account", ".ao-oauth-token", false, false}, {"next release", "setup-token", false, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			ctx := t.Context()
			s := newTestStore(t)
			session := seedUsageSession(t, s, domain.HarnessClaudeCode)
			dir := t.TempDir()
			root := filepath.Join(dir, "agent-accounts")
			folder := filepath.Join(dir, "harnesses", "claude-code")
			id := "device-claude"
			if test.file == ".ao-oauth-token" {
				id = "saved"
				folder = filepath.Join(root, "claude", id)
				mustNoError(t, s.CreateAgentAccount(ctx, domain.AgentAccount{Provider: domain.AgentAccountProviderClaude, ID: id, Home: folder, CreatedAt: time.Now()}))
			}
			mustNoError(t, os.MkdirAll(folder, 0700))
			legacy := filepath.Join(folder, test.file)
			native := filepath.Join(folder, ".credentials.json")
			mustNoError(t, os.WriteFile(legacy, []byte("fixture"), 0600))
			mustNoError(t, os.WriteFile(native, []byte("untouched"), 0600))
			cli := &upgradingClaude{signedIn: test.native}
			start := func(version string) *agentaccounts.Service {
				svc := agentaccounts.New(s, []ports.AgentAccountProviderCLI{cli}, root, nil, nil)
				mustNoError(t, svc.MigrateClaudeLogins(ctx, s, dir, version))
				return svc
			}
			svc := start("1")
			if svc.ClaudeSignInRequired(ctx, session.ID, id) == test.native {
				t.Fatal("incorrect sign-in requirement")
			}
			if !test.native {
				if _, err := os.Stat(legacy); err != nil {
					t.Fatal("credential removed before replacement")
				}
				if test.nextRelease {
					svc = start("2")
				} else {
					cli.signedIn = true
					svc = start("1")
				}
				if svc.ClaudeSignInRequired(ctx, session.ID, id) != test.nextRelease {
					t.Fatal("incorrect sign-in requirement after restart")
				}
			}
			if _, err := os.Stat(legacy); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("old credential left behind")
			}
			if b, err := os.ReadFile(native); err != nil || string(b) != "untouched" {
				t.Fatal("native login changed")
			}
		})
	}
}
