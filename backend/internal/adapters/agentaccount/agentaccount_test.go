package agentaccount

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func write(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0o600); err != nil {
		t.Fatal(err)
	}
}

func linksTo(t *testing.T, link, target string) {
	t.Helper()
	got, err := os.Readlink(link)
	if err != nil || got != target {
		t.Fatalf("%s -> %q (%v), want %q", link, got, err, target)
	}
}

func absent(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatalf("%s exists, want it private to the device", path)
	}
}

// TestClaudePrepareSharesHistoryNotLogin pins what makes a native resume work
// across accounts without one account's login leaking into another: history is
// a link, the settings copy loses login-picking keys, and the global config
// carries MCP servers but never the device's own account.
func TestClaudePrepareSharesHistoryNotLogin(t *testing.T) {
	device, home := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	write(t, filepath.Join(device, "projects", "-repo", "s1.jsonl"), "{}\n")
	write(t, filepath.Join(device, "CLAUDE.md"), "rules\n")
	write(t, filepath.Join(device, "settings.json"), `{"model":"opus","apiKeyHelper":"x","env":{"ANTHROPIC_API_KEY":"k","FOO":"1"}}`)
	write(t, filepath.Join(device, ".credentials.json"), `{"secret":true}`)
	config := filepath.Join(t.TempDir(), ".claude.json")
	write(t, config, `{"mcpServers":{"m":{"command":"x"}},"theme":"light","oauthAccount":{"emailAddress":"a@example.com"}}`)
	// The CLI made an empty folder before the link did.
	if err := os.MkdirAll(filepath.Join(home, "todos"), 0o700); err != nil {
		t.Fatal(err)
	}

	c := &Claude{DeviceHome: device, DeviceConfig: config}
	for range 2 { // idempotent: every launch runs it
		if err := c.Prepare(home); err != nil {
			t.Fatal(err)
		}
	}
	linksTo(t, filepath.Join(home, "projects"), filepath.Join(device, "projects"))
	linksTo(t, filepath.Join(home, "todos"), filepath.Join(device, "todos"))
	linksTo(t, filepath.Join(home, "CLAUDE.md"), filepath.Join(device, "CLAUDE.md"))
	linksTo(t, filepath.Join(home, "history.jsonl"), filepath.Join(device, "history.jsonl"))
	if _, err := os.Stat(filepath.Join(home, "projects", "-repo", "s1.jsonl")); err != nil {
		t.Fatalf("device transcript not visible: %v", err)
	}
	absent(t, filepath.Join(home, ".credentials.json"))

	var settings map[string]any
	data, _ := os.ReadFile(filepath.Join(home, "settings.json"))
	if err := json.Unmarshal(data, &settings); err != nil {
		t.Fatal(err)
	}
	env, _ := settings["env"].(map[string]any)
	if settings["model"] != "opus" || settings["apiKeyHelper"] != nil || env["ANTHROPIC_API_KEY"] != nil || env["FOO"] != "1" {
		t.Fatalf("settings copy = %s", data)
	}
	var global map[string]any
	data, _ = os.ReadFile(filepath.Join(home, ".claude.json"))
	if err := json.Unmarshal(data, &global); err != nil {
		t.Fatal(err)
	}
	if global["mcpServers"] == nil || global["theme"] != "light" || global["oauthAccount"] != nil || global["hasCompletedOnboarding"] != true {
		t.Fatalf("global config = %s", data)
	}
}

// TestClaudePrepareKeepsChangesMadeOnTheAccount pins the ledger rule: a shared
// key follows the computer until it is changed on the account, and then it is
// the account's. Entries of env and mcpServers are shared one by one.
func TestClaudePrepareKeepsChangesMadeOnTheAccount(t *testing.T) {
	device, home := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	config := filepath.Join(t.TempDir(), ".claude.json")
	write(t, filepath.Join(device, "settings.json"), `{"model":"opus","verbose":false,"cleanupPeriodDays":30,"env":{"FOO":"1","BAR":"1"}}`)
	write(t, config, `{"mcpServers":{"m":{"command":"x"}},"theme":"light"}`)
	c := &Claude{DeviceHome: device, DeviceConfig: config}
	if err := c.Prepare(home); err != nil {
		t.Fatal(err)
	}

	// On the account: the model and one env entry change, an MCP server is
	// added with `claude mcp add --scope user`, and the sign-in is saved.
	write(t, filepath.Join(home, "settings.json"), `{"model":"haiku","verbose":false,"cleanupPeriodDays":30,"env":{"FOO":"1","BAR":"mine"},"statusLine":"s"}`)
	write(t, filepath.Join(home, ".claude.json"), `{"mcpServers":{"m":{"command":"x"},"mine":{"command":"y"}},"theme":"light","oauthAccount":{"emailAddress":"b@example.com"},"hasCompletedOnboarding":true}`)
	// On the computer: every shared value changes, one key goes, a server is added.
	write(t, filepath.Join(device, "settings.json"), `{"model":"sonnet","verbose":true,"env":{"FOO":"2","BAR":"2"}}`)
	write(t, config, `{"mcpServers":{"m":{"command":"x2"},"new":{"command":"z"}},"theme":"dark"}`)
	if err := c.Prepare(home); err != nil {
		t.Fatal(err)
	}

	var settings struct {
		Model             string            `json:"model"`
		Verbose           bool              `json:"verbose"`
		CleanupPeriodDays *int              `json:"cleanupPeriodDays"`
		StatusLine        string            `json:"statusLine"`
		Env               map[string]string `json:"env"`
	}
	data, _ := os.ReadFile(filepath.Join(home, "settings.json"))
	if err := json.Unmarshal(data, &settings); err != nil {
		t.Fatal(err)
	}
	if settings.Model != "haiku" || !settings.Verbose || settings.CleanupPeriodDays != nil || settings.StatusLine != "s" ||
		settings.Env["FOO"] != "2" || settings.Env["BAR"] != "mine" {
		t.Fatalf("settings = %s", data)
	}
	var global struct {
		MCPServers   map[string]map[string]string `json:"mcpServers"`
		Theme        string                       `json:"theme"`
		OAuthAccount map[string]string            `json:"oauthAccount"`
	}
	data, _ = os.ReadFile(filepath.Join(home, ".claude.json"))
	if err := json.Unmarshal(data, &global); err != nil {
		t.Fatal(err)
	}
	if global.MCPServers["m"]["command"] != "x2" || global.MCPServers["new"]["command"] != "z" || global.MCPServers["mine"]["command"] != "y" ||
		global.Theme != "dark" || global.OAuthAccount["emailAddress"] != "b@example.com" {
		t.Fatalf("global config = %s", data)
	}

	// A change set back to the computer's value, and a shared key deleted on
	// the account, follow the computer again.
	write(t, filepath.Join(home, "settings.json"), `{"model":"sonnet","env":{"FOO":"2","BAR":"mine"}}`)
	if err := c.Prepare(home); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(device, "settings.json"), `{"model":"fable","verbose":true,"env":{"FOO":"2","BAR":"2"}}`)
	if err := c.Prepare(home); err != nil {
		t.Fatal(err)
	}
	data, _ = os.ReadFile(filepath.Join(home, "settings.json"))
	settings.StatusLine = ""
	if err := json.Unmarshal(data, &settings); err != nil {
		t.Fatal(err)
	}
	if settings.Model != "fable" || !settings.Verbose {
		t.Fatalf("settings after undo = %s", data)
	}
}

// TestPrepareRefusesWhenItCannotLink pins that a folder whose history cannot be
// linked is refused, not run with history of its own.
func TestPrepareRefusesWhenItCannotLink(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a folder this user cannot write")
	}
	for name, prepare := range map[string]func(string) error{
		"claude": (&Claude{DeviceHome: t.TempDir(), DeviceConfig: filepath.Join(t.TempDir(), ".claude.json")}).Prepare,
		"codex":  (&Codex{DeviceHome: t.TempDir()}).Prepare,
	} {
		home := filepath.Join(t.TempDir(), "acct")
		if err := os.Mkdir(home, 0o500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(home, 0o700) })
		if err := prepare(home); !errors.Is(err, ports.ErrAgentAccountUnshared) {
			t.Fatalf("%s: Prepare = %v, want ErrAgentAccountUnshared", name, err)
		}
	}
}

// TestCodexPrepareKeepsLoginAndDaemonPrivate pins the shadow home: everything
// is shared except the login and the app-server daemon's control files, so a
// terminal on one account cannot attach to a daemon running as another.
func TestCodexPrepareKeepsLoginAndDaemonPrivate(t *testing.T) {
	device, home := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	write(t, filepath.Join(device, "auth.json"), `{"secret":true}`)
	write(t, filepath.Join(device, "config.toml"), "model = \"gpt-5\"\n")
	write(t, filepath.Join(device, "sessions", "2026", "r.jsonl"), "{}\n")
	write(t, filepath.Join(device, "app-server-daemon", "pid"), "1")
	write(t, filepath.Join(device, "state_5.sqlite"), "")
	// Codex made its own lock folder in the fresh home first.
	write(t, filepath.Join(home, "mcp-oauth-locks", "l"), "")

	c := &Codex{DeviceHome: device}
	for range 2 {
		if err := c.Prepare(home); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"config.toml", "sessions", "thread-writer-locks", "mcp-oauth-locks", "archived_sessions"} {
		linksTo(t, filepath.Join(home, name), filepath.Join(device, name))
	}
	absent(t, filepath.Join(home, "auth.json"))
	absent(t, filepath.Join(home, "app-server-daemon"))
	absent(t, filepath.Join(home, "state_5.sqlite"))
}

func TestCodexPrepareDoesNotMixSQLiteFilesAcrossHomes(t *testing.T) {
	t.Setenv("CODEX_SQLITE_HOME", "")
	device, home := t.TempDir(), t.TempDir()
	names := []string{"thread_history_1.sqlite", "thread_history_1.sqlite-wal", "thread_history_1.sqlite-shm", "state_5.sqlite-journal", "thread_history_1.sqlite-wal.malformed-backup", ".sqlite-maintenance.lock"}
	for _, name := range names {
		write(t, filepath.Join(device, name), "device contents")
	}
	write(t, filepath.Join(home, names[0]), "existing account database")

	c := &Codex{DeviceHome: device}
	for range 2 {
		if err := c.Prepare(home); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range names[1:] {
		absent(t, filepath.Join(home, name))
	}
	if content, err := os.ReadFile(filepath.Join(home, names[0])); err != nil || string(content) != "existing account database" {
		t.Fatalf("existing account database was changed: %v", err)
	}
	if got := c.LaunchEnv(home)["CODEX_SQLITE_HOME"]; got != device {
		t.Fatalf("CODEX_SQLITE_HOME = %q, want %q", got, device)
	}
	t.Setenv("CODEX_SQLITE_HOME", t.TempDir())
	if got := c.LaunchEnv(home)["CODEX_SQLITE_HOME"]; got != os.Getenv("CODEX_SQLITE_HOME") {
		t.Fatalf("CODEX_SQLITE_HOME = %q, want configured directory", got)
	}
}

// A fresh computer may not have the files Codex writes on its first run. The
// account's first launch must still share them, and an account that already
// made its own (before they were shared) gives its copy to the computer.
func TestCodexPrepareSharesFilesTheComputerDoesNotHaveYet(t *testing.T) {
	device, home := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	write(t, filepath.Join(home, "history.jsonl"), "{\"text\":\"asked on the account\"}\n")

	c := &Codex{DeviceHome: device}
	if err := c.Prepare(home); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"config.toml", "history.jsonl"} {
		linksTo(t, filepath.Join(home, name), filepath.Join(device, name))
	}
	if data, err := os.ReadFile(filepath.Join(device, "history.jsonl")); err != nil || !strings.Contains(string(data), "asked on the account") {
		t.Fatalf("the account's own history was not kept as the shared one: %q %v", data, err)
	}
}

// A link to an entry the user deleted from the computer's own folder is
// removed; a link to an entry AO always shares is restored.
func TestPrepareDropsLinksToDeletedEntries(t *testing.T) {
	device, home := t.TempDir(), filepath.Join(t.TempDir(), "acct")
	write(t, filepath.Join(device, "rules", "r.md"), "x")
	c := &Codex{DeviceHome: device}
	if err := c.Prepare(home); err != nil {
		t.Fatal(err)
	}
	linksTo(t, filepath.Join(home, "rules"), filepath.Join(device, "rules"))
	if err := os.RemoveAll(filepath.Join(device, "rules")); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(device, "sessions")); err != nil {
		t.Fatal(err)
	}
	if err := c.Prepare(home); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(home, "rules")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("link to a deleted entry kept: %v", err)
	}
	linksTo(t, filepath.Join(home, "sessions"), filepath.Join(device, "sessions"))
	if _, err := os.Stat(filepath.Join(home, "sessions")); err != nil {
		t.Fatalf("shared sessions not restored: %v", err)
	}
}

// TestLaunchEnvOverridesCredentialEnv pins the right-account guarantee: a key
// in the daemon's environment cannot outrank the account's own login.
func TestLaunchEnvOverridesCredentialEnv(t *testing.T) {
	t.Setenv("ANTHROPIC_API_KEY", "device-key")
	t.Setenv("OPENAI_API_KEY", "device-key")
	claude := (&Claude{}).LaunchEnv("/acct")
	if claude["CLAUDE_CONFIG_DIR"] != "/acct" || claude["CLAUDE_SECURESTORAGE_CONFIG_DIR"] != "/acct" {
		t.Fatalf("claude env = %v", claude)
	}
	if value, set := claude["ANTHROPIC_API_KEY"]; !set || value != "" {
		t.Fatalf("ANTHROPIC_API_KEY not cleared: %v", claude)
	}
	if _, set := claude["CLAUDE_CODE_OAUTH_TOKEN"]; set {
		t.Fatalf("unset variable added: %v", claude)
	}
	codex := (&Codex{}).LaunchEnv("/acct")
	if codex["CODEX_HOME"] != "/acct" || codex["OPENAI_API_KEY"] != "" {
		t.Fatalf("codex env = %v", codex)
	}
	if (&Claude{}).LaunchEnv("") != nil || (&Codex{}).LaunchEnv("") != nil {
		t.Fatal("the device account must launch with the environment untouched")
	}
}

// TestClaudeDeviceIdentitySeesSavedSetupToken pins that the computer's own
// account is checked with the setup token AO gives its sessions: on a computer
// with no native Claude login that token is the only sign-in, and reading the
// account as signed out would refuse every new Claude session.
func TestClaudeDeviceIdentitySeesSavedSetupToken(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as the CLI")
	}
	t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "")
	bin := filepath.Join(t.TempDir(), "claude")
	write(t, bin, "#!/bin/sh\nif [ -n \"$CLAUDE_CODE_OAUTH_TOKEN\" ]; then printf '{\"loggedIn\":true,\"authMethod\":\"oauth_token\"}'; else printf '{\"loggedIn\":false,\"authMethod\":\"none\"}'; fi\n")
	if err := os.Chmod(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	c := &Claude{
		Binary: func(context.Context) (string, error) { return bin, nil },
		DeviceEnv: func(context.Context) map[string]string {
			return map[string]string{"CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-oat01-saved"}
		},
	}
	device, err := c.Identity(context.Background(), "")
	if err != nil || !device.SignedIn {
		t.Fatalf("device identity = %+v, %v, want signed in with the saved token", device, err)
	}
	// An account folder signs in with its own login only.
	account, err := c.Identity(context.Background(), t.TempDir())
	if err != nil || account.LoggedIn {
		t.Fatalf("account identity = %+v, %v, want the folder's own (signed-out) login", account, err)
	}
}

// TestClaudeIdentityCountsSubscriptionLogins pins which `claude auth status`
// reports are signed in: a claude.ai login, and a CLAUDE_CODE_OAUTH_TOKEN login
// (the long-lived subscription token from `claude setup-token`), which carries
// no email. An API key is not a subscription sign-in.
func TestClaudeIdentityCountsSubscriptionLogins(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as the CLI")
	}
	bin := filepath.Join(t.TempDir(), "claude")
	write(t, bin, "#!/bin/sh\nprintf '%s' \"$FAKE_CLAUDE_STATUS\"\n")
	if err := os.Chmod(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	c := &Claude{Binary: func(context.Context) (string, error) { return bin, nil }}
	for _, tc := range []struct {
		name, status        string
		signedIn, loggedIn  bool
		email, org, orgName string
	}{
		{"claude.ai", `{"loggedIn":true,"authMethod":"claude.ai","email":"a@example.com","subscriptionType":"max","orgId":"org-1","orgName":"Team"}`, true, true, "a@example.com", "org-1", "Team"},
		{"token", `{"loggedIn":true,"authMethod":"oauth_token"}`, true, true, "", "", ""},
		// Not a subscription, but the CLI can launch with it.
		{"api key", `{"loggedIn":true,"authMethod":"api_key"}`, false, true, "", "", ""},
		{"signed out", `{"loggedIn":false,"authMethod":"none"}`, false, false, "", "", ""},
	} {
		t.Setenv("FAKE_CLAUDE_STATUS", tc.status)
		got, err := c.Identity(context.Background(), "")
		if err != nil || got.SignedIn != tc.signedIn || got.LoggedIn != tc.loggedIn || got.Email != tc.email || got.OrgID != tc.org || got.OrgName != tc.orgName {
			t.Fatalf("%s: identity = %+v, %v", tc.name, got, err)
		}
	}
}

// TestClaudeSlowCheckReportsTheDeadline: a CLI killed at the deadline says
// "signal: killed"; the check reports the deadline, so the app can say the CLI
// was slow rather than that it failed.
func TestClaudeSlowCheckReportsTheDeadline(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses a shell script as the CLI")
	}
	bin := filepath.Join(t.TempDir(), "claude")
	write(t, bin, "#!/bin/sh\nexec sleep 10\n")
	if err := os.Chmod(bin, 0o700); err != nil {
		t.Fatal(err)
	}
	c := &Claude{Binary: func(context.Context) (string, error) { return bin, nil }}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, err := c.Identity(ctx, t.TempDir()); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("slow identity check = %v, want the deadline", err)
	}
}

// A stored login whose access token expired is left to the next session: the
// checks start no Claude Code process, since one would try the renewal, and a
// refused renewal wipes the login (#8724). A current login is checked as before.
func TestClaudeChecksLeaveAnExpiredRenewableLoginAlone(t *testing.T) {
	now := time.Now()
	previous := claudeNow
	claudeNow = func() time.Time { return now }
	t.Cleanup(func() { claudeNow = previous })
	for _, name := range []string{"CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"} {
		t.Setenv(name, "")
	}
	for _, tc := range []struct {
		name      string
		device    bool
		expiresAt time.Time
		pending   bool
	}{
		{name: "account folder, expired", expiresAt: now.Add(-time.Hour), pending: true},
		{name: "computer's own login, expired", device: true, expiresAt: now.Add(-time.Hour), pending: true},
		{name: "account folder, current", expiresAt: now.Add(time.Hour)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			home := dir
			if tc.device {
				// The computer's own login lives where CLAUDE_CONFIG_DIR points.
				home = ""
				t.Setenv("CLAUDE_CONFIG_DIR", dir)
				t.Setenv("CLAUDE_SECURESTORAGE_CONFIG_DIR", dir)
			}
			path := filepath.Join(dir, ".credentials.json")
			write(t, path, fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"sk-ant-oat01-test","refreshToken":"sk-ant-ort01-test","expiresAt":%d,"refreshTokenExpiresAt":%d}}`,
				tc.expiresAt.UnixMilli(), now.Add(30*24*time.Hour).UnixMilli()))
			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			started := 0
			c := &Claude{Binary: func(context.Context) (string, error) {
				started++
				return "", ports.ErrAgentBinaryNotFound
			}}
			_, identityErr := c.Identity(context.Background(), home)
			_, limitsErr := c.Limits(context.Background(), home)
			if tc.pending {
				if !errors.Is(identityErr, errClaudeRenewalPending) || !errors.Is(limitsErr, errClaudeRenewalPending) || started != 0 {
					t.Fatalf("identity %v, limits %v, CLI started %d times; want both left to the next session", identityErr, limitsErr, started)
				}
			} else if started != 2 || errors.Is(identityErr, errClaudeRenewalPending) {
				t.Fatalf("identity %v, CLI started %d times; want a current login checked", identityErr, started)
			}
			after, err := os.ReadFile(path)
			if err != nil || string(after) != string(before) {
				t.Fatalf("the stored login changed: %v", err)
			}
		})
	}
}

func TestClaudePrepareIsolatedSplitsHistoryAndKeepsOriginalAccountIntact(t *testing.T) {
	device, home, historyRoot := t.TempDir(), filepath.Join(t.TempDir(), "acct-1"), filepath.Join(t.TempDir(), "claude-history")
	write(t, filepath.Join(device, "projects", "-repo", "legacy.jsonl"), "{}\n")
	write(t, filepath.Join(device, "skills", "mine", "SKILL.md"), "skill\n")
	write(t, filepath.Join(device, "CLAUDE.md"), "rules\n")
	write(t, filepath.Join(device, "settings.json"), `{"model":"opus","apiKeyHelper":"x"}`)
	config := filepath.Join(t.TempDir(), ".claude.json")
	write(t, config, `{"mcpServers":{"m":{"command":"x"}},"theme":"light"}`)
	write(t, filepath.Join(home, ".credentials.json"), `{"secret":true}`)
	write(t, filepath.Join(home, ".claude.json"), `{"oauthAccount":{"emailAddress":"saved@example.com"},"customApiKeyResponses":{"approved":["k1"]}}`)

	c := &Claude{DeviceHome: device, DeviceConfig: config}
	if err := c.Prepare(home); err != nil {
		t.Fatal(err)
	}
	if err := c.PrepareIsolated(home, historyRoot); err != nil {
		t.Fatal(err)
	}
	iso := isolatedHome(home, historyRoot)
	linksTo(t, filepath.Join(home, "projects"), filepath.Join(device, "projects"))
	linksTo(t, filepath.Join(iso, "projects"), filepath.Join(historyRoot, "projects"))
	linksTo(t, filepath.Join(iso, "history.jsonl"), filepath.Join(historyRoot, "history.jsonl"))
	linksTo(t, filepath.Join(iso, "skills"), filepath.Join(device, "skills"))
	linksTo(t, filepath.Join(iso, "CLAUDE.md"), filepath.Join(device, "CLAUDE.md"))
	absent(t, filepath.Join(iso, ".credentials.json"))

	var global map[string]any
	data, err := os.ReadFile(filepath.Join(iso, ".claude.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &global); err != nil {
		t.Fatal(err)
	}
	if global["oauthAccount"] == nil || global["customApiKeyResponses"] == nil || global["mcpServers"] == nil {
		t.Fatalf("isolated global config = %s", data)
	}
	env := c.IsolatedLaunchEnv(home, historyRoot)
	if env["CLAUDE_CONFIG_DIR"] != iso || env["CLAUDE_SECURESTORAGE_CONFIG_DIR"] != home {
		t.Fatalf("IsolatedLaunchEnv = %v, want config=%q secure=%q", env, iso, home)
	}
}

func TestClaudePrepareIsolatedEdgeCases(t *testing.T) {
	t.Run("wraps isolated folder creation error as unshared", func(t *testing.T) {
		device, home, historyRoot := t.TempDir(), filepath.Join(t.TempDir(), "acct-1"), filepath.Join(t.TempDir(), "claude-history")
		write(t, filepath.Join(historyRoot, "accounts"), "not-a-dir")
		c := &Claude{DeviceHome: device, DeviceConfig: filepath.Join(t.TempDir(), ".claude.json")}
		if err := c.PrepareIsolated(home, historyRoot); !errors.Is(err, ports.ErrAgentAccountUnshared) {
			t.Fatalf("err = %v, want ErrAgentAccountUnshared", err)
		}
	})

	t.Run("preserves saved account settings and refreshes approved api keys", func(t *testing.T) {
		device, home, historyRoot := t.TempDir(), filepath.Join(t.TempDir(), "acct-1"), filepath.Join(t.TempDir(), "claude-history")
		config := filepath.Join(t.TempDir(), ".claude.json")
		write(t, filepath.Join(device, "settings.json"), `{"model":"opus","verbose":false}`)
		write(t, config, `{"mcpServers":{"m":{"command":"x"}}}`)
		c := &Claude{DeviceHome: device, DeviceConfig: config}
		if err := c.Prepare(home); err != nil {
			t.Fatal(err)
		}
		write(t, filepath.Join(home, "settings.json"), `{"model":"haiku","verbose":false,"autoMemoryDirectory":"/custom-memory"}`)
		write(t, filepath.Join(home, ".claude.json"), `{"customApiKeyResponses":{"approved":["k1"],"rejected":["k2"]}}`)
		if err := c.PrepareIsolated(home, historyRoot); err != nil {
			t.Fatal(err)
		}
		iso := isolatedHome(home, historyRoot)
		settingsData, err := os.ReadFile(filepath.Join(iso, "settings.json"))
		if err != nil {
			t.Fatal(err)
		}
		var settings map[string]any
		if err := json.Unmarshal(settingsData, &settings); err != nil {
			t.Fatal(err)
		}
		if settings["model"] != "haiku" || settings["autoMemoryDirectory"] != "/custom-memory" {
			t.Fatalf("isolated settings = %s, want account model and autoMemoryDirectory preserved", settingsData)
		}

		// A later key replacement approves k2 in the original account; isolated prepare refreshes it.
		if err := c.ApproveAPIKey(home, "k2"); err != nil {
			t.Fatal(err)
		}
		if err := c.PrepareIsolated(home, historyRoot); err != nil {
			t.Fatal(err)
		}
		globalData, err := os.ReadFile(filepath.Join(iso, ".claude.json"))
		if err != nil {
			t.Fatal(err)
		}
		var global struct {
			Responses struct {
				Approved []string `json:"approved"`
				Rejected []string `json:"rejected"`
			} `json:"customApiKeyResponses"`
		}
		if err := json.Unmarshal(globalData, &global); err != nil {
			t.Fatal(err)
		}
		if !slices.Contains(global.Responses.Approved, "k1") || !slices.Contains(global.Responses.Approved, "k2") || slices.Contains(global.Responses.Rejected, "k2") {
			t.Fatalf("isolated customApiKeyResponses = %+v, want k1 and k2 approved and k2 removed from rejected", global.Responses)
		}
	})
}
