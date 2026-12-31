package sessionmanager

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/perplexity"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/bridgeacp"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/lifecycle"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
)

const (
	perplexityTestNativeID = "92a74ac6-347b-44eb-bba5-3f41ebc1a8c6"
	perplexityTestNoReply  = "fail before replying"
)

// runPerplexityTestProcess lets the test binary stand in for `ao chat-host`, `ao chat-bridge` and the Perplexity CLI.
func runPerplexityTestProcess(args []string) (int, bool) {
	if len(args) < 2 {
		return 0, false
	}
	var err error
	switch args[1] {
	case "chat-host":
		if len(args) < 9 || args[5] != string(persistenthost.ProtocolACP) || args[7] != "--" {
			return 2, true
		}
		err = persistenthost.Run(context.Background(), persistenthost.Config{
			SessionID: args[2], DataDir: args[3], Workdir: args[4], Env: os.Environ(), Argv: args[8:],
			Protocol: persistenthost.ProtocolACP, OwnershipFingerprint: args[6],
		})
	case bridgeacp.Command:
		flags := flag.NewFlagSet(bridgeacp.Command, flag.ContinueOnError)
		harness, provider := flags.String("harness", "", ""), flags.String("provider", "", "")
		stateDir, model, mode := flags.String("state-dir", "", ""), flags.String("model", "", ""), flags.String("mode", "", "")
		if flags.Parse(args[2:]) != nil {
			return 2, true
		}
		var recipe bridgeacp.Recipe
		if recipe, err = bridgeacp.RecipeFor(domain.AgentHarness(*harness)); err == nil {
			err = bridgeacp.Serve(context.Background(), bridgeacp.ServeConfig{
				Recipe: recipe, Provider: *provider, StateDir: *stateDir, Model: *model, Mode: ports.PermissionMode(*mode),
			}, os.Stdin, os.Stdout)
		}
	case "device":
		fmt.Println(`{"state":"connected","device_id":"device-test"}`)
	case "computer":
		err = runFakePerplexity(args[2:])
	default:
		return 0, false
	}
	if err != nil {
		_, _ = fmt.Fprintln(os.Stderr, err)
		return 1, true
	}
	return 0, true
}

func runFakePerplexity(args []string) error {
	if strings.HasPrefix(strings.Join(args, " "), "session pending ") {
		fmt.Printf("{\"id\":%q,\"pending\":null}\n", perplexityTestNativeID)
		return nil
	}
	if args[0] != "exec" {
		fmt.Println(`{}`)
		return nil
	}
	prompt, err := io.ReadAll(os.Stdin)
	if err != nil {
		return err
	}
	// The bridge has not seen this session's device work, so every prompt starts with the device note.
	note, message, noted := strings.Cut(string(prompt), "\n\n")
	if !noted || !strings.Contains(note, "device-test") {
		return fmt.Errorf("prompt has no device note: %q", prompt)
	}
	fmt.Printf("{\"type\":\"session.started\",\"thread_id\":%q}\n", perplexityTestNativeID)
	if message == perplexityTestNoReply {
		fmt.Println(`{"type":"turn.failed","error":{"message":"provider failed"}}`)
		return logPerplexityTurn(string(prompt))
	}
	reply := "reply to " + message
	fmt.Printf("{\"type\":\"item.completed\",\"item\":{\"id\":\"a\",\"kind\":\"answer_markdown\",\"markdown\":%q}}\n", reply)
	return logPerplexityTurn(string(prompt), reply)
}

// logPerplexityTurn appends one turn to the CLI's own transcript.
func logPerplexityTurn(prompt string, answers ...string) error {
	dir := filepath.Join(os.Getenv("PPLX_HOME"), ".perplexity", "computer", "runtime", "prod", "transcripts")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	file, err := os.OpenFile(filepath.Join(dir, perplexityTestNativeID+".jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()
	log := json.NewEncoder(file)
	at := time.Now().UTC().Format(time.RFC3339Nano)
	items := []map[string]string{{"id": uuid.NewString(), "kind": "user_message", "text": prompt, "created_at": at}}
	for _, answer := range answers {
		items = append(items, map[string]string{"id": uuid.NewString(), "kind": "answer_markdown", "markdown": answer})
	}
	for _, item := range items {
		if err := log.Encode(map[string]any{"ts": at, "item": item}); err != nil {
			return err
		}
	}
	return nil
}

// perplexityTestAgent keeps the real handoff code and replaces only what needs the installed CLI.
type perplexityTestAgent struct {
	*perplexity.Plugin
	binary string
}

func (a perplexityTestAgent) ResolveBinary(context.Context) (string, error) { return a.binary, nil }
func (perplexityTestAgent) AuthStatus(context.Context) (ports.AgentAuthStatus, error) {
	return ports.AgentAuthStatusAuthorized, nil
}
func (perplexityTestAgent) GetAgentHooks(context.Context, ports.WorkspaceHookConfig) error {
	return nil
}
func (perplexityTestAgent) GetRestoreCommand(_ context.Context, cfg ports.RestoreConfig) ([]string, bool, error) {
	return []string{"perplexity", "computer", "--resume", cfg.Session.Metadata[ports.MetadataKeyAgentSessionID]}, true, nil
}
func (perplexityTestAgent) NativeConversationExists(_ context.Context, _ ports.SessionRef, id string, _ map[string]string) (bool, error) {
	return id == perplexityTestNativeID, nil
}
func (perplexityTestAgent) TerminateNativeSession(context.Context, ports.SessionRef) error {
	return nil
}

type perplexitySwitch struct {
	t       *testing.T
	store   *sqlite.Store
	chat    *chatsvc.Service
	manager *Manager
	lcm     *lifecycle.Manager
	id      domain.SessionID
	want    []string
}

// newPerplexitySwitch opens a Terminal session over the real switch, Chat bridge, history check and store.
func newPerplexitySwitch(t *testing.T) *perplexitySwitch {
	t.Helper()
	ctx := context.Background()
	dir, workspace := t.TempDir(), t.TempDir()
	t.Setenv("PPLX_HOME", t.TempDir())
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	st := sqlitetest.MustOpenAt(t, dir)
	project := domain.ProjectRecord{ID: "perplexity", Path: workspace, RegisteredAt: time.Now(), Config: testRoleAgents()}
	project.Config.Worker.Harness = domain.HarnessPerplexity
	project.Config.AgentConfig.Permissions = domain.PermissionModeBypassPermissions
	if err := st.UpsertProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	sess, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: domain.ProjectID(project.ID), Kind: domain.KindWorker, Harness: domain.HarnessPerplexity,
		Mode: domain.SessionModeTUI, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
		Metadata: domain.SessionMetadata{
			WorkspacePath: workspace, Branch: "main", RuntimeHandleID: "terminal", RuntimeLaunchID: "launch",
			AgentSessionID: perplexityTestNativeID, AgentSessionIDLaunchID: "launch",
		},
		CreatedAt: now, UpdatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	agent := perplexityTestAgent{Plugin: perplexity.New(), binary: binary}
	recipe, err := bridgeacp.RecipeFor(domain.HarnessPerplexity)
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.DiscardHandler)
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Log: log, NewID: uuid.NewString, DataDir: dir,
		Reader: chatsvc.SnapshotReaderFunc(func(ctx context.Context, id string) (chatsvc.ConversationRows, error) {
			r, err := st.LoadConversationSnapshot(ctx, id)
			return chatsvc.ConversationRows{Conversation: r.Conversation, Turns: r.Turns, Messages: r.Messages, Activities: r.Activities}, err
		}),
		Drivers: integrationChatRegistry{domain.HarnessPerplexity: bridgeacp.New(recipe, agent, log)},
	})
	t.Cleanup(func() {
		stop, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = svc.StopChat(stop, sess.ID)
		svc.StopAll(stop)
		_ = persistenthost.Shutdown(stop, dir, string(sess.ID))
	})
	lcm := lifecycle.New(st, nil)
	m := New(Deps{
		Store: st, Lifecycle: lcm, Chat: integrationChatLauncher{svc}, Agents: singleAgent{agent: agent},
		Runtime:   &transitionRuntime{fakeRuntime: &fakeRuntime{}, log: &[]string{}},
		Workspace: &fakeWorkspace{path: workspace}, Messenger: &fakeMessenger{}, DataDir: dir,
		LookPath:   func(string) (string, error) { return binary, nil },
		Executable: func() (string, error) { return binary, nil }, Logger: log,
	})
	useFastInterfaceTransitionTimings(m)
	return &perplexitySwitch{t: t, store: st, chat: svc, manager: m, lcm: lcm, id: sess.ID}
}

func (p *perplexitySwitch) signal(signal ports.ActivitySignal) {
	p.t.Helper()
	rec, found, err := p.store.GetSession(context.Background(), p.id)
	if err != nil || !found {
		p.t.Fatalf("get session: found=%v err=%v", found, err)
	}
	signal.Valid, signal.AgentSessionID, signal.LaunchID = true, perplexityTestNativeID, rec.Metadata.RuntimeLaunchID
	if err := p.lcm.ApplyActivitySignal(context.Background(), p.id, signal); err != nil {
		p.t.Fatal(err)
	}
}

// terminalTurn logs a turn in Perplexity's transcript and sends its hooks. Without answers, the turn was interrupted.
func (p *perplexitySwitch) terminalTurn(prompt string, answers ...string) {
	p.t.Helper()
	if err := logPerplexityTurn(prompt, answers...); err != nil {
		p.t.Fatal(err)
	}
	p.signal(ports.ActivitySignal{State: domain.ActivityActive, Event: "user-prompt-submit", LatestUserPrompt: prompt, TurnUserRequest: prompt})
	last := ""
	if len(answers) > 0 {
		last = answers[len(answers)-1]
	}
	p.signal(ports.ActivitySignal{State: domain.ActivityIdle, Event: "stop", LatestAssistantUpdate: last, FinalAssistantMessage: last})
	p.want = append(p.want, "user:"+prompt)
	for _, answer := range answers {
		p.want = append(p.want, "assistant:"+answer)
	}
}

func (p *perplexitySwitch) chatTurn(prompt string, state domain.TurnState) {
	p.t.Helper()
	ctx := context.Background()
	id, err := p.chat.StartChatTurn(ctx, p.id, prompt, ports.PromptSender{})
	if err != nil {
		p.t.Fatal(err)
	}
	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		turn, err := p.store.TurnByID(ctx, id)
		if err != nil {
			p.t.Fatal(err)
		}
		if turn.State.Terminal() {
			if turn.State != state {
				p.t.Fatalf("Chat turn %q ended %s, want %s", prompt, turn.State, state)
			}
			break
		}
		if time.Now().After(deadline) {
			p.t.Fatalf("Chat turn %q is still %s", prompt, turn.State)
		}
	}
	p.want = append(p.want, "user:"+prompt)
	if state == domain.TurnStateCompleted {
		p.want = append(p.want, "assistant:reply to "+prompt)
	}
}

func (p *perplexitySwitch) switchTo(mode domain.SessionMode) {
	p.t.Helper()
	ctx := context.Background()
	started, err := p.manager.StartInterfaceTransition(ctx, p.id, mode, domain.SessionInterfaceTransitionInterrupt, domain.SessionInterfaceTransitionHistoryStrict)
	if err != nil {
		p.t.Fatal(err)
	}
	for deadline := time.Now().Add(60 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		now, found, err := p.store.GetSessionInterfaceTransition(ctx, started.ID)
		if err != nil || !found {
			p.t.Fatalf("get transition: found=%v err=%v", found, err)
		}
		if now.Phase.Terminal() {
			if now.Phase != domain.SessionInterfaceTransitionCompleted {
				p.t.Fatalf("switch to %s: %s %s %s", mode, now.Phase, now.ErrorCode, now.ErrorDetail)
			}
			break
		}
		if time.Now().After(deadline) {
			p.t.Fatalf("switch to %s is still %s", mode, now.Phase)
		}
	}
	if mode == domain.SessionModeTUI {
		p.signal(ports.ActivitySignal{State: domain.ActivityIdle})
	}
}

func (p *perplexitySwitch) terminalTurns() int {
	p.t.Helper()
	turns, err := p.store.ListTerminalTurns(context.Background(), p.id)
	if err != nil {
		p.t.Fatal(err)
	}
	return len(turns)
}

// checkChat requires every message once and in order, with no Terminal copy left behind.
func (p *perplexitySwitch) checkChat() {
	p.t.Helper()
	ctx := context.Background()
	conversation, err := p.store.ConversationForSession(ctx, p.id)
	if err != nil {
		p.t.Fatal(err)
	}
	rows, err := p.store.LoadConversationSnapshot(ctx, conversation.ID)
	if err != nil {
		p.t.Fatal(err)
	}
	got := make([]string, len(rows.Messages))
	for i, message := range rows.Messages {
		got[i] = string(message.Role) + ":" + message.Text
	}
	if !slices.Equal(got, p.want) {
		p.t.Fatalf("Chat has %d messages, want %d:\n got %q\nwant %q", len(got), len(p.want), shortTexts(got), shortTexts(p.want))
	}
	if left := p.terminalTurns(); left != 0 {
		p.t.Fatalf("%d Terminal turns left after the switch", left)
	}
}

func shortTexts(texts []string) []string {
	short := make([]string, len(texts))
	for i, text := range texts {
		short[i] = text[:min(len(text), 40)]
	}
	return short
}

func TestPerplexitySwitchKeepsEveryMessageApart(t *testing.T) {
	for _, tc := range []struct {
		name string
		run  func(*perplexitySwitch)
	}{
		{"interrupted Terminal prompt before a completed one", func(p *perplexitySwitch) {
			p.terminalTurn("first prompt")
			p.terminalTurn("second prompt", "second answer")
		}},
		{"Terminal turn with two answers", func(p *perplexitySwitch) {
			p.terminalTurn("two parts", "Part one.", "Part two.")
		}},
		{"Chat turn without a reply before a completed one", func(p *perplexitySwitch) {
			p.terminalTurn("get ready", "ready")
			p.switchTo(domain.SessionModeChat)
			p.chatTurn(perplexityTestNoReply, domain.TurnStateFailed)
			p.chatTurn("try again", domain.TurnStateCompleted)
			p.switchTo(domain.SessionModeTUI)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := newPerplexitySwitch(t)
			tc.run(p)
			p.switchTo(domain.SessionModeChat)
			p.checkChat()

			p.switchTo(domain.SessionModeTUI)
			p.terminalTurn("one more", "done")
			p.switchTo(domain.SessionModeChat)
			p.checkChat()
		})
	}
}

func TestPerplexitySwitchMovesALongTerminalSessionIntoChat(t *testing.T) {
	p := newPerplexitySwitch(t)
	const turns = 24
	for i := range turns {
		p.terminalTurn(fmt.Sprintf("prompt %d", i), fmt.Sprintf("answer %d %s", i, strings.Repeat("x", 64<<10)))
	}
	if stored := p.terminalTurns(); stored != turns {
		t.Fatalf("stored %d Terminal turns, want %d", stored, turns)
	}
	p.switchTo(domain.SessionModeChat)
	p.checkChat()
}
