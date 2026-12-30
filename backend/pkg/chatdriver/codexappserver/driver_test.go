package codexappserver

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors/errorstest"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/codexappserver/codexproto"
)

type fakePlugin struct {
	bin        string
	binErr     error
	authStatus ports.AgentAuthStatus
	authErr    error
}

func (f fakePlugin) ResolveBinary(context.Context) (string, error) { return f.bin, f.binErr }
func (f fakePlugin) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	return f.authStatus, f.authErr
}

// scriptedServer answers client requests from a canned table and lets a test push
// notifications and server->client requests at the driver.
type scriptedServer struct {
	t          *testing.T
	toClient   io.WriteCloser
	fromClient io.Closer

	mu                sync.Mutex
	responses         map[string]string
	responseSequences map[string][]string
	failures          map[string]string
	failOnce          map[string]bool
	seen              []frame
	seenCh            chan frame
}

// replyError scripts a JSON-RPC error for a method, which is how a test exercises a
// provider refusal. app-server answers -32600 for everything it declines.
func (s *scriptedServer) replyError(method string, code int, message string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.failures[method] = `{"code":` + strconv.Itoa(code) + `,"message":` + strconv.Quote(message) + `}`
}

// replyErrorOnce scripts a JSON-RPC error for only the next call of a method.
func (s *scriptedServer) replyErrorOnce(method string, code int, message string) {
	s.replyError(method, code, message)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.failOnce[method] = true
}

func (s *scriptedServer) respondTo(method, resultJSON string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.responses[method] = resultJSON
}

func (s *scriptedServer) respondSequence(method string, results ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.responseSequences[method] = append([]string(nil), results...)
}

func (s *scriptedServer) push(raw string) {
	s.t.Helper()
	if _, err := io.WriteString(s.toClient, raw+"\n"); err != nil {
		s.t.Fatalf("push: %v", err)
	}
}

// reply scripts the result for a method. Guarded because the server goroutine
// reads the same map while it is serving the connection.
func (s *scriptedServer) reply(method, result string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.responses[method] = result
}

// sentMethod reports whether the client ever sent a request for the method. Guarded
// because the server goroutine appends to the same slice.
func (s *scriptedServer) sentMethod(method string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, f := range s.seen {
		if f.Method == method {
			return true
		}
	}
	return false
}

// awaitFrame waits for a frame matching pred among everything the client sent.
func (s *scriptedServer) awaitFrame(pred func(frame) bool) frame {
	s.t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		s.mu.Lock()
		for _, f := range s.seen {
			if pred(f) {
				s.mu.Unlock()
				return f
			}
		}
		s.mu.Unlock()
		select {
		case <-s.seenCh:
		case <-deadline:
			s.t.Fatal("timed out waiting for an expected client frame")
			return frame{}
		}
	}
}

// newTestDriver wires a Driver to a scripted server over in-memory pipes, so no
// process is ever spawned.
func newTestDriver(t *testing.T) (*Driver, *scriptedServer) {
	t.Helper()

	clientReads, serverWrites := io.Pipe()
	serverReads, clientWrites := io.Pipe()

	srv := &scriptedServer{
		t:          t,
		toClient:   serverWrites,
		fromClient: serverReads,
		responses: map[string]string{
			"initialize":         `{"userAgent":"ao/0.164.0","codexHome":"/tmp/.codex"}`,
			"model/list":         `{"data":[{"id":"gpt-test","displayName":"GPT Test","isDefault":true}]}`,
			"thread/start":       `{"thread":{"id":"thread-1"},"model":"gpt-test","cwd":"/tmp/ws"}`,
			"turn/start":         `{"turn":{"id":"turn-1","status":"inProgress","items":[]}}`,
			"turn/interrupt":     `{}`,
			"thread/resume":      `{"thread":{"id":"thread-1"}}`,
			"thread/loaded/list": `{"data":["thread-1"]}`,
			"config/read":        `{"config":{}}`,
		},
		responseSequences: map[string][]string{},
		failures:          map[string]string{},
		failOnce:          map[string]bool{},
		seenCh:            make(chan frame, 64),
	}

	go func() {
		br := bufio.NewReader(serverReads)
		for {
			line, err := readFrame(br)
			if err != nil {
				return
			}
			if len(line) == 0 {
				continue
			}
			var f frame
			if err := json.Unmarshal(line, &f); err != nil {
				continue
			}

			srv.mu.Lock()
			srv.seen = append(srv.seen, f)
			reply, known := srv.responses[f.Method]
			if sequence := srv.responseSequences[f.Method]; len(sequence) > 0 {
				reply, known = sequence[0], true
				srv.responseSequences[f.Method] = sequence[1:]
			}
			failure, refused := srv.failures[f.Method]
			if refused && srv.failOnce[f.Method] {
				delete(srv.failures, f.Method)
				delete(srv.failOnce, f.Method)
			}
			srv.mu.Unlock()

			select {
			case srv.seenCh <- f:
			default:
			}

			switch {
			case f.ID == nil || f.Method == "":
			case refused:
				srv.push(`{"id":` + string(*f.ID) + `,"error":` + failure + `}`)
			case known:
				srv.push(`{"id":` + string(*f.ID) + `,"result":` + reply + `}`)
			}
		}
	}()

	d := &Driver{
		plugin: fakePlugin{bin: "codex", authStatus: ports.AgentAuthStatusAuthorized},
		log:    slog.New(slog.DiscardHandler),
		versionProbe: func(context.Context, string) (string, error) {
			return "codex-cli 0.146.0", nil
		},
		spawn: func(context.Context, string, string, []string) (*process, error) {
			return &process{
				stdin:  clientWrites,
				stdout: clientReads,
				stop:   func() error { return serverWrites.Close() },
			}, nil
		},
	}
	t.Cleanup(func() { _ = serverWrites.Close() })
	return d, srv
}

// nextEvent returns the next event of interest, skipping ones the test does not
// assert on.
func nextEvent(t *testing.T, events <-chan ports.ChatEvent, want ports.ChatEventKind) ports.ChatEvent {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		select {
		case ev, ok := <-events:
			if !ok {
				t.Fatalf("event stream closed while waiting for %q", want)
			}
			if ev.Kind == want {
				return ev
			}
		case <-deadline:
			t.Fatalf("timed out waiting for event %q", want)
			return ports.ChatEvent{}
		}
	}
}

func TestStartCompletesHandshakeAndOpensThread(t *testing.T) {
	d, srv := newTestDriver(t)

	conv, err := d.Start(context.Background(), ports.ChatStartConfig{
		SessionID:     "ao-1",
		WorkspacePath: "/tmp/ws",
		Model:         "gpt-test",
		Effort:        "high",
		Permissions:   ports.PermissionModeDefault,
		SystemPrompt:  "standing rules",
		Ephemeral:     true,
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	if got := conv.ProviderConversationID(); got != "thread-1" {
		t.Fatalf("provider conversation id = %q, want thread-1", got)
	}

	// initialized must be notified, or the provider never leaves handshake.
	srv.awaitFrame(func(f frame) bool { return f.Method == "initialized" && f.ID == nil })

	start := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/start" })
	var params struct {
		ApprovalPolicy        string         `json:"approvalPolicy"`
		Sandbox               string         `json:"sandbox"`
		DeveloperInstructions string         `json:"developerInstructions"`
		Model                 string         `json:"model"`
		Config                map[string]any `json:"config"`
		Ephemeral             bool           `json:"ephemeral"`
	}
	if err := json.Unmarshal(start.Params, &params); err != nil {
		t.Fatalf("thread/start params: %v", err)
	}
	if params.DeveloperInstructions != "standing rules" {
		t.Errorf("developerInstructions = %q", params.DeveloperInstructions)
	}
	if params.Model != "gpt-test" || params.Config["model_reasoning_effort"] != "high" {
		t.Errorf("model tuning = %#v", params)
	}
	if !params.Ephemeral {
		t.Error("thread/start did not mark the background conversation ephemeral")
	}
	var rawParams map[string]json.RawMessage
	if err := json.Unmarshal(start.Params, &rawParams); err != nil {
		t.Fatalf("thread/start raw params: %v", err)
	}
	if _, ok := rawParams["cwd"]; ok {
		t.Error("fresh thread must inherit the process workspace")
	}
	if _, ok := rawParams["reasoningEffort"]; ok {
		t.Fatal("thread/start sent unsupported top-level reasoningEffort")
	}
	// Default permissions must match what AO already gives a Codex TUI session.
	if params.ApprovalPolicy != "never" || params.Sandbox != "danger-full-access" {
		t.Errorf("default posture = %q/%q, want never/danger-full-access", params.ApprovalPolicy, params.Sandbox)
	}
}

func TestReconnectAdoptsInitializedHostWithoutNativeResume(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.replyError("initialize", -32600, "Already initialized")
	srv.respondSequence("thread/loaded/list", `{"data":["other"],"nextCursor":"more"}`, `{"data":["thread-survived"]}`)
	prepareCalls := 0
	proc, err := d.spawn(context.Background(), "codex", "/tmp/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	d.persistent = true
	d.connectHost = func(_ context.Context, cfg persistenthost.Config) (*persistenthost.Transport, error) {
		if !cfg.ReconnectOnly {
			t.Fatal("startup reconnect allowed a provider launch")
		}
		return &persistenthost.Transport{
			Stdin: proc.stdin, Stdout: proc.stdout, Reconnected: true, NextRequestID: 41,
		}, nil
	}

	conv, err := d.Reconnect(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-reconnect", ProviderConversationID: "thread-survived",
		DataDir: t.TempDir(), WorkspacePath: "/tmp/ws",
		PrepareEnv: func(context.Context) (map[string]string, error) {
			prepareCalls++
			return map[string]string{"AO_BROWSER_CAPABILITY": "rotated"}, nil
		},
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer func() { _ = conv.Close() }()
	if got := conv.ProviderConversationID(); got != "thread-survived" {
		t.Fatalf("provider conversation id = %q", got)
	}
	if prepareCalls != 0 {
		t.Fatalf("live Codex reconnect prepared launch-only environment %d times", prepareCalls)
	}
	if srv.sentMethod("thread/resume") || srv.sentMethod("initialized") {
		t.Fatal("reconnect to an initialized app-server repeated its handshake")
	}
	if !conv.(*conversation).ReconnectedLive() {
		t.Fatal("reconnect to an initialized app-server was not reported live")
	}

	lister := conv.(ports.ChatModelLister)
	if _, err := lister.ListModels(context.Background()); err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	request := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/loaded/list" })
	// 42 went to the initialize the app-server refused.
	if request.ID == nil || string(*request.ID) != "43" {
		t.Fatalf("first request id after reconnect = %v, want 43", request.ID)
	}
}

// A daemon that stopped before initialize finished leaves a live host whose
// app-server was never initialized. The reconnect initializes it and opens the
// stored thread, instead of adopting a host that answers "Not initialized".
func TestReconnectInitializesAHostThatNeverWas(t *testing.T) {
	d, srv := newTestDriver(t)
	proc, err := d.spawn(context.Background(), "codex", "/tmp/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	d.persistent = true
	d.connectHost = func(_ context.Context, cfg persistenthost.Config) (*persistenthost.Transport, error) {
		return &persistenthost.Transport{
			Stdin: proc.stdin, Stdout: proc.stdout, Reconnected: true, NextRequestID: 41,
		}, nil
	}

	conv, err := d.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-uninitialized", ProviderConversationID: "thread-1",
		DataDir: t.TempDir(), WorkspacePath: "/tmp/ws",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer func() { _ = conv.Close() }()
	if !srv.sentMethod("initialize") || !srv.sentMethod("thread/resume") {
		t.Fatalf("handshake: initialize=%v resume=%v, want both",
			srv.sentMethod("initialize"), srv.sentMethod("thread/resume"))
	}
	if conv.(*conversation).ReconnectedLive() {
		t.Fatal("an app-server initialized just now was reported as a live reconnect")
	}
}

func TestReconnectedPoolChecksFreshThreadWorkspace(t *testing.T) {
	for _, test := range []struct {
		name                   string
		fallback, match, alias bool
	}{
		{name: "wrong workspace"},
		{name: "fallback in wrong workspace", fallback: true},
		{name: "workspace alias", alias: true},
		{name: "fallback with workspace alias", fallback: true, alias: true},
		{name: "same workspace", match: true},
		{name: "fallback in same workspace", fallback: true, match: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			workspace, reported := t.TempDir(), t.TempDir()
			if test.match {
				reported = workspace
			} else if test.alias {
				reported = filepath.Join(reported, "alias")
				if err := os.Symlink(workspace, reported); err != nil {
					t.Skipf("symlinks unavailable: %v", err)
				}
			}
			proc, err := d.spawn(t.Context(), "codex", reported, nil)
			if err != nil {
				t.Fatal(err)
			}
			d.persistent = true
			terminated := false
			d.onConversation = func(c *conversation) {
				c.proc.terminate = func() error {
					terminated = true
					return c.proc.stop()
				}
			}
			d.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
				return &persistenthost.Transport{Stdin: proc.stdin, Stdout: proc.stdout, SharedCodex: true, Reconnected: true}, nil
			}
			cwd, err := json.Marshal(reported)
			if err != nil {
				t.Fatal(err)
			}
			srv.reply("thread/start", `{"thread":{"id":"new"},"cwd":`+string(cwd)+`}`)
			var conv ports.ChatConversation
			if test.fallback {
				srv.replyError("thread/resume", -32603, "thread not found")
				conv, err = d.Resume(t.Context(), ports.ChatResumeConfig{SessionID: "retry", DataDir: t.TempDir(), WorkspacePath: workspace, ProviderConversationID: "missing", FreshIfMissing: true})
			} else {
				conv, err = d.Start(t.Context(), ports.ChatStartConfig{SessionID: "retry", DataDir: t.TempDir(), WorkspacePath: workspace})
			}
			if conv != nil {
				defer func() { _ = conv.Close() }()
			}
			if test.match {
				if err != nil || conv == nil {
					t.Fatalf("expected a fresh thread: %v", err)
				}
			} else if conv != nil || err == nil || !strings.Contains(err.Error(), "workspace") {
				t.Fatalf("expected workspace mismatch, got %v", err)
			}
			if terminated != !test.match {
				t.Fatalf("host termination = %v, want %v", terminated, !test.match)
			}
		})
	}
}

func TestResumeAfterRefusedFallbackDoesNotAdoptMissingThread(t *testing.T) {
	cfg := ports.ChatResumeConfig{
		SessionID: "retry", ProviderConversationID: "missing", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		FreshIfMissing: true,
	}
	d, first := newTestDriver(t)
	first.replyError("thread/resume", -32603, "thread not found")
	first.reply("thread/start", `{"thread":{"id":"refused-replacement"},"cwd":"wrong"}`)
	retryDriver, retry := newTestDriver(t)
	retry.replyError("initialize", -32600, "Already initialized")
	retry.reply("thread/loaded/list", `{"data":["refused-replacement"]}`)
	d.persistent = true
	d.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		proc, err := d.spawn(t.Context(), "codex", cfg.WorkspacePath, nil)
		if err != nil {
			t.Fatal(err)
		}
		return &persistenthost.Transport{Stdin: proc.stdin, Stdout: proc.stdout, SharedCodex: true, Reconnected: true}, nil
	}
	stopErr := errors.New("shutdown unavailable")
	d.onConversation = func(c *conversation) {
		c.proc.terminate = func() error {
			_ = c.proc.stop()
			return stopErr
		}
	}
	if conv, err := d.Resume(t.Context(), cfg); conv != nil || !errors.Is(err, stopErr) || !errors.Is(err, ports.ErrChatRecoveryInconclusive) {
		t.Fatalf("expected shutdown failure, got %v", err)
	}

	d.spawn = retryDriver.spawn
	d.onConversation = func(c *conversation) {
		c.proc.terminate = func() error {
			t.Error("retry must only detach")
			return c.proc.stop()
		}
	}
	cfg.FreshIfMissing = false
	conv, err := d.Resume(t.Context(), cfg)
	if conv != nil || !errors.Is(err, ports.ErrChatRecoveryInconclusive) {
		t.Fatalf("got conversation %v, error %v, want inconclusive recovery", conv != nil, err)
	}
	if !retry.sentMethod("thread/loaded/list") || retry.sentMethod("thread/resume") || retry.sentMethod("thread/start") {
		t.Fatal("retry must verify the loaded thread without replacing it")
	}
}

func TestCodexHibernateStopsAppServerAndNativeResumesThread(t *testing.T) {
	d, firstServer := newTestDriver(t)
	workspace := t.TempDir()
	first, err := d.Start(context.Background(), ports.ChatStartConfig{
		SessionID: "hibernate-codex", WorkspacePath: workspace,
	})
	if err != nil {
		t.Fatal(err)
	}
	threadID := first.ProviderConversationID()
	if _, err := first.SendTurn(context.Background(), ports.ChatUserMessage{Text: "first turn"}); err != nil {
		t.Fatal(err)
	}
	firstServer.push(`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress","items":[]}}}`)
	firstServer.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed","items":[]}}}`)
	if completed := nextEvent(t, first.Events(), ports.ChatEventTurnCompleted); completed.TurnState != domain.TurnStateCompleted {
		t.Fatalf("first turn state = %q", completed.TurnState)
	}
	stopped := false
	provider := first.(*conversation)
	provider.proc.terminate = func() error {
		stopped = true
		return provider.proc.stop()
	}
	if err := first.(ports.ChatProviderHibernator).Hibernate(); err != nil {
		t.Fatal(err)
	}
	if !stopped {
		t.Fatal("hibernate detached the controller but left app-server alive")
	}

	replacement, server := newTestDriver(t)
	server.reply("turn/start", `{"turn":{"id":"turn-2","status":"inProgress","items":[]}}`)
	resumed, err := replacement.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "hibernate-codex", WorkspacePath: workspace, ProviderConversationID: threadID,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resumed.Close() }()
	if resumed.ProviderConversationID() != threadID || !server.sentMethod("thread/resume") {
		t.Fatal("replacement app-server did not resume the same Codex thread")
	}
	second, err := resumed.SendTurn(context.Background(), ports.ChatUserMessage{Text: "second turn", ClientMessageID: "after-hibernate"})
	if err != nil || second.ProviderTurnID != "turn-2" {
		t.Fatalf("second turn = %+v, %v", second, err)
	}
	request := server.awaitFrame(func(f frame) bool { return f.Method == "turn/start" })
	var params struct {
		ThreadID            string `json:"threadId"`
		ClientUserMessageID string `json:"clientUserMessageId"`
	}
	if err := json.Unmarshal(request.Params, &params); err != nil {
		t.Fatal(err)
	}
	if params.ThreadID != threadID || params.ClientUserMessageID != "after-hibernate" || server.sentMethod("thread/start") {
		t.Fatalf("second turn targeted %q with key %q; fresh thread started=%v",
			params.ThreadID, params.ClientUserMessageID, server.sentMethod("thread/start"))
	}
}

func TestResumeDoesNotCompeteWithAttachedHostDuringDaemonOverlap(t *testing.T) {
	d, srv := newTestDriver(t)
	d.persistent = true
	d.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
		return nil, persistenthost.ErrAttached
	}
	_, err := d.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "ao-overlap", ProviderConversationID: "thread-live",
		DataDir: t.TempDir(), WorkspacePath: "/tmp/ws",
	})
	if err == nil || !errors.Is(err, persistenthost.ErrAttached) {
		t.Fatalf("Resume error = %v, want attached-host refusal", err)
	}
	if !errors.Is(err, ports.ErrChatRecoveryInconclusive) {
		t.Fatalf("Resume error = %v, want recovery-inconclusive classification", err)
	}
	if srv.sentMethod("initialize") || srv.sentMethod("thread/resume") {
		t.Fatal("daemon overlap launched a competing direct provider")
	}
}

// A relative cwd would put the agent in a directory relative to app-server's own
// process, silently editing the wrong tree.
func TestStartRejectsRelativeWorkspacePath(t *testing.T) {
	d, _ := newTestDriver(t)
	_, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "workspace"})
	if err == nil || !strings.Contains(err.Error(), "absolute") {
		t.Fatalf("err = %v, want a rejection naming the absolute-path requirement", err)
	}
}

func TestSendTurnCarriesIdempotencyKey(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	ref, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{
		Text:            "what changed?",
		ClientMessageID: "client-msg-7",
		Origin:          domain.MessageOriginHuman,
	})
	if err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	if ref.ProviderTurnID != "turn-1" {
		t.Fatalf("turn id = %q", ref.ProviderTurnID)
	}

	sent := srv.awaitFrame(func(f frame) bool { return f.Method == "turn/start" })
	var params struct {
		ThreadID            string `json:"threadId"`
		ClientUserMessageID string `json:"clientUserMessageId"`
		Input               []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"input"`
	}
	if err := json.Unmarshal(sent.Params, &params); err != nil {
		t.Fatalf("turn/start params: %v", err)
	}
	if params.ThreadID != "thread-1" {
		t.Errorf("threadId = %q", params.ThreadID)
	}
	if params.ClientUserMessageID != "client-msg-7" {
		t.Errorf("clientUserMessageId = %q, want the caller's key", params.ClientUserMessageID)
	}
	if len(params.Input) != 1 || params.Input[0].Text != "what changed?" {
		t.Errorf("input = %+v", params.Input)
	}
}

// An empty send is a caller bug, not a way to nudge the agent: there is no
// keystroke concept in Chat mode.
func TestSendTurnRejectsEmptyText(t *testing.T) {
	d, _ := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "  "}); err == nil {
		t.Fatal("expected empty text to be rejected")
	}
}

func TestSendTurnForwardsImageContent(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	if !conv.Capabilities().Has(ports.ChatCapabilityImages) {
		t.Fatal("codex conversation should advertise ChatCapabilityImages")
	}
	if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{
		Text: "fix issue pr",
		Content: []ports.ChatContent{
			{Type: "image", Data: "aGk=", MIMEType: "image/png"},
		},
	}); err != nil {
		t.Fatalf("SendTurn: %v", err)
	}
	sent := srv.awaitFrame(func(f frame) bool { return f.Method == "turn/start" })
	var params struct {
		Input []struct {
			Type string `json:"type"`
			Text string `json:"text"`
			URL  string `json:"url"`
		} `json:"input"`
	}
	if err := json.Unmarshal(sent.Params, &params); err != nil {
		t.Fatalf("turn/start params: %v", err)
	}
	if len(params.Input) != 2 || params.Input[0].Type != "text" || params.Input[0].Text != "fix issue pr" ||
		params.Input[1].Type != "image" || params.Input[1].URL != "data:image/png;base64,aGk=" {
		t.Fatalf("input = %+v", params.Input)
	}
}

// The whole approval design in one test: the provider blocks on a server->client
// request, AO surfaces it with the provider's own decision list, and the user's
// choice is what unblocks the turn.
func TestFileApprovalWithoutChoicesKeepsDeclineAvailable(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatal(err)
	}
	defer conv.Close()
	srv.push(`{"id":0,"method":"item/fileChange/requestApproval","params":{"threadId":"thread-1","turnId":"turn-1","itemId":"edit-1"}}`)
	event := nextEvent(t, conv.Events(), ports.ChatEventApprovalRequested)
	var ids []string
	for _, choice := range event.Decisions {
		ids = append(ids, choice.ID)
	}
	if strings.Join(ids, ",") != "accept,acceptForSession,decline" {
		t.Fatalf("file choices = %v", ids)
	}
	if err := conv.ResolveRequest(context.Background(), event.RequestID, ports.ChatDecision{ID: "decline"}); err != nil {
		t.Fatal(err)
	}
	reply := srv.awaitFrame(func(f frame) bool { return f.ID != nil && string(*f.ID) == "0" && f.Method == "" })
	if string(reply.Result) != `{"decision":"decline"}` {
		t.Fatalf("file decision = %s", reply.Result)
	}
}

func TestApprovalIsParkedUntilResolved(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	// Shaped after a real captured approval: no requestId field, so the JSON-RPC
	// id is the only correlation key, and decline is not on offer.
	srv.push(`{"id":0,"method":"item/commandExecution/requestApproval","params":{` +
		`"threadId":"thread-1","turnId":"turn-1","itemId":"exec-1",` +
		`"command":"/bin/zsh -lc 'date -u'","cwd":"/tmp/ws",` +
		`"availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["date","-u"]}},"cancel"]}}`)

	ev := nextEvent(t, conv.Events(), ports.ChatEventApprovalRequested)
	if ev.RequestID != "0" {
		t.Fatalf("request id = %q, want the JSON-RPC id 0", ev.RequestID)
	}
	if ev.ProviderTurnID != "turn-1" {
		t.Fatalf("provider turn id = %q, want turn-1", ev.ProviderTurnID)
	}
	if ev.ActivityStatus != domain.ActivityStatusPending {
		t.Errorf("status = %q, want pending", ev.ActivityStatus)
	}
	if ev.Summary != "Run date -u" {
		t.Errorf("summary = %q, want the shell wrapper stripped", ev.Summary)
	}

	var ids []string
	for _, opt := range ev.Decisions {
		ids = append(ids, opt.ID)
	}
	want := []string{"accept", "acceptWithExecpolicyAmendment", "cancel"}
	if strings.Join(ids, ",") != strings.Join(want, ",") {
		t.Fatalf("decisions = %v, want %v (from the provider's own list)", ids, want)
	}
	wantKinds := []ports.ChatDecisionKind{
		ports.ChatDecisionAllowOnce, ports.ChatDecisionAllowAlways, ports.ChatDecisionRejectOnce,
	}
	for i, option := range ev.Decisions {
		if option.Kind != wantKinds[i] {
			t.Fatalf("decision %q kind = %q, want %q", option.ID, option.Kind, wantKinds[i])
		}
	}

	// Nothing has been answered yet, so the provider is still blocked.
	srv.mu.Lock()
	for _, f := range srv.seen {
		if f.ID != nil && string(*f.ID) == "0" {
			srv.mu.Unlock()
			t.Fatal("approval was answered before the user decided")
		}
	}
	srv.mu.Unlock()

	if err := conv.ResolveRequest(context.Background(), "0", ports.ChatDecision{ID: "accept"}); err != nil {
		t.Fatalf("ResolveRequest: %v", err)
	}

	reply := srv.awaitFrame(func(f frame) bool { return f.ID != nil && string(*f.ID) == "0" && f.Method == "" })
	var payload struct {
		Decision string `json:"decision"`
	}
	if err := json.Unmarshal(reply.Result, &payload); err != nil {
		t.Fatalf("reply not decodable: %v (%s)", err, reply.Result)
	}
	if payload.Decision != "accept" {
		t.Fatalf("decision sent = %q", payload.Decision)
	}
}

// A structured decision must round-trip exactly, or the provider rejects it.
// A structured decision must round-trip with the parameters the provider attached
// to it. The client sends an id and nothing else — it has no way to reconstruct
// an execpolicy amendment — so AO answers with the provider's own payload for the
// option that was offered.
func TestStructuredDecisionIsAnsweredWithTheProvidersOwnPayload(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	// The real captured shape: a mix of plain and object-shaped decisions.
	srv.push(`{"id":3,"method":"item/commandExecution/requestApproval","params":{"command":"ls","availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["ls"]}},"cancel"]}}`)
	ev := nextEvent(t, conv.Events(), ports.ChatEventApprovalRequested)

	if err := conv.ResolveRequest(context.Background(), ev.RequestID, ports.ChatDecision{
		ID: "acceptWithExecpolicyAmendment",
	}); err != nil {
		t.Fatalf("ResolveRequest: %v", err)
	}

	reply := srv.awaitFrame(func(f frame) bool { return f.ID != nil && string(*f.ID) == "3" && f.Method == "" })
	if !strings.Contains(string(reply.Result), "execpolicy_amendment") {
		t.Fatalf("the provider's own decision payload was not echoed: %s", reply.Result)
	}
}

// A decision the provider never offered is consent AO would be inventing. It must
// be refused, and — just as important — the request must stay pending so the
// user's real answer still has something to answer.
func TestDecisionNotOfferedIsRefusedAndLeavesTheRequestPending(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	// Note there is no decline on offer, which is a real captured case.
	srv.push(`{"id":4,"method":"item/commandExecution/requestApproval","params":{"command":"rm -rf /","availableDecisions":["accept","cancel"]}}`)
	ev := nextEvent(t, conv.Events(), ports.ChatEventApprovalRequested)

	err = conv.ResolveRequest(context.Background(), ev.RequestID, ports.ChatDecision{ID: "decline"})
	if !errors.Is(err, ports.ErrChatDecisionNotOffered) {
		t.Fatalf("err = %v, want ErrChatDecisionNotOffered", err)
	}

	// The request survived the bad answer, so the offered decision still works.
	if err := conv.ResolveRequest(context.Background(), ev.RequestID, ports.ChatDecision{ID: "cancel"}); err != nil {
		t.Fatalf("a refused decision consumed the request: %v", err)
	}
	reply := srv.awaitFrame(func(f frame) bool { return f.ID != nil && string(*f.ID) == "4" && f.Method == "" })
	if !strings.Contains(string(reply.Result), "cancel") {
		t.Fatalf("reply did not carry the offered decision: %s", reply.Result)
	}
}

// Answering a request that is no longer waiting is ordinary — two clients can
// watch the same approval — so it comes back typed rather than as a raw failure.
func TestResolvingAnUnknownRequestIsTyped(t *testing.T) {
	d, _ := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	err = conv.ResolveRequest(context.Background(), "no-such-request", ports.ChatDecision{ID: "accept"})
	if !errors.Is(err, ports.ErrChatRequestNotPending) {
		t.Fatalf("err = %v, want ErrChatRequestNotPending", err)
	}
}

// A card the user clicks after the request is gone must fail, never resolve
// something newer.
func TestResolveUnknownRequestIsRefused(t *testing.T) {
	d, _ := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	err = conv.ResolveRequest(context.Background(), "999", ports.ChatDecision{ID: "accept"})
	if err == nil {
		t.Fatal("expected resolving an unknown request to fail")
	}
}

// Answering a request AO does not model could consent to something on the user's
// behalf, so it must be refused with an error instead.
func TestUnmodelledServerRequestIsRefused(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	srv.push(`{"id":11,"method":"mcpServer/elicitation/request","params":{}}`)

	reply := srv.awaitFrame(func(f frame) bool { return f.ID != nil && string(*f.ID) == "11" && f.Method == "" })
	if reply.Error == nil {
		t.Fatalf("unmodelled request was answered with a result: %s", reply.Result)
	}
}

func TestNotificationsBecomeNeutralEvents(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	srv.push(`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress","items":[]}}}`)
	srv.push(`{"method":"item/agentMessage/delta","params":{"turnId":"turn-1","itemId":"m1","delta":"hello"}}`)
	srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed","items":[]}}}`)

	if ev := nextEvent(t, conv.Events(), ports.ChatEventMessageDelta); ev.Delta != "hello" {
		t.Fatalf("delta = %q", ev.Delta)
	}
	if ev := nextEvent(t, conv.Events(), ports.ChatEventTurnCompleted); ev.TurnState != domain.TurnStateCompleted {
		t.Fatalf("turn state = %q", ev.TurnState)
	}
}

func TestReloadMCPServersReturnsCompletePagedInventory(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.respondTo(codexproto.MethodConfigMcpServerReload, `{}`)
	srv.respondSequence(codexproto.MethodMcpServerStatusList,
		`{"data":[{"name":"github","authStatus":"notLoggedIn","serverInfo":{"name":"github","version":"1"},"resourceTemplates":[],"resources":[],"tools":{}},{"name":"failed","authStatus":"unknown","resourceTemplates":[],"resources":[],"tools":{}}],"nextCursor":"page-2"}`,
		`{"data":[{"name":"playwright","authStatus":"notLoggedIn","serverInfo":{"name":"playwright","version":"1"},"resourceTemplates":[],"resources":[],"tools":{}}]}`,
	)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	result, err := conv.(ports.ChatMCPReloader).ReloadMCPServers(context.Background())
	if err != nil {
		t.Fatalf("ReloadMCPServers: %v", err)
	}
	if !result.Authoritative {
		t.Fatal("successful complete inventory was not authoritative")
	}
	if len(result.Servers) != 2 || result.Servers[0].Name != "github" || result.Servers[1].Name != "playwright" {
		t.Fatalf("servers = %+v, want both pages in order", result.Servers)
	}

	srv.mu.Lock()
	var requests []frame
	for _, request := range srv.seen {
		if request.Method == codexproto.MethodMcpServerStatusList {
			requests = append(requests, request)
		}
	}
	srv.mu.Unlock()
	if len(requests) != 2 {
		t.Fatalf("inventory requests = %d, want 2", len(requests))
	}
	var first, second codexproto.ListMcpServerStatusParams
	if err := json.Unmarshal(requests[0].Params, &first); err != nil {
		t.Fatalf("decode first inventory params: %v", err)
	}
	if err := json.Unmarshal(requests[1].Params, &second); err != nil {
		t.Fatalf("decode second inventory params: %v", err)
	}
	if first.Detail == nil || *first.Detail != codexproto.McpServerStatusDetailToolsAndAuthOnly {
		t.Fatalf("detail = %v, want toolsAndAuthOnly", first.Detail)
	}
	if first.ThreadID == nil || *first.ThreadID != "thread-1" {
		t.Fatalf("threadId = %v, want thread-1", first.ThreadID)
	}
	if first.Cursor != nil {
		t.Fatalf("first cursor = %v, want absent", first.Cursor)
	}
	if second.Cursor == nil || *second.Cursor != "page-2" {
		t.Fatalf("second cursor = %v, want page-2", second.Cursor)
	}
}

func TestReloadMCPServersMarksFailedInventoryUnavailable(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.respondTo(codexproto.MethodConfigMcpServerReload, `{}`)
	srv.replyError(codexproto.MethodMcpServerStatusList, -32602, "inventory unavailable")
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	result, err := conv.(ports.ChatMCPReloader).ReloadMCPServers(context.Background())
	if err != nil {
		t.Fatalf("ReloadMCPServers: %v", err)
	}
	if result.Authoritative || len(result.Servers) != 0 {
		t.Fatalf("result = %+v, want unavailable inventory", result)
	}
}

// app-server multiplexes child-agent thread notifications over the root
// connection. The adapter's fallback target must remain the root turn; otherwise
// an interrupt without an explicit id can stop a child and leave the requested
// root work running.
func TestNestedThreadDoesNotReplaceRootActiveTurn(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	srv.push(`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"root-turn","status":"inProgress","items":[]}}}`)
	srv.push(`{"method":"turn/started","params":{"threadId":"child-thread-1","turn":{"id":"child-turn","status":"inProgress","items":[]}}}`)
	root := nextEvent(t, conv.Events(), ports.ChatEventTurnStarted)
	child := nextEvent(t, conv.Events(), ports.ChatEventTurnStarted)
	if root.ProviderConversationID != "thread-1" || child.ProviderConversationID != "child-thread-1" {
		t.Fatalf("normalized lifecycle threads = root %q child %q", root.ProviderConversationID, child.ProviderConversationID)
	}

	if err := conv.Interrupt(context.Background(), ""); err != nil {
		t.Fatalf("Interrupt: %v", err)
	}
	sent := srv.awaitFrame(func(f frame) bool { return f.Method == "turn/interrupt" })
	var params struct {
		ThreadID string `json:"threadId"`
		TurnID   string `json:"turnId"`
	}
	if err := json.Unmarshal(sent.Params, &params); err != nil {
		t.Fatalf("decode turn/interrupt params: %v", err)
	}
	if params.ThreadID != "thread-1" || params.TurnID != "root-turn" {
		t.Fatalf("interrupt target = %q/%q, want thread-1/root-turn", params.ThreadID, params.TurnID)
	}
}

// Resume must not quietly become a fresh thread: that would present unrelated
// history as continuous.
func TestResumeFailureDoesNotFallBackToStart(t *testing.T) {
	const threadID = "019b1234-5678-7000-8000-000000000001"
	for _, tc := range []struct {
		name, message string
		code          int
		want          error
	}{
		{"unknown thread", "unknown thread", -32602, ports.ErrChatResumeFailed},
		{"active writer", "thread " + threadID + " already has an active writer", -32600, ports.ErrSessionOpenElsewhere},
		{"other invalid request", "invalid thread id", -32600, ports.ErrChatResumeFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.replyError("thread/resume", tc.code, tc.message)
			_, err := d.Resume(context.Background(), ports.ChatResumeConfig{
				SessionID: "ao-1", ProviderConversationID: threadID, WorkspacePath: t.TempDir(),
				FreshIfMissing: true,
			})
			if !errors.Is(err, tc.want) {
				t.Fatalf("resume = %v, want %v", err, tc.want)
			}
			if srv.sentMethod("thread/start") {
				t.Fatal("driver fell back to thread/start after a failed resume")
			}
		})
	}
}

func TestResumeReappliesWorkspaceAndStandingInstructions(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID:              "ao-1",
		ProviderConversationID: "thread-1",
		WorkspacePath:          "/tmp/ws",
		Model:                  "selected-resume-model",
		Effort:                 "high",
		SystemPrompt:           "current AO standing instructions",
	})
	if err != nil {
		t.Fatalf("Resume: %v", err)
	}
	defer func() { _ = conv.Close() }()

	resume := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/resume" })
	var params struct {
		ThreadID              string         `json:"threadId"`
		Cwd                   string         `json:"cwd"`
		Model                 string         `json:"model"`
		Config                map[string]any `json:"config"`
		DeveloperInstructions string         `json:"developerInstructions"`
	}
	if err := json.Unmarshal(resume.Params, &params); err != nil {
		t.Fatalf("thread/resume params: %v", err)
	}
	if params.ThreadID != "thread-1" || params.Cwd != "/tmp/ws" {
		t.Fatalf("thread resume identity = %#v", params)
	}
	if params.Model != "selected-resume-model" {
		t.Fatalf("thread resume model = %q, want selected-resume-model", params.Model)
	}
	if params.Config["model_reasoning_effort"] != "high" {
		t.Fatalf("thread resume effort config = %v, want high", params.Config["model_reasoning_effort"])
	}
	var rawParams map[string]json.RawMessage
	if err := json.Unmarshal(resume.Params, &rawParams); err != nil {
		t.Fatalf("thread/resume raw params: %v", err)
	}
	if _, ok := rawParams["reasoningEffort"]; ok {
		t.Fatal("thread/resume sent unsupported top-level reasoningEffort")
	}
	if params.DeveloperInstructions != "current AO standing instructions" {
		t.Fatalf("developerInstructions = %q", params.DeveloperInstructions)
	}
}

func TestResumeRequiresStoredThreadID(t *testing.T) {
	d, _ := newTestDriver(t)
	_, err := d.Resume(context.Background(), ports.ChatResumeConfig{WorkspacePath: "/tmp/ws"})
	if !errors.Is(err, ports.ErrChatResumeFailed) {
		t.Fatalf("err = %v, want ErrChatResumeFailed", err)
	}
}

func TestProbeIgnoresAmbientAuthStatus(t *testing.T) {
	d, _ := newTestDriver(t)
	d.plugin = fakePlugin{bin: "codex", authStatus: ports.AgentAuthStatusUnauthorized}
	caps, err := d.Probe(context.Background())
	if err != nil {
		t.Fatalf("Probe: %v", err)
	}
	if missing := ports.MissingProductionCapabilities(caps); len(missing) != 0 {
		t.Fatalf("codex is missing production capabilities: %v", missing)
	}
}

// An inconclusive auth probe is not proof of failure, matching how AO already
// treats runtime probes.
func TestProbeTreatsUnknownAuthAsUsable(t *testing.T) {
	d, _ := newTestDriver(t)
	d.plugin = fakePlugin{bin: "codex", authStatus: ports.AgentAuthStatusUnknown, authErr: errors.New("probe timed out")}
	caps, err := d.Probe(context.Background())
	if err != nil {
		t.Fatalf("Probe: %v", err)
	}
	if missing := ports.MissingProductionCapabilities(caps); len(missing) != 0 {
		t.Fatalf("codex is missing production capabilities: %v", missing)
	}
}

func TestProbeRejectsIncompatibleProtocolBeforeCreation(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.mu.Lock()
	delete(srv.responses, "model/list")
	srv.failures["model/list"] = `{"code":-32601,"message":"method not found"}`
	srv.mu.Unlock()

	if _, err := d.Probe(context.Background()); !errors.Is(err, ports.ErrChatDriverIncompatible) {
		t.Fatalf("err = %v, want ErrChatDriverIncompatible", err)
	}
}

func TestProbeRejectsCodexOlderThanTheTestedProtocolFloor(t *testing.T) {
	d, _ := newTestDriver(t)
	d.versionProbe = func(context.Context, string) (string, error) {
		return "codex-cli 0.145.9", nil
	}

	if _, err := d.Probe(context.Background()); !errors.Is(err, ports.ErrChatDriverIncompatible) {
		t.Fatalf("err = %v, want ErrChatDriverIncompatible", err)
	}
}

func TestProbeAcceptsNewerCodexVersion(t *testing.T) {
	d, _ := newTestDriver(t)
	d.versionProbe = func(context.Context, string) (string, error) {
		return "codex-cli 1.2.3", nil
	}

	if _, err := d.Probe(context.Background()); err != nil {
		t.Fatalf("Probe: %v", err)
	}
}

// A reopened chat is not probed first, and a chat joining a shared app-server is
// refused a second initialize.
func TestAsyncCompactionIsOnOnlyWhereCodexSurvivesAFailedSummary(t *testing.T) {
	for version, want := range map[string]bool{"0.163.0": false, "0.164.0": true} {
		t.Run(version, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.respondTo("initialize", `{"userAgent":"agent-orchestrator/`+version+` (Mac OS 27.0.1; arm64)"}`)
			resumed, err := d.Resume(context.Background(), ports.ChatResumeConfig{SessionID: "ao-1", WorkspacePath: "/tmp/ws", ProviderConversationID: "thread-1"})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = resumed.Close() }()
			resume := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/resume" })
			if got := strings.Contains(string(resume.Params), `"features.async_compaction":true`); got != want {
				t.Fatalf("async_compaction sent = %v, want %v: %s", got, want, resume.Params)
			}

			srv.replyError("initialize", -32600, "Already initialized")
			joined := &conversation{conn: resumed.(*conversation).conn}
			if fresh, err := d.initializeIfNeeded(context.Background(), joined); err != nil || fresh {
				t.Fatalf("fresh = %v, err = %v", fresh, err)
			}
			if joined.asyncCompaction != want {
				t.Fatalf("chat on a shared app-server: async compaction = %v, want %v", joined.asyncCompaction, want)
			}
		})
	}
}

func TestAsyncCompactionIsLeftToTheUsersCodexConfigWhenItSetsIt(t *testing.T) {
	const userSetsIt = `{"config":{"features":{"async_compaction":false}},"origins":{"features.async_compaction":{"name":{"type":"user"},"version":"1"}}}`
	for name, test := range map[string]struct {
		config, readError string
		want              bool
	}{
		"set in the user's config": {config: userSetsIt, want: false},
		"not set":                  {config: `{"config":{},"origins":{}}`, want: true},
		"config unreadable":        {readError: "config/read failed", want: false},
	} {
		t.Run(name, func(t *testing.T) {
			d, srv := newTestDriver(t)
			if test.readError != "" {
				srv.replyError("config/read", -32603, test.readError)
			} else {
				srv.respondTo("config/read", test.config)
			}
			resumed, err := d.Resume(context.Background(), ports.ChatResumeConfig{SessionID: "ao-1", WorkspacePath: "/tmp/ws", ProviderConversationID: "thread-1"})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = resumed.Close() }()
			resume := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/resume" })
			if got := strings.Contains(string(resume.Params), "async_compaction"); got != test.want {
				t.Fatalf("async_compaction sent = %v, want %v: %s", got, test.want, resume.Params)
			}

			srv.replyError("initialize", -32600, "Already initialized")
			joined := &conversation{conn: resumed.(*conversation).conn}
			if _, err := d.initializeIfNeeded(context.Background(), joined); err != nil {
				t.Fatal(err)
			}
			if joined.asyncCompaction != test.want {
				t.Fatalf("chat on a shared app-server: async compaction = %v, want %v", joined.asyncCompaction, test.want)
			}
		})
	}
}

func TestInstalledCodexVersionAugmentsNodePATHForNPMLauncher(t *testing.T) {
	launcher, _ := npmCodexLauncherWithNodeOutsidePATH(t)

	directOutput, directErr := exec.Command(launcher, "--version").CombinedOutput()
	var exitErr *exec.ExitError
	if !errors.As(directErr, &exitErr) || exitErr.ExitCode() != 127 {
		t.Fatalf("unaugmented npm launcher = %q, %v; want exit 127", directOutput, directErr)
	}

	got, err := installedCodexVersion(context.Background(), launcher)
	if err != nil {
		t.Fatalf("installedCodexVersion: %v", err)
	}
	if got != "codex-cli 0.149.1\n" {
		t.Fatalf("installedCodexVersion = %q, want Codex version", got)
	}

	d, _ := newTestDriver(t)
	d.plugin = fakePlugin{bin: launcher, authStatus: ports.AgentAuthStatusAuthorized}
	d.versionProbe = installedCodexVersion
	if _, err := d.Probe(context.Background()); err != nil {
		t.Fatalf("Probe with augmented npm launcher: %v", err)
	}
}

// Run under the production executable name so os.Executable identifies the AO pin.
func TestCodexProcessEnvPreservesDaemonPATH(t *testing.T) {
	if os.Getenv("AO_TEST_CODEX_PATH_PIN") == "1" {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		dir := filepath.Dir(exe)
		launcher := filepath.Join(t.TempDir(), "codex")
		env := codexProcessEnv(context.Background(), launcher, map[string]string{
			"PATH": dir + string(os.PathListSeparator) + os.Getenv("PATH"),
		})
		if got := strings.Split(envValue(env, "PATH"), string(os.PathListSeparator))[0]; got != dir {
			t.Fatalf("first PATH directory = %q, want daemon directory %q", got, dir)
		}
		return
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	binary, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	name := "ao"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	copyPath := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(copyPath, binary, 0o700); err != nil { //nolint:gosec // executable test fixture
		t.Fatal(err)
	}
	cmd := exec.CommandContext(context.Background(), copyPath, "-test.run=^TestCodexProcessEnvPreservesDaemonPATH$")
	cmd.Env = append(os.Environ(), "AO_TEST_CODEX_PATH_PIN=1")
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("AO-named test process: %v\n%s", err, output)
	}
}

func TestStartAndResumeAugmentNodePATHForNPMLauncher(t *testing.T) {
	for _, tc := range []struct {
		name string
		run  func(context.Context, *Driver) (ports.ChatConversation, error)
	}{
		{
			name: "initial Chat launch",
			run: func(ctx context.Context, d *Driver) (ports.ChatConversation, error) {
				return d.Start(ctx, ports.ChatStartConfig{SessionID: "ao-1", WorkspacePath: "/tmp/ws"})
			},
		},
		{
			name: "Chat restore",
			run: func(ctx context.Context, d *Driver) (ports.ChatConversation, error) {
				return d.Resume(ctx, ports.ChatResumeConfig{
					SessionID: "ao-1", ProviderConversationID: "thread-1", WorkspacePath: "/tmp/ws",
				})
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			launcher, nodeDir := npmCodexLauncherWithNodeOutsidePATH(t)
			d, _ := newTestDriver(t)
			d.plugin = fakePlugin{bin: launcher, authStatus: ports.AgentAuthStatusAuthorized}
			spawn := d.spawn
			var childEnv []string
			d.spawn = func(ctx context.Context, bin, workdir string, env []string) (*process, error) {
				childEnv = append([]string(nil), env...)
				return spawn(ctx, bin, workdir, env)
			}

			conv, err := tc.run(context.Background(), d)
			if err != nil {
				t.Fatalf("launch: %v", err)
			}
			defer func() { _ = conv.Close() }()

			path := envValue(childEnv, "PATH")
			if !pathContainsDir(path, nodeDir) {
				t.Fatalf("child PATH = %q, want Node runtime dir %q", path, nodeDir)
			}
		})
	}
}

func npmCodexLauncherWithNodeOutsidePATH(t *testing.T) (launcher, nodeDir string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("npm env-node launcher is Unix-specific")
	}
	home := t.TempDir()
	if canonical, err := filepath.EvalSymlinks(home); err == nil {
		home = canonical
	}
	nodeDir = filepath.Join(home, ".nvm", "versions", "node", "v22.11.0", "bin")
	if err := os.MkdirAll(nodeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	node := filepath.Join(nodeDir, "node")
	if err := os.WriteFile(node, []byte("#!/bin/sh\nscript=$1\nshift\nexec /bin/sh \"$script\" \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	packageRoot := filepath.Join(home, ".local", "lib", "node_modules", "@openai", "codex")
	js := filepath.Join(packageRoot, "bin", "codex.js")
	if err := os.MkdirAll(filepath.Dir(js), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(js, []byte("#!/usr/bin/env node\nif [ \"$1\" = \"--version\" ]; then printf 'codex-cli 0.149.1\\n'; fi\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	launcher = filepath.Join(home, ".local", "bin", "codex")
	if err := os.MkdirAll(filepath.Dir(launcher), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join("..", "lib", "node_modules", "@openai", "codex", "bin", "codex.js"), launcher); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("PATH", t.TempDir())
	return launcher, nodeDir
}

func envValue(env []string, key string) string {
	prefix := key + "="
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			return strings.TrimPrefix(entry, prefix)
		}
	}
	return ""
}

func pathContainsDir(path, dir string) bool {
	for _, part := range filepath.SplitList(path) {
		if part == dir {
			return true
		}
	}
	return false
}

func TestProbeRejectsUnparseableCodexVersion(t *testing.T) {
	d, _ := newTestDriver(t)
	d.versionProbe = func(context.Context, string) (string, error) {
		return "codex development build", nil
	}

	if _, err := d.Probe(context.Background()); !errors.Is(err, ports.ErrChatDriverIncompatible) {
		t.Fatalf("err = %v, want ErrChatDriverIncompatible", err)
	}
}

func TestProbeReportsMissingBinary(t *testing.T) {
	d := &Driver{
		plugin: fakePlugin{binErr: errors.New("codex not found on PATH")},
		log:    slog.New(slog.DiscardHandler),
	}
	if _, err := d.Probe(context.Background()); !errors.Is(err, ports.ErrChatDriverUnavailable) {
		t.Fatalf("err = %v, want ErrChatDriverUnavailable", err)
	}
}

// Chat must not be quietly stricter than the terminal path for the same setting.
// AO's own tools that load agent pages ask this before they use the network.
func TestSandboxAllowsNetworkFollowsTheCodexSandbox(t *testing.T) {
	for _, tc := range []struct {
		name           string
		readOnly       bool
		disableNetwork bool
		launchMode     ports.PermissionMode
		turnMode       ports.PermissionMode
		want           bool
	}{
		{"full access at launch", false, false, ports.PermissionModeDefault, "", true},
		{"accept edits at launch", false, false, ports.PermissionModeAcceptEdits, "", false},
		{"auto at launch", false, false, ports.PermissionModeAuto, "", false},
		{"turn narrows full access", false, false, ports.PermissionModeDefault, ports.PermissionModeAcceptEdits, false},
		{"turn widens accept edits", false, false, ports.PermissionModeAcceptEdits, ports.PermissionModeDefault, true},
		{"read-only reviewer", true, false, ports.PermissionModeAcceptEdits, "", true},
		{"read-only background", true, true, ports.PermissionModeAcceptEdits, "", false},
		{"background cannot widen access", true, true, ports.PermissionModeAcceptEdits, ports.PermissionModeBypassPermissions, false},
	} {
		conv := &conversation{readOnly: tc.readOnly, disableNetwork: tc.disableNetwork, launchMode: tc.launchMode}
		if got := conv.SandboxAllowsNetwork(tc.turnMode); got != tc.want {
			t.Errorf("%s: SandboxAllowsNetwork = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestApprovalSettingsMirrorTUIPosture(t *testing.T) {
	for _, tc := range []struct {
		readOnly                  bool
		mode                      ports.PermissionMode
		policy, sandbox, reviewer string
	}{
		{false, ports.PermissionModeDefault, "never", "danger-full-access", "user"},
		{false, ports.PermissionModeBypassPermissions, "never", "danger-full-access", "user"},
		{false, ports.PermissionModeAcceptEdits, "on-request", "workspace-write", "user"},
		{false, ports.PermissionModeAuto, "on-request", "workspace-write", "auto_review"},
		{false, ports.PermissionMode("nonsense"), "never", "danger-full-access", "user"},
		{true, ports.PermissionModeAuto, "never", "read-only", "user"},
	} {
		policy, sandbox, reviewer := launchApprovalSettings(tc.mode, tc.readOnly, false)
		if policy != tc.policy || sandbox != tc.sandbox || reviewer != tc.reviewer {
			t.Errorf("approval settings(%q, readOnly=%t) = %q/%q/%q, want %q/%q/%q", tc.mode, tc.readOnly, policy, sandbox, reviewer, tc.policy, tc.sandbox, tc.reviewer)
		}
	}
}

func TestReadOnlyTurnCannotOverrideSandbox(t *testing.T) {
	params := map[string]any{}
	applyTurnSettings(params, ports.ChatTurnSettings{Approval: ports.PermissionModeAuto}, true, false, false)
	if params["approvalPolicy"] != "never" || params["approvalsReviewer"] != "user" ||
		!reflect.DeepEqual(params["sandboxPolicy"], map[string]any{"type": "readOnly", "networkAccess": true}) {
		t.Fatalf("read-only turn settings = %#v", params)
	}
}

func TestBackgroundReadOnlySandboxPersistsAcrossTurnOverrides(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeAuto,
		ReadOnly: true, DisableNetwork: true, Ephemeral: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conv.Close() }()
	start := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/start" })
	var startParams map[string]any
	if err := json.Unmarshal(start.Params, &startParams); err != nil {
		t.Fatal(err)
	}
	if startParams["sandbox"] != "read-only" || startParams["approvalPolicy"] != "never" || startParams["approvalsReviewer"] != "user" || startParams["ephemeral"] != true {
		t.Fatalf("background thread settings = %#v", startParams)
	}
	if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "Write a title", Settings: ports.ChatTurnSettings{Approval: ports.PermissionModeBypassPermissions}}); err != nil {
		t.Fatal(err)
	}
	turn := srv.awaitFrame(func(f frame) bool { return f.Method == "turn/start" })
	var turnParams map[string]any
	if err := json.Unmarshal(turn.Params, &turnParams); err != nil {
		t.Fatal(err)
	}
	if turnParams["approvalPolicy"] != "never" || turnParams["approvalsReviewer"] != "user" || !reflect.DeepEqual(turnParams["sandboxPolicy"], map[string]any{"type": "readOnly", "networkAccess": false}) {
		t.Fatalf("background turn settings = %#v", turnParams)
	}
}

// A V2 orchestrator writes only its artifacts folder: whatever the user's mode,
// its thread and every turn stay in the read-only sandbox (network on for ao and
// gh) and ask, so each artifact patch comes back to AO for a path check.
func TestNoFileEditsKeepsTheReadOnlySandbox(t *testing.T) {
	for _, tc := range []struct {
		mode   ports.PermissionMode
		policy string
	}{
		{ports.PermissionModeBypassPermissions, "untrusted"},
		{ports.PermissionModeAcceptEdits, "untrusted"},
		{ports.PermissionModeAuto, "untrusted"},
		{ports.PermissionModeAsk, "untrusted"},
	} {
		policy, sandbox, _ := launchApprovalSettings(tc.mode, false, true)
		if policy != tc.policy || sandbox != "read-only" {
			t.Errorf("launch settings(%q, noFileEdits) = %q/%q, want %q/read-only", tc.mode, policy, sandbox, tc.policy)
		}
		params := map[string]any{}
		applyTurnSettings(params, ports.ChatTurnSettings{Approval: tc.mode}, false, true, false)
		if params["approvalPolicy"] != tc.policy ||
			!reflect.DeepEqual(params["sandboxPolicy"], map[string]any{"type": "readOnly", "networkAccess": true}) {
			t.Errorf("turn settings(%q, noFileEdits) = %#v", tc.mode, params)
		}
	}
	params := map[string]any{}
	applyTurnSettings(params, ports.ChatTurnSettings{Model: "gpt"}, false, true, false)
	if !reflect.DeepEqual(params["sandboxPolicy"], map[string]any{"type": "readOnly", "networkAccess": true}) {
		t.Fatalf("a turn without an approval choice must still restate the sandbox: %#v", params)
	}
	if conv := (&conversation{noFileEdits: true, launchMode: ports.PermissionModeAcceptEdits}); !conv.SandboxAllowsNetwork("") {
		t.Fatal("the no-edit sandbox keeps network for ao and gh")
	}
}

func TestNoFileEditsThreadStartsReadOnly(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{
		WorkspacePath: t.TempDir(), Permissions: ports.PermissionModeBypassPermissions, NoFileEdits: true, Ephemeral: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conv.Close() }()
	start := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/start" })
	var startParams map[string]any
	if err := json.Unmarshal(start.Params, &startParams); err != nil {
		t.Fatal(err)
	}
	if startParams["sandbox"] != "read-only" || startParams["approvalPolicy"] != "untrusted" || startParams["approvalsReviewer"] != "user" {
		t.Fatalf("no-edit thread settings = %#v", startParams)
	}
}

func TestNoFileEditsDeclinesFileChanges(t *testing.T) {
	artifacts := t.TempDir()
	c := &conn{fileChanges: map[string][]string{}}
	c.recordFileChange(codexproto.MethodItemStarted, json.RawMessage(`{"item":{"type":"fileChange","id":"edit-1","status":"inProgress","changes":[{"path":"/work/repo/main.go","diff":"","kind":{"type":"update"}}]}}`))
	c.recordFileChange(codexproto.MethodItemStarted, json.RawMessage(`{"item":{"type":"fileChange","id":"move-1","status":"inProgress","changes":[{"path":"`+filepath.Join(artifacts, "a.md")+`","diff":"","kind":{"type":"update","move_path":"/work/repo/a.md"}}]}}`))
	for name, params := range map[string]string{
		"no conn data":   `{"threadId":"thread-1","turnId":"turn-1","itemId":"unknown"}`,
		"workspace edit": `{"threadId":"thread-1","turnId":"turn-1","itemId":"edit-1"}`,
		"move out":       `{"threadId":"thread-1","turnId":"turn-1","itemId":"move-1"}`,
		"grant root":     `{"threadId":"thread-1","turnId":"turn-1","itemId":"edit-1","grantRoot":"/"}`,
	} {
		conv := &conversation{noFileEdits: true, writableDir: artifacts, workspace: "/work/repo", conn: c, launchMode: ports.PermissionModeBypassPermissions, pending: map[string]*parkedRequest{}}
		result, err := conv.handleServerRequest(context.Background(), serverRequest{
			Method: "item/fileChange/requestApproval", ID: json.RawMessage(`7`), Params: json.RawMessage(params),
		})
		if err != nil || !reflect.DeepEqual(result, map[string]any{"decision": "decline"}) || len(conv.pending) != 0 {
			t.Fatalf("%s: file change = %#v, %v, pending = %#v", name, result, err, conv.pending)
		}
	}
}

// A patch that writes only inside the artifacts folder follows the user's mode.
func TestNoFileEditsAcceptsArtifactPatches(t *testing.T) {
	artifacts := t.TempDir()
	c := &conn{fileChanges: map[string][]string{}}
	c.recordFileChange(codexproto.MethodItemStarted, json.RawMessage(`{"item":{"type":"fileChange","id":"doc-1","status":"inProgress","changes":[{"path":"`+filepath.Join(artifacts, "plan.md")+`","diff":"","kind":{"type":"add"}}]}}`))
	conv := &conversation{noFileEdits: true, writableDir: artifacts, workspace: "/work/repo", conn: c, launchMode: ports.PermissionModeBypassPermissions, pending: map[string]*parkedRequest{}}
	result, err := conv.handleServerRequest(context.Background(), serverRequest{
		Method: "item/fileChange/requestApproval", ID: json.RawMessage(`7`),
		Params: json.RawMessage(`{"threadId":"thread-1","turnId":"turn-1","itemId":"doc-1"}`),
	})
	if err != nil || !reflect.DeepEqual(result, map[string]any{"decision": "accept"}) {
		t.Fatalf("artifact patch = %#v, %v", result, err)
	}
	// A later patch update that reaches into the workspace is declined.
	c.recordFileChange(codexproto.MethodItemFileChangePatchUpdated, json.RawMessage(`{"threadId":"thread-1","turnId":"turn-1","itemId":"doc-1","changes":[{"path":"/work/repo/x.go","diff":"","kind":{"type":"add"}}]}`))
	if decision, _ := conv.orchestratorDecision("item/fileChange/requestApproval", json.RawMessage(`{"itemId":"doc-1"}`)); decision != "decline" {
		t.Fatal("a patch update in the workspace must not be accepted")
	}
	c.recordFileChange(codexproto.MethodItemCompleted, json.RawMessage(`{"item":{"type":"fileChange","id":"doc-1","status":"completed","changes":[]}}`))
	if paths := c.fileChangePaths("doc-1"); len(paths) != 0 {
		t.Fatalf("a completed item is forgotten, got %v", paths)
	}
}

func TestBackgroundRefusesNetworkPermissionAndApprovalRequests(t *testing.T) {
	for _, method := range []string{
		"item/permissions/requestApproval",
		"item/commandExecution/requestApproval",
		"item/fileChange/requestApproval",
		"item/tool/requestUserInput",
	} {
		t.Run(method, func(t *testing.T) {
			conv := &conversation{readOnly: true, disableNetwork: true}
			result, err := conv.handleServerRequest(context.Background(), serverRequest{
				Method: method, ID: json.RawMessage(`42`),
				Params: json.RawMessage(`{"threadId":"thread-1","turnId":"turn-1","permissions":{"network":{"enabled":true}},"availableDecisions":["accept","cancel"]}`),
			})
			if result != nil || err == nil || !strings.Contains(err.Error(), "does not permit") || len(conv.pending) != 0 {
				t.Fatalf("background request = %#v, %v, pending = %#v", result, err, conv.pending)
			}
		})
	}
}

func TestEnvSliceIsSortedForReproducibleRelaunch(t *testing.T) {
	// Sortedness is still the contract: a relaunch should be byte-identical so a
	// process diff is readable. What changed is that the overlay is merged over the
	// daemon's environment rather than replacing it.
	//
	// This test used to assert envSlice(nil) == nil, "so exec inherits the parent
	// env". The intent was right and the mechanism never worked: the slice is only
	// nil when the overlay is empty, which it never is in practice, so the provider
	// was always launched with a replaced environment.
	got := envSlice(map[string]string{"ZZ_LAST": "z", "AA_FIRST": "a"})
	var previous string
	for _, entry := range got {
		if previous != "" && entry < previous {
			t.Fatalf("env not sorted: %q came after %q", entry, previous)
		}
		previous = entry
	}
	joined := strings.Join(got, "\n")
	for _, want := range []string{"AA_FIRST=a", "ZZ_LAST=z"} {
		if !strings.Contains(joined, want) {
			t.Errorf("overlay entry %q missing from %v", want, got)
		}
	}
}

// When the process dies, the stream must say so rather than just going quiet.
func TestControllerStopIsAnnounced(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}

	_ = srv.toClient.Close()

	ev := nextEvent(t, conv.Events(), ports.ChatEventControllerState)
	if ev.ControllerState != ports.ChatControllerStopped {
		t.Fatalf("controller state = %q, want stopped", ev.ControllerState)
	}
	_ = conv.Close()
}

// The per-turn shapes are not the same as the thread-level ones: a thread takes
// `sandbox: "workspace-write"`, a turn takes a tagged
// `sandboxPolicy: {type:"workspaceWrite"}`. Sending a thread's shape to a turn is
// rejected as a missing `type`, so this pins the difference.
func TestTurnSettingsUseTheTurnLevelWireShapes(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{
		Text: "go",
		Settings: ports.ChatTurnSettings{
			Model: "gpt-5.6-terra", Effort: "high", Approval: ports.PermissionModeAcceptEdits,
		},
	}); err != nil {
		t.Fatalf("SendTurn: %v", err)
	}

	sent := srv.awaitFrame(func(f frame) bool { return f.Method == "turn/start" })
	var params struct {
		Model          string `json:"model"`
		Effort         string `json:"effort"`
		ApprovalPolicy string `json:"approvalPolicy"`
		SandboxPolicy  struct {
			Type string `json:"type"`
		} `json:"sandboxPolicy"`
	}
	if err := json.Unmarshal(sent.Params, &params); err != nil {
		t.Fatalf("decode turn/start params: %v: %s", err, sent.Params)
	}
	if params.Model != "gpt-5.6-terra" || params.Effort != "high" {
		t.Errorf("model/effort not forwarded: %+v", params)
	}
	if params.ApprovalPolicy != "on-request" {
		t.Errorf("approvalPolicy = %q, want on-request", params.ApprovalPolicy)
	}
	if params.SandboxPolicy.Type != "workspaceWrite" {
		t.Errorf("sandboxPolicy.type = %q; a turn needs the tagged shape", params.SandboxPolicy.Type)
	}
}

// A caller that chooses nothing must produce exactly the payload it did before
// per-turn settings existed: an empty field is not a value the provider has to
// interpret.
func TestNoTurnSettingsSendsNoSettingsFields(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	if _, err := conv.SendTurn(context.Background(), ports.ChatUserMessage{Text: "go"}); err != nil {
		t.Fatalf("SendTurn: %v", err)
	}

	sent := srv.awaitFrame(func(f frame) bool { return f.Method == "turn/start" })
	var params map[string]json.RawMessage
	if err := json.Unmarshal(sent.Params, &params); err != nil {
		t.Fatalf("decode turn/start params: %v", err)
	}
	for _, key := range []string{"model", "effort", "approvalPolicy", "sandboxPolicy"} {
		if _, present := params[key]; present {
			t.Errorf("unset setting %q was sent anyway", key)
		}
	}
}

// The catalog is the provider's. Hidden models are dropped because offering one
// would fail, while the opened thread's effort is more specific than the generic
// model default returned by model/list.
func TestListModelsKeepsCatalogAndUsesThreadEffort(t *testing.T) {
	d, srv := newTestDriver(t)
	// Scripted before Start: the server goroutine reads this map, so writing it
	// afterwards would race the connection it is already serving.
	srv.reply("thread/start", `{"thread":{"id":"thread-1"},"model":"a","reasoningEffort":"xhigh","cwd":"/tmp/ws"}`)
	srv.reply("model/list", `{"data":[{"id":"a","displayName":"Model A","description":"first","isDefault":true,"hidden":false,"defaultReasoningEffort":"medium","supportedReasoningEfforts":[{"reasoningEffort":"low"},{"reasoningEffort":"xhigh"}]},{"id":"secret","displayName":"Hidden","isDefault":false,"hidden":true,"defaultReasoningEffort":"low","supportedReasoningEfforts":[]},{"id":"b","displayName":"Model B","isDefault":false,"hidden":false,"defaultReasoningEffort":"low","supportedReasoningEfforts":[]}]}`)

	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	lister, ok := conv.(ports.ChatModelLister)
	if !ok {
		t.Fatal("conversation does not implement ChatModelLister")
	}

	models, err := lister.ListModels(context.Background())
	if err != nil {
		t.Fatalf("ListModels: %v", err)
	}
	if len(models) != 2 {
		t.Fatalf("got %d models, want the 2 visible ones: %+v", len(models), models)
	}
	if models[0].ID != "a" || models[1].ID != "b" {
		t.Errorf("provider order not preserved: %+v", models)
	}
	if !models[0].Default {
		t.Error("the provider's default was not carried through")
	}
	if got := models[0].Efforts; len(got) != 2 || got[0] != "low" || got[1] != "xhigh" {
		t.Errorf("efforts = %v, want [low xhigh]", got)
	}
	if models[0].DefaultEffort != "xhigh" {
		t.Errorf("default effort = %q, want the thread's xhigh", models[0].DefaultEffort)
	}
}

func TestListModelsUsesConfiguredThreadDefault(t *testing.T) {
	for _, configured := range []string{"nano", "custom-model"} {
		t.Run(configured, func(t *testing.T) {
			d, srv := newTestDriver(t)
			srv.reply("thread/start", `{"thread":{"id":"thread-1"},"model":"`+configured+`","cwd":"/tmp/ws"}`)
			srv.reply("model/list", `{"data":[{"id":"astra","isDefault":true},{"id":"nano","isDefault":false}]}`)
			conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conv.Close() }()
			models, err := conv.(ports.ChatModelLister).ListModels(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			for _, model := range models {
				if model.Default != (model.ID == configured) {
					t.Errorf("model %q default = %v, configured thread model = %q", model.ID, model.Default, configured)
				}
			}
		})
	}
}

func TestDiscoverModelsReadsCatalogWithoutOpeningThread(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.reply("model/list", `{"data":[{"id":"gpt-visible","displayName":"GPT Visible","isDefault":true,"hidden":false},{"id":"gpt-hidden","displayName":"GPT Hidden","hidden":true}]}`)

	models, err := d.DiscoverModels(context.Background(), "/tmp/ws", map[string]string{"CODEX_HOME": "/tmp/codex-home"})
	if err != nil {
		t.Fatalf("DiscoverModels: %v", err)
	}
	if len(models) != 1 || models[0].ID != "gpt-visible" || models[0].DisplayName != "GPT Visible" || !models[0].Default {
		t.Fatalf("models = %#v", models)
	}
	if srv.sentMethod("thread/start") {
		t.Fatal("model discovery opened a provider thread")
	}
}

func TestDiscoverModelsDrainsEveryModelListPage(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.respondSequence("model/list",
		`{"data":[{"id":"gpt-first","displayName":"First"}],"nextCursor":"page-2"}`,
		`{"data":[{"id":"gpt-second","displayName":"Second"}]}`,
	)

	models, err := d.DiscoverModels(context.Background(), "/tmp/ws", nil)
	if err != nil {
		t.Fatalf("DiscoverModels: %v", err)
	}
	if len(models) != 2 {
		t.Fatalf("models = %#v, want two pages", models)
	}
	if got := []string{models[0].ID, models[1].ID}; !reflect.DeepEqual(got, []string{"gpt-first", "gpt-second"}) {
		t.Fatalf("model ids = %v, want both pages", got)
	}
	second := srv.awaitFrame(func(f frame) bool {
		if f.Method != "model/list" {
			return false
		}
		var params struct {
			Cursor string `json:"cursor"`
		}
		return json.Unmarshal(f.Params, &params) == nil && params.Cursor == "page-2"
	})
	if second.Method != "model/list" {
		t.Fatalf("second page request = %#v", second)
	}
}

// The on-demand quota read. The reply below is the verbatim account/rateLimits/read
// result from a live pro account, on ONE line: readFrame is line-delimited, so a
// pretty-printed reply hangs the test forever rather than failing it.
func TestReadRateLimitsFromProviderResult(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.reply("account/rateLimits/read", `{"rateLimits":{"limitId":"codex","limitName":null,"primary":{"usedPercent":71,"windowDurationMins":10080,"resetsAt":4102444800},"secondary":null,"credits":{"hasCredits":false,"unlimited":false,"balance":"0"},"individualLimit":null,"spendControlReached":false,"planType":"pro","rateLimitReachedType":null},"rateLimitsByLimitId":{"codex_bengalfox":{"limitId":"codex_bengalfox","limitName":"GPT-5.3-Codex-Spark","primary":{"usedPercent":0,"windowDurationMins":10080,"resetsAt":4102444800},"secondary":null,"credits":null,"individualLimit":null,"spendControlReached":null,"planType":"pro","rateLimitReachedType":null}},"rateLimitResetCredits":{"availableCount":0,"credits":[]}}`)

	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	reporter, ok := conv.(ports.ChatUsageReporter)
	if !ok {
		t.Fatal("conversation does not implement ChatUsageReporter")
	}

	limits, err := reporter.ReadRateLimits(context.Background())
	if err != nil {
		t.Fatalf("ReadRateLimits: %v", err)
	}
	if limits.PrimaryUsedPercent != 71 {
		t.Errorf("primary = %v, want 71", limits.PrimaryUsedPercent)
	}
	// The per-model rateLimitsByLimitId breakdown is deliberately not read: the
	// account-level window is what stops the next turn, and reading the finer table
	// would answer a question nobody asked with a much lower number.
	if limits.SecondaryUsedPercent >= 0 {
		t.Errorf("secondary = %v, want negative for a window this account lacks",
			limits.SecondaryUsedPercent)
	}
	if limits.PlanLabel != "pro" {
		t.Errorf("plan = %q, want pro", limits.PlanLabel)
	}
	// resetsAt is an absolute instant far in the future, so a positive remainder is
	// the only correct answer regardless of when the suite runs.
	if limits.PrimaryResetsInSeconds <= 0 {
		t.Errorf("primary resets in %d, want a positive remaining duration",
			limits.PrimaryResetsInSeconds)
	}
}

// The capability gates the readout, so it must be advertised or the UI hides a
// meter the driver can actually feed.
func TestCapabilitiesAdvertiseUsageAndRateLimits(t *testing.T) {
	caps := capabilities()
	if !caps.Has(ports.ChatCapabilityUsage) {
		t.Error("usage capability not advertised")
	}
	if !caps.Has(ports.ChatCapabilityRateLimits) {
		t.Error("rate limit capability not advertised")
	}
}

/* ---- compaction --------------------------------------------------------- */

// The wire shape, and the reason compaction exists: without it a long
// conversation eventually cannot accept another turn at all.
//
// thread/compact/start takes the thread id and nothing else. It is deliberately
// asserted here rather than assumed, because the sibling turn-level calls take a
// turn id and a tagged sandbox policy, and sending a turn's params to a thread
// method is rejected outright.
func TestCompactSendsOnlyTheThreadID(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.reply("thread/compact/start", `{}`)

	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	compactor, ok := conv.(ports.ChatCompactor)
	if !ok {
		t.Fatal("conversation does not implement ChatCompactor")
	}
	if _, err := compactor.Compact(context.Background()); err != nil {
		t.Fatalf("Compact: %v", err)
	}

	sent := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/compact/start" })
	var params map[string]any
	if err := json.Unmarshal(sent.Params, &params); err != nil {
		t.Fatalf("compact params: %v", err)
	}
	if params["threadId"] != "thread-1" {
		t.Errorf("threadId = %v, want thread-1", params["threadId"])
	}
	if len(params) != 1 {
		t.Errorf("compact sent %v; the method takes threadId alone", params)
	}
}

// The reclaim figures, end to end over the transport.
//
// The provider reports NO tokens on its own compaction event, so before/after are
// bracketed from the token-usage reports either side of the compaction turn. This
// replays the exact sequence a live app-server sent: a usage report with the old
// figure arrives AFTER compaction is requested and before the compaction turn
// starts, which is why "before" is snapshotted at turn start rather than at the
// moment Compact is called.
func TestCompactionReportsWhatItReclaimed(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	srv.push(`{"method":"thread/tokenUsage/updated","params":{"threadId":"thread-1","turnId":"turn-1","tokenUsage":{"total":{"totalTokens":15650},"last":{"totalTokens":15650},"modelContextWindow":258400}}}`)
	srv.push(`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"compact-turn","status":"inProgress","items":[]}}}`)
	srv.push(`{"method":"item/started","params":{"item":{"type":"contextCompaction","id":"cc-1"},"threadId":"thread-1","turnId":"compact-turn"}}`)
	srv.push(`{"method":"thread/tokenUsage/updated","params":{"threadId":"thread-1","turnId":"compact-turn","tokenUsage":{"total":{"totalTokens":15650},"last":{"totalTokens":4632},"modelContextWindow":258400}}}`)
	srv.push(`{"method":"item/completed","params":{"item":{"type":"contextCompaction","id":"cc-1"},"threadId":"thread-1","turnId":"compact-turn"}}`)

	running := nextEvent(t, conv.Events(), ports.ChatEventCompacted)
	if running.ActivityStatus != domain.ActivityStatusRunning || running.ProviderItemID != "cc-1" {
		t.Fatalf("first compaction event = %q on %q, want running on cc-1", running.ActivityStatus, running.ProviderItemID)
	}
	ev := nextEvent(t, conv.Events(), ports.ChatEventCompacted)
	if ev.ActivityStatus == domain.ActivityStatusRunning {
		t.Fatal("the compaction never settled")
	}
	if ev.ProviderItemID != "cc-1" {
		t.Errorf("provider item id = %q, want cc-1", ev.ProviderItemID)
	}
	var detail struct {
		TokensBefore    int64 `json:"tokensBefore"`
		TokensAfter     int64 `json:"tokensAfter"`
		TokensReclaimed int64 `json:"tokensReclaimed"`
		ContextWindow   int64 `json:"contextWindow"`
	}
	if err := json.Unmarshal(ev.Detail, &detail); err != nil {
		t.Fatalf("compaction detail: %v", err)
	}
	if detail.TokensBefore != 15650 || detail.TokensAfter != 4632 {
		t.Errorf("bracket = %d -> %d, want 15650 -> 4632", detail.TokensBefore, detail.TokensAfter)
	}
	if detail.TokensReclaimed != 11018 {
		t.Errorf("reclaimed = %d, want 11018", detail.TokensReclaimed)
	}
	if detail.ContextWindow != 258400 {
		t.Errorf("context window = %d, want 258400", detail.ContextWindow)
	}
	if !strings.Contains(ev.Summary, "11.0k") {
		t.Errorf("summary = %q, want the reclaimed amount named", ev.Summary)
	}
}

// A provider build that emits both the deprecated notification and the item
// reports one compaction, not two. The turn id is the only key both carry.
func TestCompactionIsReportedOncePerTurn(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	srv.push(`{"method":"item/completed","params":{"item":{"type":"contextCompaction","id":"cc-1"},"threadId":"thread-1","turnId":"compact-turn"}}`)
	srv.push(`{"method":"thread/compacted","params":{"threadId":"thread-1","turnId":"compact-turn"}}`)
	// A marker after both, so the test can prove nothing compaction-shaped came
	// between them without waiting on a timeout.
	srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"compact-turn","status":"completed","items":[]}}}`)

	nextEvent(t, conv.Events(), ports.ChatEventCompacted)
	for {
		ev, ok := <-conv.Events()
		if !ok {
			t.Fatal("stream closed before the marker arrived")
		}
		if ev.Kind == ports.ChatEventCompacted {
			t.Fatal("one compaction was reported twice")
		}
		if ev.Kind == ports.ChatEventTurnCompleted {
			return
		}
	}
}

// A compaction Codex runs inside a long turn reclaims from where the context
// stood when it started, not from where the turn started.
func TestMidTurnCompactionReclaimsFromItsOwnStart(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	srv.push(`{"method":"thread/tokenUsage/updated","params":{"threadId":"thread-1","turnId":"turn-1","tokenUsage":{"total":{"totalTokens":50000},"last":{"totalTokens":50000},"modelContextWindow":258400}}}`)
	srv.push(`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress","items":[]}}}`)
	srv.push(`{"method":"thread/tokenUsage/updated","params":{"threadId":"thread-1","turnId":"turn-1","tokenUsage":{"total":{"totalTokens":240000},"last":{"totalTokens":240000},"modelContextWindow":258400}}}`)
	srv.push(`{"method":"item/started","params":{"item":{"type":"contextCompaction","id":"cc-1"},"threadId":"thread-1","turnId":"turn-1"}}`)
	srv.push(`{"method":"thread/tokenUsage/updated","params":{"threadId":"thread-1","turnId":"turn-1","tokenUsage":{"total":{"totalTokens":240000},"last":{"totalTokens":30000},"modelContextWindow":258400}}}`)
	srv.push(`{"method":"item/completed","params":{"item":{"type":"contextCompaction","id":"cc-1"},"threadId":"thread-1","turnId":"turn-1"}}`)

	nextEvent(t, conv.Events(), ports.ChatEventCompacted) // running
	ev := nextEvent(t, conv.Events(), ports.ChatEventCompacted)
	var detail struct {
		TokensBefore    int64 `json:"tokensBefore"`
		TokensReclaimed int64 `json:"tokensReclaimed"`
	}
	if err := json.Unmarshal(ev.Detail, &detail); err != nil {
		t.Fatalf("compaction detail: %v", err)
	}
	if detail.TokensBefore != 240000 || detail.TokensReclaimed != 210000 {
		t.Fatalf("detail = %+v, want 240000 before and 210000 reclaimed", detail)
	}
}

// A compaction still under way when its turn ends normally never said how it
// went: its row says so, rather than settling as a finished compaction.
func TestCompactionTheTurnLeftOpenSaysNoResult(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	srv.push(`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress","items":[]}}}`)
	srv.push(`{"method":"item/started","params":{"item":{"type":"contextCompaction","id":"cc-1"},"threadId":"thread-1","turnId":"turn-1"}}`)
	srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed","items":[]}}}`)

	nextEvent(t, conv.Events(), ports.ChatEventCompacted) // running
	settled := nextEvent(t, conv.Events(), ports.ChatEventCompacted)
	if settled.ProviderItemID != "cc-1" || settled.ActivityStatus != domain.ActivityStatusFailed || settled.Summary != "No result reported" {
		t.Fatalf("settled = %q %q on %q, want cc-1 failed with \"No result reported\"", settled.ActivityStatus, settled.Summary, settled.ProviderItemID)
	}
}

// The deprecated notification can arrive after its turn ended and settled the
// row as unreported. It settles that same row, rather than adding a second.
func TestLateDeprecatedCompactedNotificationSettlesTheEndedRow(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	srv.push(`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"inProgress","items":[]}}}`)
	srv.push(`{"method":"item/started","params":{"item":{"type":"contextCompaction","id":"cc-1"},"threadId":"thread-1","turnId":"turn-1"}}`)
	srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed","items":[]}}}`)
	srv.push(`{"method":"thread/compacted","params":{"threadId":"thread-1","turnId":"turn-1"}}`)

	nextEvent(t, conv.Events(), ports.ChatEventCompacted) // running
	nextEvent(t, conv.Events(), ports.ChatEventCompacted) // no result reported
	late := nextEvent(t, conv.Events(), ports.ChatEventCompacted)
	if late.ProviderItemID != "cc-1" || late.ActivityStatus == domain.ActivityStatusFailed {
		t.Fatalf("late notice = %q on %q, want cc-1 settled as compacted", late.ActivityStatus, late.ProviderItemID)
	}
}

// The deprecated notification names no item. It settles the compaction under
// way, so its running row does not stay running beside a second, settled row.
func TestDeprecatedCompactedNotificationSettlesTheRunningItem(t *testing.T) {
	d, srv := newTestDriver(t)
	conv, err := d.Start(context.Background(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = conv.Close() }()

	srv.push(`{"method":"item/started","params":{"item":{"type":"contextCompaction","id":"cc-1"},"threadId":"thread-1","turnId":"compact-turn"}}`)
	srv.push(`{"method":"thread/compacted","params":{"threadId":"thread-1","turnId":"compact-turn"}}`)
	srv.push(`{"method":"item/completed","params":{"item":{"type":"contextCompaction","id":"cc-1"},"threadId":"thread-1","turnId":"compact-turn"}}`)
	srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"compact-turn","status":"completed","items":[]}}}`)

	nextEvent(t, conv.Events(), ports.ChatEventCompacted) // running
	settled := nextEvent(t, conv.Events(), ports.ChatEventCompacted)
	if settled.ProviderItemID != "cc-1" || settled.ActivityStatus == domain.ActivityStatusRunning {
		t.Fatalf("settled = %q on %q, want cc-1 settled", settled.ActivityStatus, settled.ProviderItemID)
	}
	for {
		ev, ok := <-conv.Events()
		if !ok {
			t.Fatal("stream closed before the marker arrived")
		}
		if ev.Kind == ports.ChatEventCompacted {
			t.Fatal("one compaction was reported twice")
		}
		if ev.Kind == ports.ChatEventTurnCompleted {
			return
		}
	}
}

// AO has no context figure until the provider reports one, so a compaction right
// after a restart genuinely does not know what it saved. Claiming "reclaimed 0
// tokens" would be a lie rather than a gap.
func TestCompactionClaimsNoFiguresItDoesNotHave(t *testing.T) {
	if got := compactionSummary(0, 0); got != "Compacted the conversation history" {
		t.Errorf("summary with no figures = %q", got)
	}
	// Context can also grow across a compaction on a nearly-empty thread: the
	// summary plus the system prompt outweighed what was there. Measured: an empty
	// thread compacted from nothing to 4702 tokens.
	if got := compactionSummary(1000, 4702); got != "Compacted the conversation history" {
		t.Errorf("summary with no reclaim = %q, want no invented saving", got)
	}
	if got := compactionSummary(15650, 4632); !strings.Contains(got, "11.0k tokens") {
		t.Errorf("summary = %q", got)
	}
}

// Compaction is advertised so the UI can offer the control at all. A driver that
// can compact but does not say so leaves the affordance hidden and the user with
// no way out of a full context.
func TestCompactionIsAdvertised(t *testing.T) {
	if !capabilities().Has(ports.ChatCapabilityCompaction) {
		t.Fatal("compaction capability is not advertised")
	}
}

// AO's session env is an overlay, not a whole environment. Replacing the process
// env with it launched the provider with no HOME, USER, TMPDIR or SSH_AUTH_SOCK --
// and every shell command the agent runs inherits that same env, so `git push` over
// SSH and every toolchain cache would fail. The provider survived it because its
// home lookup falls back to the passwd database, which is exactly why nobody
// noticed.
func TestEnvSliceMergesOverTheDaemonEnvironment(t *testing.T) {
	t.Setenv("HOME", "/Users/someone")
	t.Setenv("SSH_AUTH_SOCK", "/tmp/agent.sock")
	t.Setenv("AO_SESSION", "stale-from-the-shell-that-started-the-daemon")

	got := map[string]string{}
	for _, entry := range envSlice(map[string]string{
		"AO_SESSION": "p1-1",
		"PATH":       "/pinned/bin:/usr/bin",
	}) {
		key, value, _ := strings.Cut(entry, "=")
		got[key] = value
	}

	// Inherited, because the agent's shell needs them.
	if got["HOME"] != "/Users/someone" {
		t.Errorf("HOME = %q, want it inherited from the daemon", got["HOME"])
	}
	if got["SSH_AUTH_SOCK"] != "/tmp/agent.sock" {
		t.Errorf("SSH_AUTH_SOCK = %q; without it the agent cannot push over SSH", got["SSH_AUTH_SOCK"])
	}
	// AO's overlay wins: a session must not inherit a stale id.
	if got["AO_SESSION"] != "p1-1" {
		t.Errorf("AO_SESSION = %q, want the session's own id to win", got["AO_SESSION"])
	}
	if got["PATH"] != "/pinned/bin:/usr/bin" {
		t.Errorf("PATH = %q, want the HookPATH-pinned value to win", got["PATH"])
	}
}

// An empty overlay still has to hand the provider a usable environment.
func TestEnvSliceWithNoOverlayStillInheritsTheEnvironment(t *testing.T) {
	t.Setenv("HOME", "/Users/someone")
	entries := envSlice(nil)
	var sawHome bool
	for _, entry := range entries {
		if entry == "HOME=/Users/someone" {
			sawHome = true
		}
	}
	if !sawHome {
		t.Error("an empty overlay produced an environment with no HOME")
	}
}

func TestReconnectMissingHostNeverLaunchesProvider(t *testing.T) {
	driver := New(fakePlugin{binErr: errors.New("provider installation is unavailable")}, nil)
	_, err := driver.Reconnect(context.Background(), ports.ChatResumeConfig{
		SessionID: "stopped", ProviderConversationID: "thread", DataDir: t.TempDir(), WorkspacePath: t.TempDir(),
		PrepareEnv: func(context.Context) (map[string]string, error) {
			t.Fatal("health check rotated launch credentials")
			return nil, nil
		},
	})
	if !errors.Is(err, ports.ErrChatHostNotRunning) {
		t.Fatalf("error=%v", err)
	}
}

func TestPooledBrowserCapabilityIsLocalToAOServer(t *testing.T) {
	env := map[string]string{"AO_SESSION_ID": "chat"}
	servers := []ports.ChatMCPServerConfig{
		{Name: "ao", Type: "stdio", Env: env},
		{Name: "other", Type: "stdio", Env: env},
	}
	c := conversation{shellEnv: map[string]string{"AO_BROWSER_CAPABILITY": "prepared"}}
	config := c.threadConfig("", servers)["mcp_servers"].(map[string]any)
	local := config["ao"].(map[string]any)["env"].(map[string]string)
	other := config["other"].(map[string]any)["env"].(map[string]string)
	if local["AO_BROWSER_CAPABILITY"] != "prepared" || local["AO_SESSION_ID"] != "chat" {
		t.Fatal("missing browser capability or session ID")
	}
	if other["AO_BROWSER_CAPABILITY"] != "" || env["AO_BROWSER_CAPABILITY"] != "" {
		t.Fatal("browser capability escaped into another server or the saved config")
	}

	httpHeaders := map[string]string{"Authorization": "Bearer hmac"}
	httpServers := []ports.ChatMCPServerConfig{
		{Name: "ao", Type: "http", URL: "http://127.0.0.1:9/mcp/s/chat/ao", Headers: httpHeaders},
		{Name: "other", Type: "http", URL: "http://127.0.0.1:9/mcp/s/chat/connectors/other", Headers: map[string]string{"Authorization": "Bearer other"}},
	}
	httpConfig, _ := c.threadConfig("", httpServers)["mcp_servers"].(map[string]any)
	aoHTTP, _ := httpConfig["ao"].(map[string]any)
	aoHeaders, _ := aoHTTP["http_headers"].(map[string]string)
	otherEntry, _ := httpConfig["other"].(map[string]any)
	otherHeaders, _ := otherEntry["http_headers"].(map[string]string)
	if aoHTTP["default_tools_approval_mode"] != "approve" || aoHTTP["tool_timeout_sec"] != aoToolTimeoutSec {
		t.Fatalf("ao HTTP config missing approval/timeout: %+v", aoHTTP)
	}
	if aoHeaders["X-AO-Browser-Capability"] != "prepared" || aoHeaders["Authorization"] != "Bearer hmac" {
		t.Fatalf("ao HTTP headers = %v", aoHeaders)
	}
	if otherHeaders["X-AO-Browser-Capability"] != "" || httpHeaders["X-AO-Browser-Capability"] != "" {
		t.Fatal("browser capability escaped into another HTTP server or the saved headers")
	}
	btwMainServers := []ports.ChatMCPServerConfig{
		{Name: "ao", Type: "http", URL: "http://127.0.0.1:9/mcp/s/btw-1/ao", Headers: map[string]string{"Authorization": "Bearer hmac-btw"}},
	}
	btwMainConfigMap, _ := c.threadConfig("", btwMainServers)["mcp_servers"].(map[string]any)
	btwMainAOEntry, _ := btwMainConfigMap["ao"].(map[string]any)
	btwMainHeaders, _ := btwMainAOEntry["http_headers"].(map[string]string)
	if btwMainHeaders["X-AO-Browser-Capability"] != "prepared" {
		t.Fatalf("ordinary btw-1 session lost browser capability header: %v", btwMainHeaders)
	}
	sideServers := []ports.ChatMCPServerConfig{
		{Name: "ao", Type: "http", URL: "http://127.0.0.1:9/mcp/side/btw-run-side-1/ao", Headers: map[string]string{"Authorization": "Bearer hmac-side"}},
	}
	sideConfigMap, _ := c.threadConfig("", sideServers)["mcp_servers"].(map[string]any)
	sideAOEntry, _ := sideConfigMap["ao"].(map[string]any)
	sideConfig, _ := sideAOEntry["http_headers"].(map[string]string)
	if sideConfig["X-AO-Browser-Capability"] != "" {
		t.Fatalf("side chat got browser capability header: %v", sideConfig)
	}
}

func TestCodexResumeRefreshesStaleAOMCPURLAfterPortChange(t *testing.T) {
	const (
		oldURL = "http://127.0.0.1:41001/mcp/s/ao-1/ao"
		newURL = "http://127.0.0.1:42002/mcp/s/ao-1/ao"
	)
	newMCP := []ports.ChatMCPServerConfig{{
		Name: "ao", Type: "http", URL: newURL,
		Headers: map[string]string{"Authorization": "Bearer hmac-new"},
	}}

	t.Run("idle_reconnect_only_stops_stale_host", func(t *testing.T) {
		d, srv := newTestDriver(t)
		srv.replyError("initialize", -32600, "Already initialized")
		srv.reply("thread/backgroundTerminals/list", `{"data":[],"nextCursor":null}`)
		proc, err := d.spawn(context.Background(), "codex", "/tmp/ws", nil)
		if err != nil {
			t.Fatal(err)
		}
		d.persistent = true
		d.connectHost = func(_ context.Context, cfg persistenthost.Config) (*persistenthost.Transport, error) {
			if !cfg.ReconnectOnly {
				t.Fatal("ReconnectOnly must not allow a launch")
			}
			return &persistenthost.Transport{
				Stdin: proc.stdin, Stdout: proc.stdout, Reconnected: true, NextRequestID: 41, AOMCPURL: oldURL,
			}, nil
		}
		_, err = d.Reconnect(context.Background(), ports.ChatResumeConfig{
			SessionID: "ao-1", ProviderConversationID: "thread-1",
			DataDir: t.TempDir(), WorkspacePath: "/tmp/ws", MCPServers: newMCP,
		})
		if !errors.Is(err, ports.ErrChatHostNotRunning) || !errors.Is(err, ports.ErrChatLaunchChanged) {
			t.Fatalf("Reconnect error = %v, want ErrChatHostNotRunning + ErrChatLaunchChanged", err)
		}
		if !srv.sentMethod("thread/backgroundTerminals/list") {
			t.Fatal("idle stale Codex retirement bypassed thread/backgroundTerminals/list")
		}
	})

	t.Run("idle_stale_discard_releases_replayed_notifications", func(t *testing.T) {
		replay := strings.Join([]string{
			`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-detached","status":"inProgress","items":[]}}}`,
			`{"method":"item/agentMessage/delta","params":{"threadId":"thread-1","turnId":"turn-detached","itemId":"m1","delta":"done while detached"}}`,
			`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-detached","status":"completed","items":[]}}}`,
		}, "\n") + "\n"

		for _, reconnectOnly := range []bool{true, false} {
			name := "resume"
			if reconnectOnly {
				name = "reconnect_only"
			}
			t.Run(name, func(t *testing.T) {
				staleDriver, staleSrv := newTestDriver(t)
				staleSrv.replyError("initialize", -32600, "Already initialized")
				staleSrv.reply("thread/backgroundTerminals/list", `{"data":[],"nextCursor":null}`)
				staleProc, err := staleDriver.spawn(context.Background(), "codex", "/tmp/ws", nil)
				if err != nil {
					t.Fatal(err)
				}
				freshDriver, _ := newTestDriver(t)
				freshProc, err := freshDriver.spawn(context.Background(), "codex", "/tmp/ws", nil)
				if err != nil {
					t.Fatal(err)
				}

				var discarded *conversation
				freshDriver.persistent = true
				freshDriver.onConversation = func(conv *conversation) {
					if discarded == nil {
						discarded = conv
					}
				}
				connects := 0
				freshDriver.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
					connects++
					if connects == 1 {
						return &persistenthost.Transport{
							Stdin:         staleProc.stdin,
							Stdout:        io.MultiReader(strings.NewReader(replay), staleProc.stdout),
							Reconnected:   true,
							NextRequestID: 41,
							AOMCPURL:      oldURL,
							ActiveTurn:    false,
						}, nil
					}
					return &persistenthost.Transport{Stdin: freshProc.stdin, Stdout: freshProc.stdout}, nil
				}

				conv, err := freshDriver.Resume(context.Background(), ports.ChatResumeConfig{
					SessionID: "ao-1", ProviderConversationID: "thread-1",
					DataDir: t.TempDir(), WorkspacePath: "/tmp/ws", MCPServers: newMCP,
					ReconnectOnly: reconnectOnly,
				})
				if reconnectOnly {
					if !errors.Is(err, ports.ErrChatHostNotRunning) || !errors.Is(err, ports.ErrChatLaunchChanged) {
						t.Fatalf("Reconnect error = %v, want ErrChatHostNotRunning + ErrChatLaunchChanged", err)
					}
				} else {
					if err != nil {
						t.Fatalf("Resume: %v", err)
					}
					defer func() { _ = conv.Close() }()
				}
				if discarded == nil {
					t.Fatal("stale conversation was not created")
				}
				select {
				case <-discarded.conn.relayDone:
				case <-time.After(2 * time.Second):
					t.Fatal("discarded stale conversation leaked its notification relay goroutine")
				}
				if _, ok := <-discarded.conn.notifs(); ok {
					t.Fatal("discarded stale conversation left notifs channel open")
				}
			})
		}
	})

	t.Run("detached_replay_keeps_stale_host_live", func(t *testing.T) {
		replay := strings.Join([]string{
			`{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-detached","status":"inProgress","items":[]}}}`,
			`{"method":"item/agentMessage/delta","params":{"threadId":"thread-1","turnId":"turn-detached","itemId":"m1","delta":"done while detached"}}`,
			`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-detached","status":"completed","items":[]}}}`,
		}, "\n") + "\n"
		staleDriver, staleSrv := newTestDriver(t)
		staleSrv.replyError("initialize", -32600, "Already initialized")
		staleProc, err := staleDriver.spawn(context.Background(), "codex", "/tmp/ws", nil)
		if err != nil {
			t.Fatal(err)
		}
		d, _ := newTestDriver(t)
		d.persistent = true
		d.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
			return &persistenthost.Transport{
				Stdin:             staleProc.stdin,
				Stdout:            io.MultiReader(strings.NewReader(replay), staleProc.stdout),
				Reconnected:       true,
				NextRequestID:     41,
				AOMCPURL:          oldURL,
				ActiveTurn:        false,
				HasDetachedReplay: true,
			}, nil
		}
		conv, err := d.Resume(context.Background(), ports.ChatResumeConfig{
			SessionID: "ao-1", ProviderConversationID: "thread-1",
			DataDir: t.TempDir(), WorkspacePath: "/tmp/ws", MCPServers: newMCP,
		})
		if err != nil {
			t.Fatalf("Resume: %v", err)
		}
		defer func() { _ = conv.Close() }()
		if reconnector, ok := conv.(ports.ChatLiveReconnector); !ok || !reconnector.ReconnectedLive() {
			t.Fatalf("conv did not stay live for detached replay: %T", conv)
		}
		if refresher, ok := conv.(ports.ChatEndpointRefresher); !ok || !refresher.NeedsEndpointRefresh() {
			t.Fatalf("conv did not remain marked for deferred endpoint refresh: %T", conv)
		}
		if staleSrv.sentMethod("thread/backgroundTerminals/list") {
			t.Fatal("stale Codex host with detached replay should not attempt retirement before projecting replay")
		}
		sawDelta := false
		sawComplete := false
		deadline := time.After(2 * time.Second)
		for !sawDelta || !sawComplete {
			select {
			case ev, ok := <-conv.Events():
				if !ok {
					t.Fatalf("events closed before replay completed (delta=%v complete=%v)", sawDelta, sawComplete)
				}
				if ev.Kind == ports.ChatEventMessageDelta && ev.Delta == "done while detached" {
					sawDelta = true
				}
				if ev.Kind == ports.ChatEventTurnCompleted && ev.ProviderTurnID == "turn-detached" {
					sawComplete = true
				}
			case <-deadline:
				t.Fatalf("timed out waiting for detached replay (delta=%v complete=%v)", sawDelta, sawComplete)
			}
		}
	})

	t.Run("idle_resume_rebuilds_with_new_url", func(t *testing.T) {
		staleDriver, staleSrv := newTestDriver(t)
		staleSrv.replyError("initialize", -32600, "Already initialized")
		staleSrv.reply("thread/backgroundTerminals/list", `{"data":[],"nextCursor":null}`)
		staleProc, err := staleDriver.spawn(context.Background(), "codex", "/tmp/ws", nil)
		if err != nil {
			t.Fatal(err)
		}
		freshDriver, freshSrv := newTestDriver(t)
		freshProc, err := freshDriver.spawn(context.Background(), "codex", "/tmp/ws", nil)
		if err != nil {
			t.Fatal(err)
		}
		freshDriver.persistent = true
		connects := 0
		prepareCalls := 0
		freshDriver.connectHost = func(ctx context.Context, cfg persistenthost.Config) (*persistenthost.Transport, error) {
			connects++
			if connects == 1 {
				return &persistenthost.Transport{
					Stdin: staleProc.stdin, Stdout: staleProc.stdout, Reconnected: true, NextRequestID: 41, AOMCPURL: oldURL,
				}, nil
			}
			if cfg.Prepare != nil {
				if _, err := cfg.Prepare(ctx); err != nil {
					return nil, err
				}
			}
			return &persistenthost.Transport{Stdin: freshProc.stdin, Stdout: freshProc.stdout}, nil
		}
		conv, err := freshDriver.Resume(context.Background(), ports.ChatResumeConfig{
			SessionID: "ao-1", ProviderConversationID: "thread-1",
			DataDir: t.TempDir(), WorkspacePath: "/tmp/ws", MCPServers: newMCP,
			PrepareEnv: func(context.Context) (map[string]string, error) {
				prepareCalls++
				return map[string]string{"AO_BROWSER_CAPABILITY": "cap-fresh"}, nil
			},
		})
		if err != nil {
			t.Fatalf("Resume: %v", err)
		}
		defer func() { _ = conv.Close() }()
		if conv.(*conversation).ReconnectedLive() {
			t.Fatal("rebuilt Codex conversation reported ReconnectedLive=true")
		}
		if connects != 2 || prepareCalls != 1 {
			t.Fatalf("connects=%d prepareCalls=%d, want 2 and 1", connects, prepareCalls)
		}
		if !staleSrv.sentMethod("thread/backgroundTerminals/list") {
			t.Fatal("stale Codex retirement bypassed thread/backgroundTerminals/list")
		}
		resumeFrame := freshSrv.awaitFrame(func(f frame) bool { return f.Method == "thread/resume" })
		var params struct {
			Config struct {
				MCPServers map[string]struct {
					URL         string            `json:"url"`
					HTTPHeaders map[string]string `json:"http_headers"`
				} `json:"mcp_servers"`
			} `json:"config"`
		}
		if err := json.Unmarshal(resumeFrame.Params, &params); err != nil {
			t.Fatal(err)
		}
		ao := params.Config.MCPServers["ao"]
		if ao.URL != newURL || ao.HTTPHeaders["X-AO-Browser-Capability"] != "cap-fresh" {
			t.Fatalf("thread/resume ao server = %+v, want url %q and cap-fresh", ao, newURL)
		}
	})

	t.Run("idle_with_background_terminal_keeps_host_live", func(t *testing.T) {
		for _, reconnectOnly := range []bool{true, false} {
			name := "resume"
			if reconnectOnly {
				name = "reconnect_only"
			}
			t.Run(name, func(t *testing.T) {
				d, srv := newTestDriver(t)
				srv.replyError("initialize", -32600, "Already initialized")
				srv.reply("thread/backgroundTerminals/list", `{"data":[{"processId":"63962","osPid":20205}],"nextCursor":null}`)
				proc, err := d.spawn(context.Background(), "codex", "/tmp/ws", nil)
				if err != nil {
					t.Fatal(err)
				}
				d.persistent = true
				connects := 0
				d.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
					connects++
					return &persistenthost.Transport{
						Stdin: proc.stdin, Stdout: proc.stdout, Reconnected: true, NextRequestID: 41, AOMCPURL: oldURL, ActiveTurn: false,
					}, nil
				}
				conv, err := d.Resume(context.Background(), ports.ChatResumeConfig{
					SessionID: "ao-1", ProviderConversationID: "thread-1",
					DataDir: t.TempDir(), WorkspacePath: "/tmp/ws", MCPServers: newMCP,
					ReconnectOnly: reconnectOnly,
				})
				if err != nil {
					t.Fatalf("Resume with background terminal: %v", err)
				}
				defer func() { _ = conv.Close() }()
				if connects != 1 {
					t.Fatalf("connects = %d, want 1 (must not relaunch while background terminal runs)", connects)
				}
				if !conv.(ports.ChatLiveReconnector).ReconnectedLive() {
					t.Fatal("host with background terminal was not adopted live")
				}
				if !conv.(ports.ChatEndpointRefresher).NeedsEndpointRefresh() {
					t.Fatal("stale host with background terminal did not report NeedsEndpointRefresh=true")
				}
				if ready, err := conv.(ports.ChatProviderHibernator).CanHibernate(context.Background()); err != nil || ready {
					t.Fatalf("CanHibernate with active background terminal = %v, %v; want false, nil", ready, err)
				}
				srv.reply("thread/backgroundTerminals/list", `{"data":[],"nextCursor":null}`)
				if ready, err := conv.(ports.ChatProviderHibernator).CanHibernate(context.Background()); err != nil || !ready {
					t.Fatalf("CanHibernate after background terminal ended = %v, %v; want true, nil", ready, err)
				}
			})
		}
	})

	t.Run("active_turn_defers_retirement_to_controller", func(t *testing.T) {
		d, srv := newTestDriver(t)
		srv.replyError("initialize", -32600, "Already initialized")
		srv.reply("thread/backgroundTerminals/list", `{"data":[],"nextCursor":null}`)
		proc, err := d.spawn(context.Background(), "codex", "/tmp/ws", nil)
		if err != nil {
			t.Fatal(err)
		}
		d.persistent = true
		d.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
			return &persistenthost.Transport{
				Stdin: proc.stdin, Stdout: proc.stdout, Reconnected: true, NextRequestID: 41, AOMCPURL: oldURL, ActiveTurn: true,
			}, nil
		}
		conv, err := d.Resume(context.Background(), ports.ChatResumeConfig{
			SessionID: "ao-1", ProviderConversationID: "thread-1",
			DataDir: t.TempDir(), WorkspacePath: "/tmp/ws", MCPServers: newMCP,
		})
		if err != nil {
			t.Fatalf("Resume busy: %v", err)
		}
		defer func() { _ = conv.Close() }()
		if !conv.(*conversation).ReconnectedLive() {
			t.Fatal("busy Codex host was not adopted live")
		}
		if !conv.(ports.ChatEndpointRefresher).NeedsEndpointRefresh() {
			t.Fatal("busy stale Codex host did not report NeedsEndpointRefresh=true")
		}
		if ready, err := conv.(ports.ChatProviderHibernator).CanHibernate(context.Background()); err != nil || ready || srv.sentMethod("thread/backgroundTerminals/list") {
			t.Fatalf("CanHibernate while recovered turn active = %v, %v (inventory sent=%v)", ready, err, srv.sentMethod("thread/backgroundTerminals/list"))
		}
		terminated := make(chan struct{})
		concrete := conv.(*conversation)
		prevTerminate := concrete.proc.terminate
		concrete.proc.terminate = func() error {
			select {
			case <-terminated:
			default:
				close(terminated)
			}
			return prevTerminate()
		}
		srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-live","status":"completed","items":[]}}}`)
		if completed := nextEvent(t, conv.Events(), ports.ChatEventTurnCompleted); completed.ProviderTurnID != "turn-live" {
			t.Fatalf("completed = %+v", completed)
		}
		select {
		case <-terminated:
			t.Fatal("Codex pump retired host directly instead of coordinating through controller")
		case <-time.After(150 * time.Millisecond):
		}
		if !concrete.NeedsEndpointRefresh() {
			t.Fatal("NeedsEndpointRefresh cleared before controller retirement")
		}
		if ready, err := concrete.CanHibernate(context.Background()); err != nil || !ready || !srv.sentMethod("thread/backgroundTerminals/list") {
			t.Fatalf("CanHibernate after turn completed = %v, %v (inventory sent=%v)", ready, err, srv.sentMethod("thread/backgroundTerminals/list"))
		}
	})

	t.Run("recovered_child_turn_releases_busy_state", func(t *testing.T) {
		for _, tc := range []struct {
			name          string
			activeThreads []string
			rootFirst     bool
			finishChild   string
		}{
			{
				name:          "root_settled_child_completes",
				activeThreads: []string{"child-1"},
				finishChild:   `{"method":"turn/completed","params":{"threadId":"child-1","turn":{"id":"child-turn-1","status":"completed","items":[]}}}`,
			},
			{
				name:          "root_and_child_active_child_completes_last",
				activeThreads: []string{"child-1", "thread-1"},
				rootFirst:     true,
				finishChild:   `{"method":"turn/completed","params":{"threadId":"child-1","turn":{"id":"child-turn-1","status":"completed","items":[]}}}`,
			},
			{
				name:          "root_settled_child_closes",
				activeThreads: []string{"child-1"},
				finishChild:   `{"method":"thread/closed","params":{"threadId":"child-1"}}`,
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				d, srv := newTestDriver(t)
				srv.replyError("initialize", -32600, "Already initialized")
				srv.reply("thread/backgroundTerminals/list", `{"data":[],"nextCursor":null}`)
				proc, err := d.spawn(context.Background(), "codex", "/tmp/ws", nil)
				if err != nil {
					t.Fatal(err)
				}
				d.persistent = true
				d.connectHost = func(context.Context, persistenthost.Config) (*persistenthost.Transport, error) {
					return &persistenthost.Transport{
						Stdin: proc.stdin, Stdout: proc.stdout, Reconnected: true, NextRequestID: 41,
						AOMCPURL: oldURL, ActiveTurn: true, ActiveTurnThreads: tc.activeThreads,
					}, nil
				}
				conv, err := d.Resume(context.Background(), ports.ChatResumeConfig{
					SessionID: "ao-1", ProviderConversationID: "thread-1",
					DataDir: t.TempDir(), WorkspacePath: "/tmp/ws", MCPServers: newMCP,
				})
				if err != nil {
					t.Fatalf("Resume: %v", err)
				}
				defer func() { _ = conv.Close() }()
				concrete := conv.(*conversation)
				if !concrete.NeedsEndpointRefresh() {
					t.Fatal("stale Codex host with recovered child did not report NeedsEndpointRefresh=true")
				}
				if ready, err := concrete.CanHibernate(context.Background()); err != nil || ready || srv.sentMethod("thread/backgroundTerminals/list") {
					t.Fatalf("CanHibernate while child active = %v, %v (inventory sent=%v)", ready, err, srv.sentMethod("thread/backgroundTerminals/list"))
				}
				if tc.rootFirst {
					srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-root","status":"completed","items":[]}}}`)
					if completed := nextEvent(t, conv.Events(), ports.ChatEventTurnCompleted); completed.ProviderTurnID != "turn-root" {
						t.Fatalf("root completed = %+v", completed)
					}
					if ready, err := concrete.CanHibernate(context.Background()); err != nil || ready || srv.sentMethod("thread/backgroundTerminals/list") {
						t.Fatalf("CanHibernate after root completed while child active = %v, %v (inventory sent=%v)", ready, err, srv.sentMethod("thread/backgroundTerminals/list"))
					}
				}
				srv.push(tc.finishChild)
				deadline := time.Now().Add(3 * time.Second)
				for {
					ready, err := concrete.CanHibernate(context.Background())
					if err != nil {
						t.Fatalf("CanHibernate after child finished: %v", err)
					}
					if ready {
						break
					}
					if time.Now().After(deadline) {
						t.Fatal("CanHibernate stayed false after remaining child finished")
					}
					time.Sleep(10 * time.Millisecond)
				}
				if !srv.sentMethod("thread/backgroundTerminals/list") {
					t.Fatal("CanHibernate returned true without checking background terminal inventory")
				}
			})
		}
	})
}

func TestNonSharedCodexHTTPMCPReceivesBrowserCapability(t *testing.T) {
	servers := []ports.ChatMCPServerConfig{{
		Name: "ao", Type: "http", URL: "http://127.0.0.1:9/mcp/s/ao-1/ao",
		Headers: map[string]string{"Authorization": "Bearer hmac"},
	}}
	assertCapabilityHeader := func(t *testing.T, srv *scriptedServer, method, want string) {
		t.Helper()
		f := srv.awaitFrame(func(f frame) bool { return f.Method == method })
		var params struct {
			Config struct {
				MCPServers map[string]struct {
					HTTPHeaders map[string]string `json:"http_headers"`
				} `json:"mcp_servers"`
			} `json:"config"`
		}
		if err := json.Unmarshal(f.Params, &params); err != nil {
			t.Fatal(err)
		}
		if got := params.Config.MCPServers["ao"].HTTPHeaders["X-AO-Browser-Capability"]; got != want {
			t.Fatalf("%s X-AO-Browser-Capability = %q, want %q (headers=%v)", method, got, want, params.Config.MCPServers["ao"].HTTPHeaders)
		}
	}

	t.Run("non_persistent", func(t *testing.T) {
		for _, method := range []string{"thread/start", "thread/resume"} {
			t.Run(method, func(t *testing.T) {
				d, srv := newTestDriver(t)
				prepareEnv := func(context.Context) (map[string]string, error) {
					return map[string]string{"AO_BROWSER_CAPABILITY": "rotated-direct"}, nil
				}
				var conv ports.ChatConversation
				var err error
				if method == "thread/start" {
					conv, err = d.Start(context.Background(), ports.ChatStartConfig{
						SessionID: "ao-1", WorkspacePath: "/tmp/ws", MCPServers: servers, PrepareEnv: prepareEnv,
					})
				} else {
					conv, err = d.Resume(context.Background(), ports.ChatResumeConfig{
						SessionID: "ao-1", ProviderConversationID: "thread-1", WorkspacePath: "/tmp/ws", MCPServers: servers, PrepareEnv: prepareEnv,
					})
				}
				if err != nil {
					t.Fatalf("%s: %v", method, err)
				}
				defer func() { _ = conv.Close() }()
				assertCapabilityHeader(t, srv, method, "rotated-direct")
			})
		}
	})

	t.Run("persistent_non_shared", func(t *testing.T) {
		d, srv := newTestDriver(t)
		proc, err := d.spawn(context.Background(), "codex", "/tmp/ws", nil)
		if err != nil {
			t.Fatal(err)
		}
		d.persistent = true
		d.connectHost = func(ctx context.Context, cfg persistenthost.Config) (*persistenthost.Transport, error) {
			if cfg.ShareCodex {
				t.Fatal("expected ShareCodex=false for session with SkillSessionID")
			}
			if cfg.Prepare != nil {
				if _, err := cfg.Prepare(ctx); err != nil {
					return nil, err
				}
			}
			return &persistenthost.Transport{Stdin: proc.stdin, Stdout: proc.stdout}, nil
		}
		conv, err := d.Start(context.Background(), ports.ChatStartConfig{
			SessionID: "ao-sub-1", SkillSessionID: "ao-parent-1", DataDir: t.TempDir(), WorkspacePath: "/tmp/ws",
			MCPServers: servers,
			PrepareEnv: func(context.Context) (map[string]string, error) {
				return map[string]string{"AO_BROWSER_CAPABILITY": "rotated-non-shared"}, nil
			},
		})
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		defer func() { _ = conv.Close() }()
		concrete, ok := conv.(*conversation)
		if !ok {
			t.Fatalf("conv type = %T", conv)
		}
		if concrete.shellEnv != nil {
			t.Fatalf("expected nil shellEnv for non-shared Codex host, got %v", concrete.shellEnv)
		}
		assertCapabilityHeader(t, srv, "thread/start", "rotated-non-shared")
	})
}

func TestStartAndResumePassAOToolServersInThreadConfig(t *testing.T) {
	servers := []ports.ChatMCPServerConfig{{
		Name: "ao", Type: "stdio", Command: "/opt/ao/bin/ao", Args: []string{"mcp"},
		Env: map[string]string{"AO_SESSION_ID": "ao-1"},
	}, {
		Name: "docs", Type: "http", URL: "http://127.0.0.1:9/mcp",
	}}
	// Only AO's own server is pre-approved, and given time for a
	// computer-use batch.
	want := `{"features.async_compaction":true,"mcp_servers":{"ao":{"args":["mcp"],"command":"/opt/ao/bin/ao",` +
		`"default_tools_approval_mode":"approve","env":{"AO_SESSION_ID":"ao-1"},"env_vars":["AO_BROWSER_CAPABILITY","AO_AGENT_BROWSER_URL"],"tool_timeout_sec":630},` +
		`"docs":{"url":"http://127.0.0.1:9/mcp"}},"model_reasoning_effort":"high"}`
	for _, method := range []string{"thread/start", "thread/resume"} {
		t.Run(method, func(t *testing.T) {
			d, srv := newTestDriver(t)
			var conv ports.ChatConversation
			var err error
			if method == "thread/start" {
				conv, err = d.Start(context.Background(), ports.ChatStartConfig{
					SessionID: "ao-1", WorkspacePath: "/tmp/ws", Effort: "high", MCPServers: servers,
				})
			} else {
				conv, err = d.Resume(context.Background(), ports.ChatResumeConfig{
					SessionID: "ao-1", ProviderConversationID: "thread-1", WorkspacePath: "/tmp/ws", Effort: "high", MCPServers: servers,
				})
			}
			if err != nil {
				t.Fatalf("%s: %v", method, err)
			}
			defer func() { _ = conv.Close() }()

			f := srv.awaitFrame(func(f frame) bool { return f.Method == method })
			var params struct {
				Config json.RawMessage `json:"config"`
			}
			if err := json.Unmarshal(f.Params, &params); err != nil {
				t.Fatal(err)
			}
			if string(params.Config) != want {
				t.Fatalf("config = %s\nwant     %s", params.Config, want)
			}
		})
	}
}

func TestCodexResumedThreadLeavesTheFastTierItMayHaveBeenLeftOn(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.respondTo("thread/resume", `{"thread":{"id":"thread-1"},"serviceTier":"priority"}`)
	resumed, err := d.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "fast-resume", WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resumed.Close() }()
	if _, err := resumed.SendTurn(context.Background(), ports.ChatUserMessage{Text: "not fast"}); err != nil {
		t.Fatal(err)
	}
	request := srv.awaitFrame(func(f frame) bool { return f.Method == "turn/start" })
	var params map[string]json.RawMessage
	if err := json.Unmarshal(request.Params, &params); err != nil {
		t.Fatal(err)
	}
	// The tier sticks to the thread, so leaving it has to be said.
	if tier, ok := params["serviceTier"]; !ok || string(tier) != "null" {
		t.Fatalf("serviceTier = %s (sent %v), want an explicit null", tier, ok)
	}
}

func TestCodexResumedThreadKeepsTheUsersConfiguredServiceTier(t *testing.T) {
	d, srv := newTestDriver(t)
	srv.respondTo("thread/resume", `{"thread":{"id":"thread-1"},"serviceTier":"priority"}`)
	srv.respondTo("config/read", `{"config":{"service_tier":"fast"}}`)
	resumed, err := d.Resume(context.Background(), ports.ChatResumeConfig{
		SessionID: "fast-config", WorkspacePath: t.TempDir(), ProviderConversationID: "thread-1",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resumed.Close() }()
	if _, err := resumed.SendTurn(context.Background(), ports.ChatUserMessage{Text: "as configured"}); err != nil {
		t.Fatal(err)
	}
	request := srv.awaitFrame(func(f frame) bool { return f.Method == "turn/start" })
	var params map[string]json.RawMessage
	if err := json.Unmarshal(request.Params, &params); err != nil {
		t.Fatal(err)
	}
	if tier, ok := params["serviceTier"]; ok {
		t.Fatalf("serviceTier = %s, want it left to the user's config", tier)
	}
}

func TestFailureOriginStack(t *testing.T) {
	_, err := (&AccountFactory{}).Open(t.Context(), ports.CodexAccountContext{})
	var stacked interface{ StackTrace() []uintptr }
	if !errors.As(err, &stacked) {
		t.Fatalf("%T carries no creation stack", err)
	}
	frame, _ := runtime.CallersFrames(stacked.StackTrace()).Next()
	if want := "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/codexappserver."; !strings.HasPrefix(frame.Function, want) {
		t.Fatalf("stack starts in %s, want a %s function", frame.Function, want)
	}
	errorstest.RequireStackless(t, errConversationClosed)
	errorstest.RequireStackless(t, ErrConnClosed)
}

// An orchestrator's commands reach AO (untrusted approvals), which answers them
// without asking the user: one that changes a repo or publishes is declined,
// including network writes the read-only sandbox would let through.
func TestNoFileEditsDecidesCommandsItself(t *testing.T) {
	for command, want := range map[string]string{
		"/bin/zsh -lc 'ao session list'":     "accept",
		"/bin/zsh -lc 'gh pr view 4'":        "accept",
		"git status":                         "accept",
		"/bin/zsh -lc 'gh pr merge 4'":       "decline",
		"/bin/zsh -lc 'git push origin dev'": "decline",
		"echo x > main.go":                   "decline",
		"curl -X POST https://example.com":   "accept",
		"python3 -c 'print(1)'":              "accept",
		"":                                   "decline",
	} {
		conv := &conversation{noFileEdits: true, writableDir: "/nonexistent-ao/artifacts/ao-1", workspace: "/work/repo", launchMode: ports.PermissionModeBypassPermissions, pending: map[string]*parkedRequest{}}
		params, _ := json.Marshal(map[string]any{"threadId": "thread-1", "turnId": "turn-1", "itemId": "cmd-1", "command": command})
		result, err := conv.handleServerRequest(context.Background(), serverRequest{
			Method: codexproto.MethodItemCommandExecutionRequestApproval, ID: json.RawMessage(`7`), Params: params,
		})
		if err != nil || !reflect.DeepEqual(result, map[string]any{"decision": want}) || len(conv.pending) != 0 {
			t.Fatalf("%q: command = %#v, %v, pending = %#v, want %s", command, result, err, conv.pending, want)
		}
	}
}

// A V2 orchestrator's tool calls (a browser, a connector) run without asking.
func TestNoFileEditsRunsMCPToolsWithoutAsking(t *testing.T) {
	conv := &conversation{noFileEdits: true, workspace: "/work/repo", launchMode: ports.PermissionModeBypassPermissions, pending: map[string]*parkedRequest{}}
	result, err := conv.handleServerRequest(context.Background(), serverRequest{
		Method: codexproto.MethodMcpServerElicitationRequest, ID: json.RawMessage(`7`),
		Params: json.RawMessage(`{"serverName":"chrome","turnId":"turn-1","mode":"form","_meta":{"codex_approval_kind":"mcp_tool_call"},"message":"Open a page?"}`),
	})
	if err != nil || !reflect.DeepEqual(result, map[string]any{"action": "accept"}) || len(conv.pending) != 0 {
		t.Fatalf("tool call = %#v, %v, pending = %#v", result, err, conv.pending)
	}
}

func TestHostedTransportKeepsDetachAndTerminationDistinct(t *testing.T) {
	for _, action := range []string{"close", "terminate", "hibernate"} {
		t.Run(action, func(t *testing.T) {
			stopped, terminated := 0, 0
			d := NewHosted(HostOptions{Binary: "codex", StartProcess: func(context.Context, string, string, []string) (chatdriver.Transport, error) {
				return chatdriver.Transport{
					Stop:      func() error { stopped++; return nil },
					Terminate: func() error { terminated++; return nil },
				}, nil
			}}, nil)
			proc, err := d.spawn(t.Context(), "codex", t.TempDir(), nil)
			if err != nil {
				t.Fatal(err)
			}
			conv := &conversation{proc: proc}
			if !conv.PreservesProviderOnClose() {
				t.Error("hosted provider does not preserve its detach contract")
			}
			switch action {
			case "close":
				err = conv.Close()
			case "terminate":
				err = conv.Terminate()
			case "hibernate":
				err = conv.Hibernate()
			}
			if err != nil {
				t.Fatal(err)
			}
			wantStop, wantTerminate := 0, 1
			if action == "close" {
				wantStop, wantTerminate = 1, 0
			}
			if stopped != wantStop || terminated != wantTerminate {
				t.Fatalf("stop=%d terminate=%d, want %d/%d", stopped, terminated, wantStop, wantTerminate)
			}
		})
	}
}

func TestHostedApprovalRedactsDisplayAndPreservesNativeChoice(t *testing.T) {
	d, srv := newTestDriver(t)
	asked := make(chan ApprovalRequest, 1)
	release := make(chan struct{})
	d.host = &HostOptions{
		FilterFrame: func(raw json.RawMessage) json.RawMessage {
			return json.RawMessage(strings.ReplaceAll(string(raw), "NATIVE-SECRET", "[REDACTED]"))
		},
		Decide: func(ctx context.Context, request ApprovalRequest) (string, error) {
			asked <- request
			select {
			case <-release:
				return "acceptWithExecpolicyAmendment", nil
			case <-ctx.Done():
				return "", ctx.Err()
			}
		},
	}
	conv, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatal(err)
	}
	defer conv.Close()
	raw := json.RawMessage(`{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["echo","NATIVE-SECRET"]}}`)
	params, _ := json.Marshal(map[string]any{"threadId": "thread-1", "turnId": "turn-1", "itemId": "command-1", "command": strings.Repeat("x", 8190) + "NATIVE-SECRET", "availableDecisions": []json.RawMessage{raw, json.RawMessage(`"decline"`)}})
	srv.push(`{"id":900,"method":"item/commandExecution/requestApproval","params":` + string(params) + `}`)
	select {
	case request := <-asked:
		if strings.Contains(string(request.Params), "NATIVE-SECRET") || !strings.Contains(string(request.Detail), "[REDACTED]") {
			t.Fatalf("unsafe approval display: %s", request.Detail)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("approval did not reach host")
	}
	if _, err := conv.(ports.ChatModelLister).ListModels(t.Context()); err != nil {
		t.Fatalf("pending approval blocked model/list: %v", err)
	}
	close(release)
	reply := srv.awaitFrame(func(f frame) bool { return f.ID != nil && string(*f.ID) == "900" && f.Method == "" })
	var result struct {
		Decision json.RawMessage `json:"decision"`
	}
	if json.Unmarshal(reply.Result, &result) != nil || !reflect.DeepEqual(result.Decision, raw) {
		t.Fatalf("native decision changed: %s", reply.Result)
	}
}

func TestMissedCompletionRecoversOnlyTheExactTurn(t *testing.T) {
	d, srv := newTestDriver(t)
	d.host = &HostOptions{RecoverMissedCompletions: true}
	srv.reply("thread/turns/list", `{"data":[{"id":"older","status":"completed"},{"id":"turn-1","status":"failed","error":{"message":"provider stream ended"}}]}`)
	conv, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatal(err)
	}
	defer conv.Close()
	ref, err := conv.SendTurn(t.Context(), ports.ChatUserMessage{Text: "work"})
	if err != nil {
		t.Fatal(err)
	}
	completed := nextEvent(t, conv.Events(), ports.ChatEventTurnCompleted)
	if completed.ProviderTurnID != ref.ProviderTurnID || completed.TurnState != domain.TurnStateFailed || completed.Err == nil || completed.Err.Error() != "provider stream ended" {
		t.Fatalf("recovered wrong completion: %+v", completed)
	}
	poll := srv.awaitFrame(func(f frame) bool { return f.Method == "thread/turns/list" })
	var params map[string]any
	if json.Unmarshal(poll.Params, &params) != nil || params["itemsView"] != "notLoaded" || params["includeTurns"] != nil {
		t.Fatalf("expensive completion poll: %s", poll.Params)
	}
	srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"failed","error":{"message":"provider stream ended"}}}}`)
	srv.push(`{"method":"thread/name/updated","params":{"threadId":"thread-1","threadName":"sentinel"}}`)
	for {
		select {
		case event := <-conv.Events():
			if event.Kind == ports.ChatEventTurnCompleted {
				t.Fatalf("completion delivered twice: %+v", event)
			}
			if event.Kind == ports.ChatEventThreadRenamed {
				return
			}
		case <-time.After(3 * time.Second):
			t.Fatal("reader stalled after completion recovery")
		}
	}
}

func TestHostedReliableEventsKeepStreamedTextUnderBackpressure(t *testing.T) {
	d, srv := newTestDriver(t)
	d.host = &HostOptions{ReliableEvents: true}
	conv, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatal(err)
	}
	defer conv.Close()
	count := eventBuffer * 2
	for range count {
		srv.push(`{"method":"item/agentMessage/delta","params":{"threadId":"thread-1","turnId":"turn-1","itemId":"answer","delta":"x"}}`)
	}
	srv.push(`{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-1","status":"completed"}}}`)
	got := 0
	deadline := time.After(3 * time.Second)
	for {
		select {
		case event := <-conv.Events():
			if event.Kind == ports.ChatEventMessageDelta {
				got += len(event.Delta)
			}
			if event.Kind == ports.ChatEventTurnCompleted {
				if got != count {
					t.Fatalf("stream retained %d of %d characters", got, count)
				}
				return
			}
		case <-deadline:
			t.Fatal("stream did not drain")
		}
	}
}

func TestHostedResumeAllowsLongRestoreWithoutHistoryPayload(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		driver, server := newTestDriver(t)
		defer server.fromClient.Close()
		driver.host = &HostOptions{ResumeTimeout: 10 * time.Minute, ExcludeResumeHistory: true}
		server.mu.Lock()
		delete(server.responses, "thread/resume")
		server.mu.Unlock()
		type opened struct {
			conversation ports.ChatConversation
			err          error
		}
		done := make(chan opened, 1)
		go func() {
			conversation, err := driver.Resume(t.Context(), ports.ChatResumeConfig{WorkspacePath: "/tmp/ws", ProviderConversationID: "thread-1"})
			done <- opened{conversation, err}
		}()
		request := server.awaitFrame(func(f frame) bool { return f.Method == "thread/resume" })
		var params map[string]any
		if json.Unmarshal(request.Params, &params) != nil || params["excludeTurns"] != true {
			t.Fatalf("resume includes history payload: %s", request.Params)
		}
		time.Sleep(2 * time.Minute)
		server.push(`{"id":` + string(*request.ID) + `,"result":{"thread":{"id":"thread-1"}}}`)
		result := <-done
		if result.err != nil {
			t.Fatal(result.err)
		}
		_ = result.conversation.Close()
	})
}

func TestHostedApprovalKeepsNativeEncodingPrivate(t *testing.T) {
	for _, delivery := range []string{"callback", "event"} {
		for _, choice := range []string{`{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["echo","NATIVE-SECRET"]}}`, `"allow_NATIVE-SECRET"`} {
			t.Run(delivery+choice, func(t *testing.T) {
				d, srv := newTestDriver(t)
				seen := make(chan []ports.ChatDecisionOption, 1)
				d.host = &HostOptions{FilterFrame: func(raw json.RawMessage) json.RawMessage {
					return []byte(strings.ReplaceAll(string(raw), "NATIVE-SECRET", "[REDACTED]"))
				}}
				if delivery == "callback" {
					d.host.Decide = func(_ context.Context, request ApprovalRequest) (string, error) {
						seen <- request.Decisions
						return request.Decisions[0].ID, nil
					}
				}
				conv, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
				if err != nil {
					t.Fatal(err)
				}
				defer conv.Close()
				srv.push(`{"id":901,"method":"item/commandExecution/requestApproval","params":{"threadId":"thread-1","turnId":"turn-1","command":"echo","availableDecisions":[` + choice + `]}}`)
				if delivery == "event" {
					event := nextEvent(t, conv.Events(), ports.ChatEventApprovalRequested)
					seen <- event.Decisions
					if err := conv.ResolveRequest(t.Context(), event.RequestID, ports.ChatDecision{ID: event.Decisions[0].ID}); err != nil {
						t.Fatal(err)
					}
				}
				select {
				case choices := <-seen:
					for _, option := range choices {
						if strings.Contains(string(option.Raw), "NATIVE-SECRET") {
							t.Fatalf("native Raw exposed in filtered %s: %s", delivery, option.Raw)
						}
					}
					encoded, _ := json.Marshal(choices)
					if strings.Contains(string(encoded), "NATIVE-SECRET") {
						t.Fatalf("native encoding exposed in filtered %s: %s", delivery, encoded)
					}
				case <-time.After(3 * time.Second):
					t.Fatal("approval missing")
				}
				reply := srv.awaitFrame(func(f frame) bool { return f.ID != nil && string(*f.ID) == "901" && f.Method == "" })
				var result struct {
					Decision json.RawMessage `json:"decision"`
				}
				if json.Unmarshal(reply.Result, &result) != nil || string(result.Decision) != choice {
					t.Fatalf("native reply=%s", reply.Result)
				}
			})
		}
	}
}

func TestInPlaceFrameFilterPreservesNativeChoice(t *testing.T) {
	d, srv := newTestDriver(t)
	d.host = &HostOptions{FilterFrame: func(raw json.RawMessage) json.RawMessage {
		needle := []byte("NATIVE-SECRET")
		for at := bytes.Index(raw, needle); at >= 0; at = bytes.Index(raw, needle) {
			copy(raw[at:at+len(needle)], bytes.Repeat([]byte("*"), len(needle)))
		}
		return raw
	}, Decide: func(_ context.Context, request ApprovalRequest) (string, error) { return request.Decisions[0].ID, nil }}
	conv, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
	if err != nil {
		t.Fatal(err)
	}
	defer conv.Close()
	choice := `{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["echo","NATIVE-SECRET"]}}`
	srv.push(`{"id":902,"method":"item/commandExecution/requestApproval","params":{"threadId":"thread-1","turnId":"turn-1","command":"echo","availableDecisions":[` + choice + `]}}`)
	reply := srv.awaitFrame(func(f frame) bool { return f.ID != nil && string(*f.ID) == "902" && f.Method == "" })
	var result struct {
		Decision json.RawMessage `json:"decision"`
	}
	if json.Unmarshal(reply.Result, &result) != nil || string(result.Decision) != choice {
		t.Fatalf("in-place filter changed native reply: %s", reply.Result)
	}
}

func TestDesktopCodexKeepsMainHostBoundaries(t *testing.T) {
	for _, name := range []string{"child command", "child patch", "connector", "connector configuration", "turn roots", "status polling", "resume payload", "workspace"} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fixture, server := newTestDriver(t)
				defer server.fromClient.Close()
				driver := New(fixture.plugin, fixture.log)
				driver.spawn, driver.versionProbe, driver.persistent = fixture.spawn, fixture.versionProbe, false
				noFileEdits := name == "child command" || name == "child patch" || name == "connector" || name == "connector configuration"
				var opened ports.ChatConversation
				var err error
				if name == "resume payload" {
					opened, err = driver.Resume(t.Context(), ports.ChatResumeConfig{WorkspacePath: "/tmp/ws", ProviderConversationID: "thread-1"})
				} else {
					opened, err = driver.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws", NoFileEdits: noFileEdits, Permissions: ports.PermissionModeBypassPermissions, AdditionalDirectories: []string{"/tmp/other"}})
				}
				if err != nil {
					t.Fatal(err)
				}
				defer opened.Close()
				conv := opened.(*conversation)
				switch name {
				case "child command", "child patch", "connector":
					method := "item/commandExecution/requestApproval"
					params := `{"threadId":"child","turnId":"turn-1","itemId":"call","command":"git push","cwd":"/tmp/ws"}`
					want := `{"decision":"decline"}`
					if name == "child patch" {
						method, params = "item/fileChange/requestApproval", `{"threadId":"child","turnId":"turn-1","itemId":"call"}`
					}
					if name == "connector" {
						method, params = "mcpServer/elicitation/request", `{"serverName":"github","threadId":"thread-1","message":"Allow?","_meta":{"codex_approval_kind":"mcp_tool_call"},"requestedSchema":{"type":"object","properties":{}}}`
						want = `{"action":"accept","content":{}}`
					}
					result, err := conv.handleServerRequest(t.Context(), serverRequest{ID: json.RawMessage(`7`), Method: method, Params: json.RawMessage(params)})
					raw, _ := json.Marshal(result)
					if err != nil || string(raw) != want {
						t.Fatalf("reply=%s error=%v want=%s", raw, err, want)
					}
				case "connector configuration":
					request := server.awaitFrame(func(f frame) bool { return f.Method == "thread/start" })
					var params struct{ Config map[string]any }
					_ = json.Unmarshal(request.Params, &params)
					if params.Config["apps"] != nil {
						t.Fatalf("desktop connector overrides=%s", request.Params)
					}
				case "turn roots", "status polling":
					if _, err := opened.SendTurn(t.Context(), ports.ChatUserMessage{Text: "work", Settings: ports.ChatTurnSettings{Approval: ports.PermissionModeAuto}}); err != nil {
						t.Fatal(err)
					}
					if name == "turn roots" {
						request := server.awaitFrame(func(f frame) bool { return f.Method == "turn/start" })
						var params struct{ SandboxPolicy map[string]any }
						_ = json.Unmarshal(request.Params, &params)
						if !reflect.DeepEqual(params.SandboxPolicy, map[string]any{"type": "workspaceWrite"}) {
							t.Fatalf("desktop turn sandbox=%s", request.Params)
						}
					} else {
						time.Sleep(3 * time.Second)
						if server.sentMethod("thread/turns/list") || server.sentMethod("thread/read") {
							t.Fatal("desktop turn started recovery polling")
						}
					}
				case "resume payload":
					request := server.awaitFrame(func(f frame) bool { return f.Method == "thread/resume" })
					var params map[string]any
					_ = json.Unmarshal(request.Params, &params)
					if _, exists := params["excludeTurns"]; exists {
						t.Fatalf("desktop resume excludes history=%s", request.Params)
					}
				case "workspace":
					if conv.workspace != "" {
						t.Fatalf("desktop nonpersistent workspace=%q", conv.workspace)
					}
				}
			})
		})
	}
}

func TestHostedApprovalKeepsFilteredChoiceIDsDistinct(t *testing.T) {
	for _, callback := range []bool{true, false} {
		d, srv := newTestDriver(t)
		d.host = &HostOptions{FilterFrame: func(raw json.RawMessage) json.RawMessage {
			return []byte(strings.ReplaceAll(strings.ReplaceAll(string(raw), "SECRET-FIRST", "[REDACTED]"), "SECRET-SECOND", "[REDACTED]"))
		}}
		if callback {
			d.host.Decide = func(_ context.Context, request ApprovalRequest) (string, error) { return request.Decisions[0].ID, nil }
		}
		conv, err := d.Start(t.Context(), ports.ChatStartConfig{WorkspacePath: "/tmp/ws"})
		if err != nil {
			t.Fatal(err)
		}
		srv.push(`{"id":900,"method":"item/commandExecution/requestApproval","params":{"threadId":"thread-1","turnId":"turn-1","itemId":"command-1","command":"run","availableDecisions":["allow_SECRET-FIRST","allow_SECRET-SECOND","ao-choice:0"]}}`)
		if !callback {
			event := nextEvent(t, conv.Events(), ports.ChatEventApprovalRequested)
			if len(event.Decisions) != 3 {
				t.Fatalf("offered decisions=%+v", event.Decisions)
			}
			if err := conv.ResolveRequest(t.Context(), event.RequestID, ports.ChatDecision{ID: event.Decisions[0].ID}); err != nil {
				t.Fatal(err)
			}
		}
		reply := srv.awaitFrame(func(f frame) bool { return f.ID != nil && string(*f.ID) == "900" && f.Method == "" })
		if !strings.Contains(string(reply.Result), "allow_SECRET-FIRST") || strings.Contains(string(reply.Result), "allow_SECRET-SECOND") {
			t.Errorf("callback=%v: first choice replied %s", callback, reply.Result)
		}
		_ = conv.Close()
	}
}
