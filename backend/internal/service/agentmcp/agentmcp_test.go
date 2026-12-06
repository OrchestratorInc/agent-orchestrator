package agentmcp

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const claudeList = `Checking MCP server health…

claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ✔ Connected
claude.ai Slack: https://mcp.slack.com/mcp - ! Needs authentication
plugin:context7:context7: https://mcp.context7.com/mcp?client=claude-code-plugin (HTTP) - ! Needs authentication
plugin:prisma:Prisma-Local: npx -y prisma@7.10.1 mcp - ✔ Connected
linear: https://mcp.linear.app/mcp (HTTP) - ✔ Connected
cua-driver: /Users/me/.local/bin/cua-driver mcp - - Not checked (folder not trusted; run ` + "`claude`" + ` here)
broken: node server.js - ✗ Failed to connect
`

func TestParseClaudeList(t *testing.T) {
	got := parseClaudeList(claudeList)
	want := []Server{
		{Name: "claude.ai Gmail", Source: SourceClaudeAI, Transport: "http", Target: "https://gmailmcp.googleapis.com/mcp/v1", Status: StatusConnected, Detail: "Connected"},
		{Name: "claude.ai Slack", Source: SourceClaudeAI, Transport: "http", Target: "https://mcp.slack.com/mcp", Status: StatusNeedsAuth, Detail: "Needs authentication"},
		{Name: "plugin:context7:context7", Source: SourcePlugin, Plugin: "context7", Transport: "http", Target: "https://mcp.context7.com/mcp?client=claude-code-plugin", Status: StatusNeedsAuth, Detail: "Needs authentication", CanSignIn: true},
		{Name: "plugin:prisma:Prisma-Local", Source: SourcePlugin, Plugin: "prisma", Transport: "stdio", Target: "npx -y prisma@7.10.1 mcp", Status: StatusConnected, Detail: "Connected"},
		{Name: "linear", Source: SourceUser, Transport: "http", Target: "https://mcp.linear.app/mcp", Status: StatusConnected, Detail: "Connected", CanSignOut: true, CanRemove: true},
		{Name: "cua-driver", Source: SourceUser, Transport: "stdio", Target: "/Users/me/.local/bin/cua-driver mcp", Status: StatusUnchecked, Detail: "Not checked (folder not trusted; run `claude` here)", CanRemove: true},
		{Name: "broken", Source: SourceUser, Transport: "stdio", Target: "node server.js", Status: StatusFailed, Detail: "Failed to connect", CanRemove: true},
	}
	if !slices.Equal(got, want) {
		t.Fatalf("parse:\n got %+v\nwant %+v", got, want)
	}
}

func TestParseCodexList(t *testing.T) {
	out := `[
	 {"name":"codex_app","enabled":false,"transport":{"type":"stdio","command":"/p/launch","args":["./server.mjs"]},"auth_status":"unsupported"},
	 {"name":"context7","enabled":true,"transport":{"type":"streamable_http","url":"https://mcp.context7.com/mcp"},"auth_status":"not_logged_in"},
	 {"name":"linear","enabled":true,"transport":{"type":"streamable_http","url":"https://mcp.linear.app/mcp"},"auth_status":"o_auth"}
	]`
	got, err := parseCodexList([]byte(out), map[string]string{"context7": "https://mcp.context7.com/mcp", "linear": "https://other.example/mcp"})
	if err != nil {
		t.Fatal(err)
	}
	if got[0].Source != SourcePlugin || got[0].Status != StatusOff || got[0].CanToggle || got[0].CanRemove || got[0].Target != "/p/launch ./server.mjs" {
		t.Fatalf("plugin server = %+v", got[0])
	}
	if got[1].Source != SourceUser || got[1].Status != StatusNeedsAuth || !got[1].CanSignIn || !got[1].CanToggle || got[1].Transport != "http" {
		t.Fatalf("signed-out server = %+v", got[1])
	}
	if got[2].Status != StatusOn || !got[2].CanSignOut || got[2].CanSignIn || got[2].Source != SourceUser || got[2].CanToggle || got[2].CanRemove {
		t.Fatalf("signed-in server = %+v", got[2])
	}
}

func TestSetCodexEnabled(t *testing.T) {
	config := `model = "gpt"

[mcp_servers.node_repl]
command = "node"

[mcp_servers.node_repl.env]
A = "1"

[mcp_servers.computer-use]
command = "x"
enabled = false
[other]
enabled = true
`
	out, err := setCodexEnabled(config, "node_repl", false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "[mcp_servers.node_repl]\ncommand = \"node\"\nenabled = false\n\n[mcp_servers.node_repl.env]") {
		t.Fatalf("insert:\n%s", out)
	}
	out, err = setCodexEnabled(out, "computer-use", true)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out, "command = \"x\"\nenabled = true\n[other]\nenabled = true\n") || codexDeclared(out)["other"] != "" {
		t.Fatalf("replace:\n%s", out)
	}
	if _, err := setCodexEnabled("[mcp_servers]\ncodex_app = {}\n", "codex_app", false); err == nil {
		t.Fatal("a server without its own table must be refused")
	}
	quoted := "[ mcp_servers . \"tracker\" ]\nurl = \"https://t.example/mcp\"\n"
	if out, err := setCodexEnabled(quoted, "tracker", false); err != nil || !strings.HasSuffix(out, "enabled = false\n") {
		t.Fatalf("quoted table: %q %v", out, err)
	}
	multiline := "[mcp_servers.tool]\ncommand = \"x\"\nargs = [\"\"\"\nenabled = false\n\"\"\"]\nenabled = true\n"
	if out, err := setCodexEnabled(multiline, "tool", true); err == nil {
		t.Fatalf("an edit inside an argument must be refused:\n%s", out)
	}
	if _, err := setCodexEnabled(config, "missing", false); err == nil {
		t.Fatal("an undeclared server must be refused")
	}
}

func TestAddRunsTheHarnessCLIAsTheComputer(t *testing.T) {
	var ran [][]string
	home := t.TempDir()
	config := filepath.Join(home, "config.toml")
	if err := os.WriteFile(config, []byte("model = \"o3\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	s := New(Deps{
		Binary: func(context.Context, domain.AgentHarness) (string, error) { return "cli", nil },
		AccountEnv: func(context.Context, domain.AgentHarness) (map[string]string, error) {
			t.Fatal("writes must not use the account")
			return nil, nil
		},
		CodexHome: home,
	})
	s.run = func(_ context.Context, _ []string, argv ...string) ([]byte, error) {
		ran = append(ran, argv)
		return nil, nil
	}
	ctx := context.Background()
	for _, add := range []struct {
		h            domain.AgentHarness
		name, target string
	}{
		{domain.HarnessClaudeCode, "srv", "https://x/mcp?key=a&mode=b"},
		{domain.HarnessClaudeCode, "srv", `node "/Users/me/My Server/index.js"`},
		{domain.HarnessCodex, "srv", "https://x/mcp"},
		{domain.HarnessCodex, "local", "npx -y srv"},
	} {
		if err := s.Add(ctx, add.h, add.name, add.target); err != nil {
			t.Fatal(err)
		}
	}
	want := [][]string{
		{"cli", "mcp", "add", "-s", "user", "-t", "http", "srv", "https://x/mcp?key=a&mode=b"},
		{"cli", "mcp", "add", "-s", "user", "srv", "--", "node", "/Users/me/My Server/index.js"},
		{"cli", "mcp", "add", "local", "--", "npx", "-y", "srv"},
	}
	if !slices.EqualFunc(ran, want, slices.Equal) {
		t.Fatalf("ran %q, want %q", ran, want)
	}
	text, _ := os.ReadFile(config)
	if !strings.Contains(string(text), "model = \"o3\"\n\n[mcp_servers.srv]\nurl = 'https://x/mcp'\n") {
		t.Fatalf("a Codex URL server is written without starting a sign-in:\n%s", text)
	}
	if err := s.Add(ctx, domain.HarnessCodex, "srv", "npx other"); !errors.Is(err, ErrExists) {
		t.Fatalf("an existing Codex name = %v, want ErrExists", err)
	}
	if err := s.Add(ctx, domain.HarnessCodex, "two words", "https://x"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a Codex name that is not a bare key = %v", err)
	}
	if err := s.Add(ctx, domain.HarnessClaudeCode, "-s", "x"); err == nil {
		t.Fatal("a flag-like name must be refused")
	}
	if err := s.Add(ctx, domain.HarnessClaudeCode, "srv", `node "unclosed`); !errors.Is(err, ErrInvalid) {
		t.Fatalf("an unbalanced quote = %v", err)
	}
	if err := s.Add(ctx, "gemini", "srv", "x"); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("other harness = %v", err)
	}
}

func TestClaudeRemoveOnlyForTheComputersOwnDefinition(t *testing.T) {
	config := filepath.Join(t.TempDir(), ".claude.json")
	shared := `{"mcpServers":{"linear":{"type":"http","url":"https://mcp.linear.app/mcp"},"cua-driver":{"command":"/elsewhere/cua-driver","args":["mcp"]}}}`
	if err := os.WriteFile(config, []byte(shared), 0o600); err != nil {
		t.Fatal(err)
	}
	s := New(Deps{
		Binary:       func(context.Context, domain.AgentHarness) (string, error) { return "claude", nil },
		ClaudeConfig: config,
	})
	s.run = func(context.Context, []string, ...string) ([]byte, error) { return []byte(claudeList), nil }
	servers, err := s.List(context.Background(), domain.HarnessClaudeCode)
	if err != nil {
		t.Fatal(err)
	}
	removable := map[string]bool{}
	for _, server := range servers {
		removable[server.Name] = server.CanRemove
	}
	if !removable["linear"] || removable["cua-driver"] || removable["broken"] {
		t.Fatalf("removable = %v; want only the server the computer's config defines the same way", removable)
	}
}

type fakePTY struct {
	io.Reader
	out    *io.PipeWriter
	typed  chan string
	closed chan struct{}
}

func (f *fakePTY) Write(b []byte) (int, error) { f.typed <- string(b); return len(b), nil }
func (f *fakePTY) Resize(uint16, uint16) error { return nil }
func (f *fakePTY) Close() error                { return nil }

func TestSignInTypesTheReturnAddressIntoTheCLI(t *testing.T) {
	r, w := io.Pipe()
	pty := &fakePTY{Reader: r, out: w, typed: make(chan string, 1)}
	var spawned []string
	var checked, checkedEnv []string
	account := "/acct"
	s := New(Deps{
		Binary: func(context.Context, domain.AgentHarness) (string, error) { return "claude", nil },
		AccountEnv: func(context.Context, domain.AgentHarness) (map[string]string, error) {
			defer func() { account = "/switched" }()
			return map[string]string{"CLAUDE_CONFIG_DIR": account}, nil
		},
		Spawn: func(_ context.Context, argv, env []string) (ports.Stream, error) {
			spawned = argv
			if !slices.Contains(env, "CLAUDE_CONFIG_DIR=/acct") {
				t.Errorf("sign-in must run as the account: %v", env)
			}
			return pty, nil
		},
	})
	s.run = func(_ context.Context, env []string, argv ...string) ([]byte, error) {
		checked, checkedEnv = argv, env
		return []byte("plugin:context7:context7:\n  Scope: Dynamic config\n  Status: \u2714 Connected\n"), nil
	}
	link := "https://auth.example/authorize?client_id=c&redirect_uri=http%3A%2F%2Flocalhost%3A5994%2Fcallback&state=s"
	go func() {
		_, _ = io.WriteString(w, "Visit this URL to authorize:\r\n  \x1b]8;;"+link[:60])
		_, _ = io.WriteString(w, link[60:]+"\x07\x1b[94m"+link+"\x1b[39m\x1b]8;;\x07\r\nOr paste the redirect URL here: ")
	}()
	ctx := context.Background()
	open, err := s.StartSignIn(ctx, domain.HarnessClaudeCode, "plugin:context7:context7")
	if err != nil {
		t.Fatal(err)
	}
	if open.AuthorizationURL != link || !open.NeedsAddress || strings.Join(spawned, " ") != "claude mcp login plugin:context7:context7 --no-browser" {
		t.Fatalf("open = %+v, spawned %v", open, spawned)
	}
	if _, err := s.FinishSignIn(ctx, open.ID, "http://localhost:5994/callback\nrm"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("a multi-line address = %v, want ErrInvalid", err)
	}
	go func() {
		if got := <-pty.typed; got != "http://localhost:5994/callback?code=c1&state=s\r" {
			t.Errorf("typed %q", got)
		}
		_, _ = io.WriteString(w, "\r\nAuthentication successful.\r\n")
		_ = w.Close()
	}()
	done, err := s.FinishSignIn(ctx, open.ID, " http://localhost:5994/callback?code=c1&state=s ")
	if err != nil {
		t.Fatal(err)
	}
	if done.NeedsAddress || done.Error != "" || !strings.Contains(done.Output, "Authentication successful.") || strings.Join(checked, " ") != "claude mcp get plugin:context7:context7" {
		t.Fatalf("done = %+v, checked %v", done, checked)
	}
	if !slices.Contains(checkedEnv, "CLAUDE_CONFIG_DIR=/acct") {
		t.Fatalf("the check must read the account that signed in: %v", checkedEnv)
	}
	if state, err := s.SignInState(open.ID); err != nil || state.NeedsAddress {
		t.Fatalf("finished sign-in state = %+v, %v", state, err)
	}
	if _, err := s.SignInState("gone"); !errors.Is(err, ErrSignInUnknown) {
		t.Fatalf("unknown sign-in = %v, want ErrSignInUnknown", err)
	}
}

func TestSignInReportsWhatTheAgentSaysAfterTheCLIEnds(t *testing.T) {
	r, w := io.Pipe()
	pty := &fakePTY{Reader: r, out: w, typed: make(chan string, 1)}
	s := New(Deps{
		Binary: func(context.Context, domain.AgentHarness) (string, error) { return "codex", nil },
		Spawn:  func(context.Context, []string, []string) (ports.Stream, error) { return pty, nil },
	})
	s.run = func(context.Context, []string, ...string) ([]byte, error) {
		return []byte(`[{"name":"tracker","auth_status":"not_logged_in"}]`), nil
	}
	go func() {
		_, _ = io.WriteString(w, "Authorize at https://auth.example/a?redirect_uri=http%3A%2F%2F127.0.0.1%3A9%2Fcb\n")
		_ = w.Close()
	}()
	open, err := s.StartSignIn(context.Background(), domain.HarnessCodex, "tracker")
	if err != nil {
		t.Fatal(err)
	}
	for open.NeedsAddress {
		if open, err = s.SignInState(open.ID); err != nil {
			t.Fatal(err)
		}
	}
	if open.Error == "" {
		t.Fatalf("a CLI that ended while Codex still reports the server signed out must not count as signed in: %+v", open)
	}
}
