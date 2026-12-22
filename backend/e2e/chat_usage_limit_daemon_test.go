//go:build !windows

package e2e

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

const usageLimitTrigger = "AO_USAGE_LIMIT_TRIGGER"

type usageLimitDelivery struct {
	Harness  string    `json:"harness"`
	Text     string    `json:"text"`
	At       time.Time `json:"at"`
	ResetsAt time.Time `json:"resetsAt,omitempty"`
}

type fixtureClaudeOptions struct {
	SettingSources []string `json:"settingSources"`
	StrictMCP      *bool    `json:"strictMcpConfig"`
	PermissionMode string   `json:"permissionMode"`
}

// TestFakeUsageLimitProvider is a native ACP/Codex peer launched by disposable
// executable shims. Only this provider boundary is fake: the parent tests run
// the real daemon binary, detached hosts, SQLite, HTTP, CDC, and startup ticker.
func TestFakeUsageLimitProvider(t *testing.T) {
	harness := os.Getenv("AO_E2E_USAGE_PROVIDER")
	if harness == "" {
		return
	}
	if err := serveUsageLimitProvider(harness); err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
	os.Exit(0)
}

func serveUsageLimitProvider(harness string) error {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 4096), 4<<20)
	encoder := json.NewEncoder(os.Stdout)
	write := func(frame any) error { return encoder.Encode(frame) }
	reply := func(id json.RawMessage, result any) error {
		return write(map[string]any{"jsonrpc": "2.0", "id": id, "result": result})
	}
	notify := func(method string, params any) error {
		return write(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
	}
	nativeSession := uuid.NewString()
	nativeThread := uuid.NewString()
	attempts := make(map[string]int)
	resets := make(map[string]time.Time)
	turns := 0
	for scanner.Scan() {
		var request struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Meta struct {
					ClaudeCode struct{ Options fixtureClaudeOptions }
				} `json:"_meta"`
				Sandbox, ApprovalPolicy string
				Ephemeral               bool
				SessionID               string                  `json:"sessionId"`
				ThreadID                string                  `json:"threadId"`
				Prompt                  []struct{ Text string } `json:"prompt"`
				Input                   []struct{ Text string } `json:"input"`
			} `json:"params"`
		}
		if err := json.Unmarshal(scanner.Bytes(), &request); err != nil {
			return err
		}
		if len(request.ID) == 0 {
			continue
		}
		switch request.Method {
		case "_ao/session/background_tasks":
			if err := reply(request.ID, map[string]any{"tasks": []any{}, "ready": true}); err != nil {
				return err
			}
		case "initialize":
			result := any(map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{"sessionCapabilities": map[string]any{"resume": map[string]any{}}}, "authMethods": []any{}})
			if harness == "codex" {
				result = map[string]any{"userAgent": "ao/quota-fixture", "codexHome": os.Getenv("CODEX_HOME")}
			}
			if err := reply(request.ID, result); err != nil {
				return err
			}
		case "session/new", "session/load", "session/resume":
			if request.Method != "session/new" && request.Params.SessionID != "" {
				nativeSession = request.Params.SessionID
			}
			if id, err := uuid.Parse(nativeSession); err == nil {
				options, _ := json.Marshal(request.Params.Meta.ClaudeCode.Options)
				if err := os.WriteFile(os.Getenv("AO_E2E_USAGE_CALLS")+"."+id.String(), options, 0o600); err != nil {
					return err
				}
			}
			if err := reply(request.ID, map[string]any{"sessionId": nativeSession}); err != nil {
				return err
			}
		case "model/list":
			if err := reply(request.ID, map[string]any{"data": []any{map[string]any{"id": "fixture-model", "displayName": "Fixture model", "isDefault": true}}}); err != nil {
				return err
			}
		case "account/read":
			if err := reply(request.ID, map[string]any{"account": map[string]any{"type": "apiKey"}, "requiresOpenaiAuth": true}); err != nil {
				return err
			}
		case "account/rateLimits/read":
			if err := reply(request.ID, map[string]any{"rateLimits": map[string]any{"limitId": "codex", "primary": map[string]any{"usedPercent": 0}, "secondary": nil}}); err != nil {
				return err
			}
		case "thread/start", "thread/resume", "thread/read":
			if request.Method != "thread/start" && request.Params.ThreadID != "" {
				nativeThread = request.Params.ThreadID
			}
			if id, err := uuid.Parse(nativeThread); err == nil && request.Method != "thread/read" {
				launch := fmt.Sprintf("%s sandbox=%q approval=%q ephemeral=%t", os.Getenv("AO_FIXTURE_TRUST"), request.Params.Sandbox, request.Params.ApprovalPolicy, request.Params.Ephemeral)
				if err := os.WriteFile(os.Getenv("AO_E2E_USAGE_CALLS")+"."+id.String(), []byte(launch), 0600); err != nil {
					return err
				}
			}
			if err := reply(request.ID, map[string]any{"thread": map[string]any{"id": nativeThread, "turns": []any{}}, "model": "fixture-model"}); err != nil {
				return err
			}
		case "session/prompt", "turn/start":
			var text string
			for _, content := range request.Params.Prompt {
				text += content.Text
			}
			for _, content := range request.Params.Input {
				text += content.Text
			}
			triggered := strings.Contains(text, usageLimitTrigger)
			refused := false
			if triggered {
				attempts[text]++
				refused = attempts[text] == 1
				if refused {
					delay := 2000
					fields := strings.Fields(text)
					for i, field := range fields {
						if field == usageLimitTrigger && i+1 < len(fields) {
							delay, _ = strconv.Atoi(fields[i+1])
							break
						}
					}
					// Native Codex reset metadata has Unix-second precision. Round up
					// so a two-second request never resumes earlier than two seconds.
					resets[text] = time.Now().Add(time.Duration(delay)*time.Millisecond + time.Second - time.Nanosecond).Truncate(time.Second).UTC()
				}
				log, err := os.OpenFile(os.Getenv("AO_E2E_USAGE_CALLS"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
				if err != nil {
					return err
				}
				err = json.NewEncoder(log).Encode(usageLimitDelivery{Harness: harness, Text: text, At: time.Now().UTC(), ResetsAt: resets[text]})
				_ = log.Close()
				if err != nil {
					return err
				}
			}
			if harness == "claude-code" {
				result := map[string]any{"stopReason": "end_turn"}
				if refused {
					if err := notify("session/update", map[string]any{"sessionId": nativeSession, "update": map[string]any{
						"sessionUpdate": "usage_update", "used": 1, "size": 200000,
						"_meta": map[string]any{"_claude/rateLimit": map[string]any{
							"status": "rejected", "rateLimitType": "five_hour", "resetsAt": resets[text].Unix(),
							"overageStatus": "rejected", "isUsingOverage": false,
						}},
					}}); err != nil {
						return err
					}
					zone, err := time.LoadLocation("Asia/Calcutta")
					if err != nil {
						return err
					}
					clock := resets[text].In(zone).Format("3:04pm")
					if resets[text].Minute() == 0 {
						clock = resets[text].In(zone).Format("3pm")
					}
					result["_meta"] = map[string]any{"jetbrains": map[string]any{"air": map[string]any{"version": 1, "sessionFailure": map[string]any{
						"id": "quota-refusal", "revision": 1, "category": "limit", "severity": "error",
						"title": "You've hit your 5-hour limit · resets " + clock + " (Asia/Calcutta)", "actions": []any{},
					}}}}
				} else if err := notify("session/update", map[string]any{"sessionId": nativeSession, "update": map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "AUTOMATIC-RESUME-COMPLETED"}}}); err != nil {
					return err
				}
				if err := reply(request.ID, result); err != nil {
					return err
				}
				continue
			}
			turns++
			id := fmt.Sprintf("native-turn-%d", turns)
			turn := map[string]any{"id": id, "status": "inProgress", "items": []any{}}
			if err := reply(request.ID, map[string]any{"turn": turn}); err != nil {
				return err
			}
			if err := notify("turn/started", map[string]any{"threadId": nativeThread, "turn": turn}); err != nil {
				return err
			}
			turn["status"] = "completed"
			if refused {
				if err := notify("account/rateLimits/updated", map[string]any{"rateLimits": map[string]any{"limitId": "codex", "primary": map[string]any{"usedPercent": 100, "resetsAt": resets[text].Unix()}, "secondary": nil}}); err != nil {
					return err
				}
				turn["status"] = "failed"
				failure := map[string]any{"message": "You've hit your usage limit. Please try again later.", "codexErrorInfo": "usageLimitExceeded"}
				// Exercise the native terminal-notification fallback: the final
				// failed completion deliberately has no attached TurnError.
				if err := notify("error", map[string]any{"threadId": nativeThread, "turnId": id, "willRetry": false, "error": failure}); err != nil {
					return err
				}
			} else if err := notify("item/completed", map[string]any{"threadId": nativeThread, "turnId": id, "item": map[string]any{"id": "answer-" + id, "type": "agentMessage", "text": "AUTOMATIC-RESUME-COMPLETED"}}); err != nil {
				return err
			}
			if err := notify("turn/completed", map[string]any{"threadId": nativeThread, "turn": turn}); err != nil {
				return err
			}
		default:
			if err := reply(request.ID, map[string]any{}); err != nil {
				return err
			}
		}
	}
	return scanner.Err()
}

type usageLimitDaemonFixture struct {
	project   string
	daemon    *daemon
	sessions  map[string]string
	callsPath string
	mu        sync.Mutex
	markers   map[string]string
}

func newUsageLimitDaemonFixture(t *testing.T) *usageLimitDaemonFixture {
	t.Helper()
	binDir := t.TempDir()
	testBinary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	callsPath := filepath.Join(t.TempDir(), "provider-deliveries.jsonl")
	for name, script := range map[string]string{
		"codex": "#!/bin/sh\nwhile [ \"$1\" = '-c' ]; do case \"$2\" in projects=*) export AO_FIXTURE_TRUST=\"$2\"; if [ -r \"$CODEX_HOME/memories/MEMORY.md\" ] && [ -r \"$CODEX_HOME/skills/demo/SKILL.md\" ] && [ -r AGENTS.md ]; then export AO_FIXTURE_TRUST=\"$2 profile-visible\"; fi ;; esac; shift 2; done\ncase \"$1\" in\n app-server)\n  if [ \"$2\" = 'generate-json-schema' ]; then\n   while [ \"$1\" != '--out' ]; do shift; done\n   printf '%s\\n' '{\"enum\":[\"account/read\",\"account/rateLimits/read\",\"account/updated\"]}' > \"$2/fixture.json\"\n   exit 0\n  fi\n  export AO_E2E_USAGE_PROVIDER=codex; exec \"$AO_E2E_TEST_BINARY\" -test.run='^TestFakeUsageLimitProvider$' ;;\n login) printf 'Logged in using an API key\\n' ;;\n --version) printf 'codex-cli 0.162.1\\n' ;;\n *) exit 2 ;;\nesac\n",
		"claude": `#!/bin/sh
case "$1" in
 auth) printf '%s\n' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}' ;;
 --version) printf '2.1.12 (Claude Code)\n' ;;
 *)
  flags=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --session-id|--resume) action="$1"; id="$2"; shift ;;
      --permission-mode|--setting-sources|--settings) flags="$flags $1 $2"; shift ;;
      --strict-mcp-config) flags="$flags $1" ;;
      --) break ;;
    esac
    shift
  done
  case "$id" in ''|*[!0-9a-f-]*) exit 2;; esac
  dir="$CLAUDE_CONFIG_DIR/projects/fixture"
  mkdir -p "$dir"
  printf '{"type":"user","sessionId":"%s","message":{"role":"user","content":"fixture"}}\n' "$id" > "$dir/$id.jsonl"
  test -r "$CLAUDE_CONFIG_DIR/skills/demo/SKILL.md" && test -r "$CLAUDE_CONFIG_DIR/projects/fixture/memory/MEMORY.md" && test -r CLAUDE.md && flags="$flags profile-visible"
  printf '%s %s\n' "$PWD" "$flags" > "$AO_E2E_USAGE_CALLS.$id$action"
  printf '{"session_id":"%s","hook_event_name":"Stop","last_assistant_message":"done"}\n' "$id" | ao hooks claude-code stop
  printf '⏺ done\n❯ '
  while read -r line; do printf '%s\n' "$line" >> "$AO_E2E_USAGE_CALLS.$id-input"; printf '⏺ done\n❯ '; done ;;
esac
`,
		"claude-acp": "#!/bin/sh\nexport AO_E2E_USAGE_PROVIDER=claude-code\nexec \"$AO_E2E_TEST_BINARY\" -test.run='^TestFakeUsageLimitProvider$'\n",
	} {
		script = strings.Replace(script, "#!/bin/sh\n", "#!/bin/sh\nexport AO_E2E_TEST_BINARY="+quoteFixturePath(testBinary)+" AO_E2E_USAGE_CALLS="+quoteFixturePath(callsPath)+"\n", 1)
		if err := os.WriteFile(filepath.Join(binDir, name), []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("AO_E2E_TEST_BINARY", testBinary)
	t.Setenv("AO_CLAUDE_ACP_COMMAND", filepath.Join(binDir, "claude-acp"))
	t.Setenv("CLAUDE_MODEL_CONFIG", `{"availableModels":["fixture-model"]}`)
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	codexHome := t.TempDir()
	// The real daemon enrolls and validates its isolated device account through
	// the native account/read peer above. This value is intentionally not a key.
	if err := os.WriteFile(filepath.Join(codexHome, "auth.json"), []byte(`{"OPENAI_API_KEY":"fixture-not-a-real-api-key"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CODEX_HOME", codexHome)
	for _, name := range []string{"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"} {
		t.Setenv(name, "")
	}

	t.Setenv("AO_E2E_USAGE_CALLS", callsPath)
	d := startDaemon(t, t.TempDir())
	project := seedProject(t, d, "usage-limit-daemon")
	fixture := &usageLimitDaemonFixture{project: project, daemon: d, callsPath: callsPath, sessions: make(map[string]string), markers: make(map[string]string)}
	for _, harness := range []string{"claude-code", "codex"} {
		session := spawn(t, d, map[string]any{"projectId": project, "kind": "worker", "harness": harness, "mode": "chat", "prompt": "Complete the warmup."}).Session.ID
		d.awaitConversation(session, 30*time.Second, harness+" fixture warmup", func(s snapshot) bool {
			return len(s.Turns) == 1 && s.Turns[0].State == "completed" && s.Controller == "ready"
		})
		fixture.sessions[harness] = session
	}
	return fixture
}

type usageLimitTriggerResult struct {
	SessionID string `json:"sessionId"`
	TurnID    string `json:"turnId"`
}

func (f *usageLimitDaemonFixture) trigger(session string, delay int) (usageLimitTriggerResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	marker := fmt.Sprintf("%s %d %d", usageLimitTrigger, delay, time.Now().UnixNano())
	result := usageLimitTriggerResult{SessionID: session}
	var raw json.RawMessage
	status, err := f.daemon.call("POST", "/sessions/"+session+"/conversation/messages", map[string]any{"text": marker, "clientMessageId": marker}, &raw)
	if err != nil {
		return result, fmt.Errorf("trigger request: %w", err)
	}
	if status != http.StatusAccepted {
		return result, fmt.Errorf("trigger status=%d response=%s", status, raw)
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return result, err
	}
	f.markers[session] = marker
	return result, nil
}

type usageLimitFixtureStats struct {
	Deliveries       int        `json:"deliveries"`
	RetryDeliveries  int        `json:"retryDeliveries"`
	ResetsAt         *time.Time `json:"resetsAt,omitempty"`
	RetryDeliveredAt *time.Time `json:"retryDeliveredAt,omitempty"`
}

func (f *usageLimitDaemonFixture) stats(session string) (usageLimitFixtureStats, error) {
	f.mu.Lock()
	marker := f.markers[session]
	f.mu.Unlock()
	var stats usageLimitFixtureStats
	if marker == "" {
		return stats, nil
	}
	data, err := os.ReadFile(f.callsPath)
	if os.IsNotExist(err) {
		return stats, nil
	}
	if err != nil {
		return stats, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		var delivery usageLimitDelivery
		if json.Unmarshal([]byte(line), &delivery) != nil || !strings.Contains(delivery.Text, marker) {
			continue
		}
		stats.Deliveries++
		if stats.ResetsAt == nil {
			reset := delivery.ResetsAt
			stats.ResetsAt = &reset
		} else {
			at := delivery.At
			stats.RetryDeliveredAt = &at
			stats.RetryDeliveries++
		}
	}
	return stats, nil
}

type usageLimitDaemonSnapshot struct {
	Controller string `json:"controller"`
	Turns      []struct {
		ID            string `json:"id"`
		State         string `json:"state"`
		RetryOfTurnID string `json:"retryOfTurnId"`
		UsageLimit    *struct {
			ResetsAt   time.Time `json:"resetsAt"`
			AutoResume bool      `json:"autoResume"`
		} `json:"usageLimit"`
	} `json:"turns"`
}

func TestUsageLimitDaemonAutomaticallyResumesBothProviders(t *testing.T) {
	f := newUsageLimitDaemonFixture(t)
	for _, harness := range []string{"claude-code", "codex"} {
		t.Run(harness, func(t *testing.T) {
			session := f.sessions[harness]
			triggered, err := f.trigger(session, 2000)
			if err != nil {
				t.Fatal(err)
			}
			var before usageLimitDaemonSnapshot
			deadline := time.Now().Add(10 * time.Second)
			for time.Now().Before(deadline) {
				f.daemon.mustCall("GET", "/sessions/"+session+"/conversation", http.StatusOK, nil, &before)
				if len(before.Turns) == 2 && before.Turns[1].State == "failed" && before.Turns[1].UsageLimit != nil && before.Controller == "ready" {
					break
				}
				time.Sleep(20 * time.Millisecond)
			}
			if len(before.Turns) != 2 || before.Turns[1].ID != triggered.TurnID || before.Turns[1].UsageLimit == nil || before.Turns[1].UsageLimit.ResetsAt.IsZero() {
				t.Fatalf("native quota did not become durable failure: %+v\n%s", before, f.daemon.tailLog())
			}
			reset := before.Turns[1].UsageLimit.ResetsAt
			if !reset.After(time.Now()) {
				t.Fatal("quota fixture deadline elapsed before HTTP opt-in")
			}
			f.daemon.mustCall("PATCH", "/sessions/"+session+"/conversation/turns/"+triggered.TurnID+"/auto-resume", http.StatusNoContent, map[string]any{"enabled": true}, nil)
			for time.Now().Before(reset) {
				stats, err := f.stats(session)
				if err != nil || stats.Deliveries != 1 || stats.RetryDeliveries != 0 {
					t.Fatalf("dispatch before native reset: %+v, %v", stats, err)
				}
				time.Sleep(20 * time.Millisecond)
			}
			deadline = time.Now().Add(10 * time.Second)
			var after usageLimitDaemonSnapshot
			for time.Now().Before(deadline) {
				f.daemon.mustCall("GET", "/sessions/"+session+"/conversation", http.StatusOK, nil, &after)
				if len(after.Turns) == 3 && after.Turns[2].State == "completed" {
					break
				}
				time.Sleep(30 * time.Millisecond)
			}
			if len(after.Turns) != 3 || after.Turns[2].RetryOfTurnID != triggered.TurnID || after.Turns[2].State != "completed" || after.Turns[1].UsageLimit == nil || after.Turns[1].UsageLimit.AutoResume {
				t.Fatalf("daemon ticker did not consume consent for one retry: %+v\n%s", after, f.daemon.tailLog())
			}
			// Observe another scheduler tick; consent must not dispatch again.
			time.Sleep(1200 * time.Millisecond)
			stats, err := f.stats(session)
			if err != nil || stats.Deliveries != 2 || stats.RetryDeliveries != 1 || stats.RetryDeliveredAt == nil || stats.RetryDeliveredAt.Before(reset) {
				t.Fatalf("native retry count/deadline = %+v, %v", stats, err)
			}
			t.Logf("%s: HTTP consent -> production daemon ticker -> exactly one native retry at %s (reset %s)", harness, stats.RetryDeliveredAt.Format(time.RFC3339Nano), reset.Format(time.RFC3339))
		})
	}
}

// TestUsageLimitDaemonBrowserFixture keeps the same real daemon available to
// Playwright or a local preview for at most 30 minutes (run with -timeout=35m).
// The coordinator only triggers provider refusals and reports delivery evidence;
// it never schedules or retries a turn.
func TestUsageLimitDaemonBrowserFixture(t *testing.T) {
	if os.Getenv("AO_E2E_USAGE_LIMIT_BROWSER") != "1" {
		t.Skip("set AO_E2E_USAGE_LIMIT_BROWSER=1 for the connected browser fixture")
	}
	f := newUsageLimitDaemonFixture(t)
	done := make(chan struct{})
	var stopOnce sync.Once
	var baseURL string
	metadata := func() map[string]any {
		return map[string]any{"baseUrl": strings.TrimSuffix(f.daemon.baseURL, "/api/v1"), "fixtureBaseUrl": baseURL, "sessions": f.sessions}
	}
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == "/test/shutdown" {
			w.WriteHeader(http.StatusNoContent)
			stopOnce.Do(func() { close(done) })
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/test/usage-limit" {
			_ = json.NewEncoder(w).Encode(metadata())
			return
		}
		session := strings.TrimPrefix(r.URL.Path, "/test/usage-limit/")
		valid := false
		for _, id := range f.sessions {
			valid = valid || id == session
		}
		if !valid {
			http.NotFound(w, r)
			return
		}
		if r.Method == http.MethodGet {
			stats, err := f.stats(session)
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			_ = json.NewEncoder(w).Encode(stats)
			return
		}
		if r.Method == http.MethodPost {
			var request struct {
				DelayMS int `json:"delayMs"`
			}
			if json.NewDecoder(r.Body).Decode(&request) != nil || request.DelayMS < 2000 || request.DelayMS > 60000 {
				http.Error(w, "delayMs must be between 2000 and 60000", http.StatusBadRequest)
				return
			}
			result, err := f.trigger(session, request.DelayMS)
			if err != nil {
				http.Error(w, err.Error(), http.StatusConflict)
				return
			}
			_ = json.NewEncoder(w).Encode(result)
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
	}))
	baseURL = "http://" + server.Listener.Addr().String()
	server.Start()
	defer server.Close()
	encoded, _ := json.Marshal(metadata())
	fmt.Printf("AO_USAGE_LIMIT_FIXTURE=%s\n", encoded)
	select {
	case <-done:
	case <-time.After(30 * time.Minute):
		t.Fatal("connected fixture timed out before graceful shutdown")
	}
}

func TestLocalChatsShareCurrentCheckout(t *testing.T) {
	f := newUsageLimitDaemonFixture(t)
	d := f.daemon
	var info struct{ Project struct{ Path string } }
	d.mustCall("GET", "/projects/"+f.project, http.StatusOK, nil, &info)
	root := info.Project.Path
	if !filepath.IsAbs(root) {
		t.Fatal("missing fixture checkout")
	}
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v, %s", args, err, out)
		}
		return string(out)
	}
	write := func(name, contents string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	git("switch", "-c", "codex/manual")
	write("README.md", "already staged\n")
	git("add", "README.md")
	write("README.md", "shared change\n")
	write("untracked.txt", "keep\n")
	state := func() string {
		return git("worktree", "list", "--porcelain") + git("branch", "--list") + git("status", "--porcelain") + git("diff", "--cached") + git("diff") + git("stash", "list")
	}
	before := state()
	if strings.Count(before, "worktree ") != 1 || strings.Count(before, "refs/heads/codex/manual") != 1 {
		t.Fatalf("unexpected initial worktrees: %s", before)
	}
	var prep struct{ TaskPreparation string }
	d.mustCall("POST", "/projects/"+f.project+"/tasks/prepare", http.StatusAccepted, nil, &prep)
	if prep.TaskPreparation != "" {
		t.Fatal("new task reserved a worktree")
	}
	ids := []string{f.sessions["codex"], f.sessions["claude-code"]}
	for _, harness := range []string{"codex", "claude-code"} {
		var task struct{ WorkerID string }
		d.mustCall("POST", "/orchestrators/delegate", http.StatusAccepted, map[string]any{
			"projectId": f.project, "agent": harness, "mode": "chat", "brief": "Read the shared edit.",
		}, &task)
		d.awaitConversation(task.WorkerID, 30*time.Second, harness+" task", func(s snapshot) bool {
			return s.userTurnStates()["Read the shared edit."] == "completed"
		})
		ids = append(ids, task.WorkerID)
	}
	check := func(id string) {
		t.Helper()
		var session struct{ Session struct{ Branch string } }
		d.mustCall("GET", "/sessions/"+id, http.StatusOK, nil, &session)
		var file struct{ Content string }
		d.mustCall("GET", "/sessions/"+id+"/workspace/file?path=README.md", http.StatusOK, nil, &file)
		if session.Session.Branch != "codex/manual" || file.Content != "shared change\n" {
			t.Fatalf("%s has branch %q and file %q", id, session.Session.Branch, file.Content)
		}
	}
	for _, id := range ids {
		check(id)
	}
	var staged struct{ Paths []string }
	d.mustCall("POST", "/sessions/"+ids[0]+"/attachments", http.StatusCreated, map[string]any{
		"attachments": []map[string]string{{"mimeType": "text/plain", "data": "Zml4dHVyZQ=="}},
	}, &staged)
	if len(staged.Paths) != 1 {
		t.Fatalf("unexpected staged paths %v", staged.Paths)
	}
	name := filepath.Base(staged.Paths[0])
	if data, err := os.ReadFile(filepath.Join(d.dataDir, "attachments", ids[0], name)); err != nil || string(data) != "fixture" {
		t.Fatalf("missing private attachment %q: %v", data, err)
	}
	if _, err := os.Stat(filepath.Join(root, ".ao", "attachments", name)); !os.IsNotExist(err) {
		t.Fatalf("unexpected attachment in project: %v", err)
	}
	d.mustCall("POST", "/sessions/"+ids[0]+"/kill", http.StatusOK, nil, nil)
	check(ids[1])
	d.mustCall("POST", "/sessions/"+ids[0]+"/restore", http.StatusOK, nil, nil)
	check(ids[0])
	d.killAllSessions()
	if after := state(); after != before {
		t.Fatalf("chat lifecycle changed project\nbefore %s\nafter %s", before, after)
	}
}

func TestLocalTrustedProjectNativeWorkers(t *testing.T) {
	f := newUsageLimitDaemonFixture(t)
	d := f.daemon
	path := "/projects/" + f.project
	d.mustCall("PATCH", "/settings/orchestrator-mode", http.StatusOK, map[string]any{"mode": "v2"}, nil)
	var review struct {
		ProjectTrustDigest string
		Project            struct {
			Path, ConfigRevision string
			Config               map[string]any
		}
	}
	d.mustCall("GET", path+"?reviewTrust=true", http.StatusOK, nil, &review)
	for _, name := range []string{
		filepath.Join(review.Project.Path, "AGENTS.md"), filepath.Join(review.Project.Path, "CLAUDE.md"),
		filepath.Join(os.Getenv("CLAUDE_CONFIG_DIR"), "skills/demo/SKILL.md"),
		filepath.Join(os.Getenv("CLAUDE_CONFIG_DIR"), "projects/fixture/memory/MEMORY.md"),
		filepath.Join(os.Getenv("CODEX_HOME"), "skills/demo/SKILL.md"), filepath.Join(os.Getenv("CODEX_HOME"), "memories/MEMORY.md"),
	} {
		if err := os.MkdirAll(filepath.Dir(name), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if len(review.ProjectTrustDigest) != 64 {
		t.Fatal("no project trust digest")
	}
	review.Project.Config["projectTrust"] = review.ProjectTrustDigest
	d.mustCall("PUT", path+"/config", http.StatusOK, map[string]any{"config": review.Project.Config, "baseRevision": review.Project.ConfigRevision}, nil)
	native := func(id string) string {
		t.Helper()
		var view struct {
			Session struct{ NativeSessionID string }
		}
		d.mustCall("GET", "/sessions/"+id, http.StatusOK, nil, &view)
		if _, err := uuid.Parse(view.Session.NativeSessionID); err != nil {
			t.Fatal("missing native session ID", id)
		}
		return view.Session.NativeSessionID
	}
	lead := spawn(t, d, map[string]any{"projectId": f.project, "kind": "orchestrator", "harness": "codex", "mode": "chat", "prompt": "Manage local work."}).Session.ID
	d.awaitConversation(lead, 30*time.Second, "orchestrator", func(s snapshot) bool { return len(s.Turns) > 0 && s.Turns[0].State == "completed" })
	checkTerminal := func(trusted bool) {
		t.Helper()
		var result struct {
			Supported              bool
			TargetMode, ReasonCode string
		}
		d.mustCall("GET", "/sessions/"+lead+"/interface-transition", http.StatusOK, nil, &result)
		if result.Supported != trusted || result.TargetMode != "tui" || !trusted && result.ReasonCode != "ORCHESTRATOR_CHAT_ONLY" {
			t.Fatalf("terminal after trust=%t: %+v", trusted, result)
		}
	}
	thread := native(lead)
	sessions := filepath.Join(os.Getenv("CODEX_HOME"), "sessions")
	if err := os.MkdirAll(sessions, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessions, "rollout-2026-08-08T10-00-00-"+thread+".jsonl"), []byte("{\"type\":\"session_meta\"}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	checkTerminal(true)
	settings, err := os.ReadFile(f.callsPath + "." + thread)
	if err != nil || !strings.Contains(string(settings), review.Project.Path) || !strings.Contains(string(settings), `trust_level="trusted"`) || !strings.Contains(string(settings), `profile-visible sandbox="" approval="" ephemeral=false`) {
		t.Fatalf("Codex project settings %q %v", settings, err)
	}
	var child struct {
		spawned
		apiError
	}
	if status, err := d.callAs(lead, "POST", "/sessions", map[string]any{
		"projectId": f.project, "parentSessionId": lead, "kind": "worker", "harness": "claude-code", "prompt": "Implement a task.",
	}, &child); status != http.StatusCreated || err != nil || child.Session.Mode != "tui" {
		t.Fatalf("native worker %+v %d %v\n%s", child, status, err, d.tailLog())
	}
	id := native(child.Session.ID)
	wait := func(action string) string {
		t.Helper()
		for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
			body, _ := os.ReadFile(f.callsPath + "." + id + action)
			if strings.Contains(string(body), review.Project.Path) {
				return string(body)
			}
		}
		t.Fatalf("missing native launch %s %s", id, action)
		return ""
	}
	initial := wait("--session-id")
	if strings.Contains(initial, "--strict-mcp-config") || strings.Contains(initial, "--setting-sources") || !strings.Contains(initial, "ao hooks claude-code") || strings.Contains(initial, "--permission-mode") || strings.Contains(initial, "defaultMode") || !strings.Contains(initial, "profile-visible") {
		t.Fatalf("unexpected native flags %q", initial)
	}
	if _, err := os.Stat(filepath.Join(review.Project.Path, ".claude", "settings.local.json")); !os.IsNotExist(err) {
		t.Fatal("worker wrote to shared Claude settings")
	}
	base := "/sessions/" + child.Session.ID
	var reply apiError
	var status int
	for end := time.Now().Add(8 * time.Second); time.Now().Before(end); time.Sleep(200 * time.Millisecond) {
		status, err = d.callAs(lead, "POST", base+"/send", map[string]string{"message": "Follow up"}, &reply)
		if err != nil || status != http.StatusConflict {
			break
		}
	}
	if status != http.StatusOK || err != nil {
		t.Fatalf("follow-up %d %+v %v\n%s", status, reply, err, d.tailLog())
	}
	for end := time.Now().Add(5 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		input, _ := os.ReadFile(f.callsPath + "." + id + "-input")
		if strings.Contains(string(input), "Follow up") {
			break
		}
		if time.Now().After(end) {
			t.Fatal("terminal did not receive follow-up")
		}
	}
	d.mustCall("POST", base+"/exit-agent", http.StatusOK, nil, nil)
	d.mustCall("POST", base+"/resume-agent", http.StatusOK, nil, nil)
	if resumed := wait("--resume"); strings.Contains(resumed, "--permission-mode") || strings.Contains(resumed, "defaultMode") || strings.Contains(resumed, "--strict-mcp-config") || native(child.Session.ID) != id {
		t.Fatalf("trusted resume overrode provider defaults: %q", resumed)
	}
	d.mustCall("POST", base+"/exit-agent", http.StatusOK, nil, nil)
	if err := os.Remove(f.callsPath + "." + id + "--resume"); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(review.Project.Path, ".codex"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(review.Project.Path, ".codex", "config.toml"), []byte("model = \"fixture-model\""), 0600); err != nil {
		t.Fatal(err)
	}
	checkTerminal(false)
	d.mustCall("POST", base+"/resume-agent", http.StatusOK, nil, nil)
	if !strings.Contains(wait("--resume"), "--strict-mcp-config") || native(child.Session.ID) != id {
		t.Fatal("resume changed the UUID or kept stale trust")
	}
	status, err = d.callAs(lead, "POST", base+"/send", map[string]string{"message": "stale grant"}, nil)
	if err != nil || status < 400 {
		t.Fatalf("stale grant let an agent send terminal input: %d %v", status, err)
	}
	d.mustCall("POST", base+"/exit-agent", http.StatusOK, nil, nil)
}

func TestLocalClaudeWorkerTrustAndNativeResume(t *testing.T) {
	f := newUsageLimitDaemonFixture(t)
	d := f.daemon
	project := "/projects/" + f.project
	var review struct {
		ClaudeSettingsDigest string
		Project              struct {
			Path, ConfigRevision string
			Config               map[string]any
		}
	}
	info := func(id string) string {
		t.Helper()
		var result struct {
			Session struct{ NativeSessionID string }
		}
		d.mustCall("GET", "/sessions/"+id, http.StatusOK, nil, &result)
		if _, err := uuid.Parse(result.Session.NativeSessionID); err != nil {
			t.Fatalf("missing native UUID for %s", id)
		}
		return result.Session.NativeSessionID
	}
	check := func(session string, trusted bool) string {
		t.Helper()
		id := info(session)
		body, err := os.ReadFile(f.callsPath + "." + id)
		if err != nil {
			t.Fatal(err)
		}
		var opts fixtureClaudeOptions
		want := "user"
		if trusted {
			want = "user,project,local"
		}
		if json.Unmarshal(body, &opts) != nil || strings.Join(opts.SettingSources, ",") != want ||
			opts.StrictMCP == nil || *opts.StrictMCP == trusted || opts.PermissionMode != "default" {
			t.Fatalf("expected sources %q and interactive approval, received %s", want, body)
		}
		return id
	}
	first := check(f.sessions["claude-code"], false)
	lead := spawn(t, d, map[string]any{"projectId": f.project, "kind": "orchestrator", "harness": "codex", "mode": "chat", "prompt": "Manage local tasks."}).Session.ID
	d.awaitConversation(lead, 30*time.Second, "lead", func(s snapshot) bool { return s.Controller == "ready" })
	if info(lead) == first {
		t.Fatal("agents shared a conversation")
	}
	d.mustCall("GET", project+"?reviewClaude=true", http.StatusOK, nil, &review)
	if len(review.ClaudeSettingsDigest) != 64 {
		t.Fatal("missing operator review digest")
	}
	review.Project.Config["claudeTrust"] = review.ClaudeSettingsDigest
	body := map[string]any{"config": review.Project.Config, "baseRevision": review.Project.ConfigRevision}
	if status, err := d.callAs(lead, "PUT", project+"/config", body, nil); status != http.StatusForbidden || err != nil {
		t.Fatalf("orchestrator could change trust: %d %v", status, err)
	}
	d.mustCall("PUT", project+"/config", http.StatusOK, body, nil)
	var child spawned
	if status, err := d.callAs(lead, "POST", "/sessions", map[string]any{
		"projectId": f.project, "parentSessionId": lead, "kind": "worker", "harness": "claude-code", "mode": "chat", "prompt": "Implement the change.",
	}, &child); status != http.StatusCreated || err != nil {
		t.Fatalf("delegate: %d %v", status, err)
	}
	path := "/sessions/" + child.Session.ID
	d.awaitConversation(child.Session.ID, 30*time.Second, "child", func(s snapshot) bool { return len(s.Turns) == 1 && s.Turns[0].State == "completed" })
	native := check(child.Session.ID, true)
	var view struct {
		Session struct{ NativeSessionID string }
	}
	if status, err := d.callAs(lead, "GET", path, nil, &view); status != http.StatusOK || err != nil || view.Session.NativeSessionID != "" {
		t.Fatalf("native ID exposed to agent: %d %v", status, err)
	}
	d.mustCall("POST", path+"/exit-agent", http.StatusOK, nil, nil)
	if err := os.WriteFile(filepath.Join(review.Project.Path, ".mcp.json"), []byte(`{"mcpServers":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	d.mustCall("POST", path+"/resume-agent", http.StatusOK, nil, nil)
	d.awaitConversation(child.Session.ID, 30*time.Second, "resumed child", func(s snapshot) bool { return s.Controller == "ready" })
	if got := check(child.Session.ID, false); got != native || got == first {
		t.Fatal("worker did not resume its own native conversation")
	}
}

func TestLocalReviewReturnsToOriginalConversation(t *testing.T) {
	f := newUsageLimitDaemonFixture(t)
	d := f.daemon
	first := f.sessions["claude-code"]
	second := spawn(t, d, map[string]any{"projectId": f.project, "kind": "worker", "harness": "claude-code", "mode": "chat", "prompt": "Independent task B"}).Session.ID
	if second == first || first == "" || second == "" || f.sessions["codex"] == first {
		t.Fatal("session identity collision")
	}
	d.awaitConversation(second, 30*time.Second, "independent task", func(s snapshot) bool { return s.userTurnStates()["Independent task B"] == "completed" })
	const feedback = "Check the diff and correct task A"
	d.mustCall("POST", "/sessions/"+first+"/conversation/messages", http.StatusAccepted, map[string]any{"text": feedback, "clientMessageId": "review-A"}, nil)
	d.awaitConversation(first, 30*time.Second, "review", func(s snapshot) bool { return s.userTurnStates()[feedback] == "completed" })
	d.stop()
	restarted := startDaemon(t, d.dataDir)
	if restarted.conversation(first).userTurnStates()[feedback] != "completed" {
		t.Fatal("review lost after restart")
	}
	for _, id := range []string{second, f.sessions["codex"]} {
		if _, ok := restarted.conversation(id).userTurnStates()[feedback]; ok {
			t.Fatal("review crossed task boundary")
		}
	}
}

func TestLocalDelegationAndScopedReview(t *testing.T) {
	f := newUsageLimitDaemonFixture(t)
	d := f.daemon
	lead := spawn(t, d, map[string]any{"projectId": f.project, "kind": "orchestrator", "harness": "codex", "mode": "chat", "prompt": "Review local changes."}).Session.ID
	d.awaitConversation(lead, 30*time.Second, "coordinator", func(s snapshot) bool { return len(s.Turns) > 0 && s.Turns[0].State == "completed" })
	delegate := func(harness, task string) string {
		t.Helper()
		var child spawned
		status, err := d.callAs(lead, "POST", "/sessions", map[string]any{
			"projectId": f.project, "kind": "worker", "harness": harness, "mode": "chat",
			"parentSessionId": lead, "senderSessionId": lead, "prompt": task,
		}, &child)
		if err != nil || status != http.StatusCreated || child.Session.ID == "" {
			t.Fatalf("delegation %s: %d %v", harness, status, err)
		}
		d.awaitConversation(child.Session.ID, 30*time.Second, "child", func(s snapshot) bool { return len(s.Turns) > 0 && s.Turns[0].State == "completed" })
		return child.Session.ID
	}
	first := delegate("claude-code", "Independent change A")
	second := delegate("claude-code", "Independent change B")
	other := delegate("codex", "Check the branch")
	if first == second || second == other || first == other {
		t.Fatal("shared agent task")
	}
	nativeA, nativeB := d.conversation(first).ConversationID, d.conversation(second).ConversationID
	if nativeA == "" || nativeB == "" || nativeA == nativeB {
		t.Fatal("shared provider conversation")
	}
	check := func(source, method, path string, body any, want int) {
		t.Helper()
		status, err := d.callAs(source, method, path, body, nil)
		if err != nil || status != want {
			t.Fatalf("%s %s: %d %v, want %d", method, path, status, err, want)
		}
	}
	path := "/sessions/" + first
	check(second, "GET", path+"/conversation", nil, 403)
	check(lead, "POST", path+"/send", map[string]any{"message": "approve", "senderSessionId": other}, 403)
	check(first, "POST", path+"/send", map[string]any{"message": "approve"}, 403)
	check(lead, "GET", path+"/task", nil, 200)
	check(lead, "GET", path+"/history", nil, 200)
	const feedback = "Verify local corrections in task A only."
	check(lead, "POST", path+"/send", map[string]any{"message": feedback}, 200)
	d.awaitConversation(first, 30*time.Second, "coordinator feedback", func(s snapshot) bool { return len(s.Turns) >= 2 && s.Turns[len(s.Turns)-1].State == "completed" })
	d.stop()
	d = startDaemon(t, d.dataDir)
	check(lead, "GET", path+"/conversation", nil, 200)
	if d.conversation(first).ConversationID != nativeA || d.conversation(second).ConversationID != nativeB {
		t.Fatal("provider conversations changed across restart")
	}
	for _, id := range []string{first, second, other} {
		data, err := json.Marshal(d.conversation(id))
		if err != nil || strings.Contains(string(data), feedback) != (id == first) {
			t.Fatalf("review routing for %s", id)
		}
	}
}
