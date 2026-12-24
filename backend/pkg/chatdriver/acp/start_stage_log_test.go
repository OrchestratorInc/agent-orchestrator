package acp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	startStageEnvSecret    = "example-env-secret"
	startStageBrowserToken = "brt-9f8e7d"
)

// startStageLine returns the single start-stage log line for stage.
func startStageLine(t *testing.T, logs string, stage string) string {
	t.Helper()
	var found []string
	for _, line := range strings.Split(logs, "\n") {
		if strings.Contains(line, `msg="chat: ACP start stage"`) && strings.Contains(line, " stage="+stage+" ") {
			found = append(found, line)
		}
	}
	if len(found) != 1 {
		t.Fatalf("want one %s start-stage line, got %d in:\n%s", stage, len(found), logs)
	}
	return found[0]
}

func assertLineHas(t *testing.T, line string, want ...string) {
	t.Helper()
	for _, w := range want {
		if !strings.Contains(line, w) {
			t.Errorf("log line missing %q:\n%s", w, line)
		}
	}
}

func assertLineLacks(t *testing.T, line string, unwanted ...string) {
	t.Helper()
	for _, u := range unwanted {
		if strings.Contains(line, u) {
			t.Errorf("log line leaks %q:\n%s", u, line)
		}
	}
}

func TestLogStartStageClassifiesAndRedactsErrors(t *testing.T) {
	long := strings.Repeat("word ", 300)
	tests := []struct {
		name   string
		err    error
		want   []string
		unwant []string
	}{
		{
			name:   "success",
			want:   []string{"level=INFO", "outcome=ok"},
			unwant: []string{"error="},
		},
		{
			name:   "reconnect finds no host",
			err:    fmt.Errorf("resume: %w", ports.ErrChatHostNotRunning),
			want:   []string{"level=INFO", "outcome=host_not_running"},
			unwant: []string{"error=", "outcome=error"},
		},
		{
			name: "real failure carries redacted cause",
			err: errors.New("provider exited: key " + startStageEnvSecret +
				" rejected; Authorization: Bearer abc.def; token=plain-token-xyz"),
			want:   []string{"level=WARN", "outcome=error", "provider exited", "[REDACTED]", "token=[redacted]"},
			unwant: []string{startStageEnvSecret, "abc.def", "plain-token-xyz"},
		},
		{
			name: "provider JSON-RPC message stays readable",
			err: errors.New(`ACP initialize: {"code":-32000,"message":"Authentication required: ` +
				`provider returned 401 for this workspace configuration"}`),
			want:   []string{"level=WARN", "Authentication required: provider returned 401 for this workspace configuration"},
			unwant: []string{"[text]"},
		},
		{
			name:   "short provider message keeps its redacted env value",
			err:    errors.New(`ACP initialize: {"code":-32000,"message":"bad key ` + startStageEnvSecret + `"}`),
			want:   []string{"level=WARN", "bad key [REDACTED]"},
			unwant: []string{startStageEnvSecret, "[text]"},
		},
		{
			name: "session identity values are not redacted",
			err: errors.New("HTTP 401 from provider; invalid config /w/worktrees/ao/ao-1/opencode.json: line 12; " +
				"browser token " + startStageBrowserToken),
			want:   []string{"level=WARN", "HTTP 401 from provider", "/w/worktrees/ao/ao-1/opencode.json: line 12", "browser token [REDACTED]"},
			unwant: []string{startStageBrowserToken},
		},
		{
			name:   "short env flags leave versions and opaque tokens intact",
			err:    errors.New("opencode 1.18.18: HTTP 401 from provider; blob 0123456789abcdef0123456789abcdef01"),
			want:   []string{"level=WARN", "opencode 1.18.18", "HTTP 401 from provider", "blob [opaque]"},
			unwant: []string{"[REDACTED]", "0123456789abcdef"},
		},
		{
			name:   "long cause is truncated",
			err:    errors.New(long),
			want:   []string{"level=WARN", "outcome=error", "…"},
			unwant: []string{long},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var logs bytes.Buffer
			driver := New(Config{Harness: domain.HarnessClaudeCode}, slog.New(slog.NewTextHandler(&logs, nil)))
			driver.logStartStage(LaunchConfig{
				SessionID: "ao-1", Env: map[string]string{
					"ANTHROPIC_API_KEY": startStageEnvSecret, "AO_AGENT_BROWSER_TOKEN": startStageBrowserToken,
					"AO_SESSION_ID": "ao-1", "AO_PROJECT_ID": "ao", "ao_issue_id": "1", "AO_DESKTOP_APP": "1",
				},
			}, "process_open", time.Now(), tt.err)
			line := startStageLine(t, logs.String(), "process_open")
			assertLineHas(t, line, tt.want...)
			assertLineLacks(t, line, tt.unwant...)
		})
	}
}

func TestStartStageErrorStaysWithinBoundAtRuneBoundary(t *testing.T) {
	if got := startStageError(errors.New("short failure"), nil, nil); got != "short failure" {
		t.Fatalf("short error changed: %q", got)
	}
	// Each prefix shifts the cut to a different byte of a three-byte rune.
	for _, prefix := range []string{"", "a", "ab"} {
		got := startStageError(errors.New(prefix+strings.Repeat("€", 400)), nil, nil)
		if len(got) > maxStartStageErrorBytes {
			t.Errorf("prefix %q: %d bytes, want at most %d", prefix, len(got), maxStartStageErrorBytes)
		}
		if !utf8.ValidString(got) {
			t.Errorf("prefix %q: truncated error is not valid UTF-8", prefix)
		}
		if !strings.HasSuffix(got, "…") {
			t.Errorf("prefix %q: truncated error lacks the ellipsis", prefix)
		}
	}
}

// The startup health check after a daemon restart reconnects without a live
// host. That is an expected outcome and must not read as a failed start.
func TestReconnectMissingHostLogsExpectedOutcome(t *testing.T) {
	var logs bytes.Buffer
	driver := New(Config{Harness: domain.HarnessClaudeCode, Launch: func(context.Context, LaunchConfig) (Launch, error) {
		t.Fatal("health check tried to launch ACP provider")
		return Launch{}, nil
	}}, slog.New(slog.NewTextHandler(&logs, nil)))
	_, err := driver.Reconnect(context.Background(), ports.ChatResumeConfig{
		SessionID: "stopped", ProviderConversationID: "native", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
	})
	if !errors.Is(err, ports.ErrChatHostNotRunning) {
		t.Fatalf("error=%v", err)
	}
	line := startStageLine(t, logs.String(), "process_open")
	assertLineHas(t, line, "level=INFO", "outcome=host_not_running")
	assertLineLacks(t, logs.String(), "level=WARN", "outcome=error")
}

// A real startup failure names its cause without leaking launch secrets.
func TestStartFailureLogsRedactedCause(t *testing.T) {
	var logs bytes.Buffer
	driver := New(Config{Harness: domain.HarnessClaudeCode, Launch: func(context.Context, LaunchConfig) (Launch, error) {
		return Launch{Command: "fake"}, nil
	}}, slog.New(slog.NewTextHandler(&logs, nil)))
	driver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return nil, errors.New("host exited before ready: ANTHROPIC_API_KEY=" + startStageEnvSecret)
	}
	_, err := driver.Start(context.Background(), ports.ChatStartConfig{
		SessionID: "failing", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		Env: map[string]string{"ANTHROPIC_API_KEY": startStageEnvSecret},
	})
	if !errors.Is(err, ports.ErrChatDriverUnavailable) {
		t.Fatalf("error=%v", err)
	}
	for _, stage := range []string{"process_open", "connect"} {
		line := startStageLine(t, logs.String(), stage)
		assertLineHas(t, line, "level=WARN", "outcome=error", "host exited before ready")
		assertLineLacks(t, line, startStageEnvSecret)
	}
}

// Credentials prepared at launch are not in the session env, but a failure can
// still echo them. Short prepared flags such as AO_FORK=1 are not redacted.
func TestStartFailureRedactsPreparedCredentials(t *testing.T) {
	const preparedKey, launchToken = "fresh-key-123", "ghs-launch-tok"
	tests := []struct {
		name      string
		launchErr error
		hostErr   error
	}{
		{name: "launch error echoes a prepared key", launchErr: errors.New("provider rejected " + preparedKey + " with HTTP 401")},
		{name: "host error echoes a launch token", hostErr: errors.New("host exited: " + launchToken + " rejected with HTTP 401")},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var logs bytes.Buffer
			driver := New(Config{Harness: domain.HarnessClaudeCode, Launch: func(context.Context, LaunchConfig) (Launch, error) {
				if tt.launchErr != nil {
					return Launch{}, tt.launchErr
				}
				return Launch{Command: "fake", Env: map[string]string{"GH_TOKEN": launchToken}}, nil
			}}, slog.New(slog.NewTextHandler(&logs, nil)))
			driver.connectHost = func(ctx context.Context, cfg persistenthost.Config) (*persistenthost.Transport, error) {
				if _, err := cfg.Prepare(ctx); err != nil {
					return nil, err
				}
				return nil, tt.hostErr
			}
			_, err := driver.Start(context.Background(), ports.ChatStartConfig{
				SessionID: "failing", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
				PrepareEnv: func(context.Context) (map[string]string, error) {
					return map[string]string{"OPENAI_API_KEY": preparedKey, "AO_FORK": "1"}, nil
				},
			})
			if err == nil {
				t.Fatal("Start succeeded")
			}
			for _, stage := range []string{"process_open", "connect"} {
				line := startStageLine(t, logs.String(), stage)
				assertLineHas(t, line, "level=WARN", "[REDACTED]", "HTTP 401")
				assertLineLacks(t, line, preparedKey, launchToken)
			}
		})
	}
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestForkResumeFailureRedactsPreparedCredentials(t *testing.T) {
	const preparedKey = "fresh-key-123"
	var logs lockedBuffer
	agent := &fakeAgent{
		forkID: "child", failLoadFrom: 1, failLoadErr: errors.New("provider rejected " + preparedKey + " with HTTP 401"),
		capabilities: &acpsdk.AgentCapabilities{LoadSession: true, SessionCapabilities: acpsdk.SessionCapabilities{Fork: &acpsdk.SessionForkCapabilities{}}},
	}
	driver := forkTestDriver(agent)
	driver.log = slog.New(slog.NewTextHandler(&logs, nil))
	open := driver.openProcess
	driver.openProcess = func(ctx context.Context, cfg LaunchConfig, prepare func(context.Context) (map[string]string, error)) (*process, error) {
		cfg.secrets.add(map[string]string{"OPENAI_API_KEY": preparedKey})
		return open(ctx, cfg, prepare)
	}
	if _, err := driver.ForkIntoHost(t.Context(), "owned:parent", "", ports.ChatStartConfig{WorkspacePath: t.TempDir()}); err == nil {
		t.Fatal("fork succeeded")
	}
	line := startStageLine(t, logs.String(), "session_load")
	assertLineHas(t, line, "level=WARN", "[REDACTED]", "HTTP 401")
	assertLineLacks(t, line, preparedKey)
}
