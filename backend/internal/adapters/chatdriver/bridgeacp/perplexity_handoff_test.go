package bridgeacp

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/perplexity"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/bridgestate"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	perplexityNativeID = "92a74ac6-347b-44eb-bba5-3f41ebc1a8c6"
	perplexityForkID   = "19cdaf87-9bb6-4518-a44c-a939e694ec64"
)

type perplexityHandoff struct {
	t                        *testing.T
	dataDir, workspace, home string
	turns                    int
	want                     []string
}

func newPerplexityHandoff(t *testing.T) *perplexityHandoff {
	return &perplexityHandoff{t: t, dataDir: t.TempDir(), workspace: t.TempDir(), home: t.TempDir()}
}

func (h *perplexityHandoff) stateDir() string {
	return filepath.Join(h.dataDir, "chat-bridge", "perplexity")
}

func (h *perplexityHandoff) log(prompt, answer string) {
	h.t.Helper()
	dir := filepath.Join(h.home, ".perplexity", "computer", "runtime", "prod", "transcripts")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		h.t.Fatal(err)
	}
	file, err := os.OpenFile(filepath.Join(dir, perplexityNativeID+".jsonl"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		h.t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	h.turns++
	at := "2026-01-02T03:04:05Z"
	_, err = fmt.Fprintf(file, "{\"ts\":%q,\"item\":{\"id\":\"u%d\",\"kind\":\"user_message\",\"text\":%q,\"created_at\":%q}}\n", at, h.turns, prompt, at)
	if err == nil && answer != "" {
		_, err = fmt.Fprintf(file, "{\"ts\":%q,\"item\":{\"id\":\"a%d\",\"kind\":\"answer_markdown\",\"markdown\":%q}}\n", at, h.turns, answer)
	}
	if err != nil {
		h.t.Fatal(err)
	}
}

// logReply logs an answer to Perplexity's question the way CLI 2026.12.26 does.
func (h *perplexityHandoff) logReply(reply, answer string) {
	h.t.Helper()
	h.log("", "")
	path := filepath.Join(h.home, ".perplexity", "computer", "runtime", "prod", "transcripts", perplexityNativeID+".jsonl")
	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		h.t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	at := "2026-01-02T03:04:05Z"
	if _, err := fmt.Fprintf(file, "{\"ts\":%q,\"item\":{\"id\":\"r%d\",\"kind\":\"user_response\",\"entries\":[{\"question\":\"Which region?\",\"answer\":%q}],\"created_at\":%q}}\n{\"ts\":%q,\"item\":{\"id\":\"a%d\",\"kind\":\"answer_markdown\",\"markdown\":%q}}\n",
		at, h.turns, reply, at, at, h.turns, answer); err != nil {
		h.t.Fatal(err)
	}
}

func (h *perplexityHandoff) terminalTurn(prompt, answer string) {
	h.log(prompt, answer)
	h.want = append(h.want, "user:"+prompt, "agent:"+answer)
}

func (h *perplexityHandoff) switchTo(to domain.SessionMode) {
	h.t.Helper()
	from := domain.SessionModeTUI
	if to == domain.SessionModeTUI {
		from = domain.SessionModeChat
	}
	ref := ports.SessionRef{ID: "ao-session", WorkspacePath: h.workspace, Metadata: map[string]string{"providerConversationId": perplexityNativeID}}
	env := map[string]string{"AO_DATA_DIR": h.dataDir, "PPLX_HOME": h.home}
	if err := perplexity.New().PrepareInterfaceHandoffStorage(context.Background(), ref, from, to, perplexityNativeID, env); err != nil {
		h.t.Fatal(err)
	}
}

func (h *perplexityHandoff) chat(provider string, models ...ports.AgentModelInfo) (*agent, *recordingUpdater) {
	h.t.Helper()
	recipe, err := RecipeFor(domain.HarnessPerplexity)
	if err != nil {
		h.t.Fatal(err)
	}
	recipe.Models = func(context.Context, string) ([]ports.AgentModelInfo, error) { return models, nil }
	updates := &recordingUpdater{}
	a := newAgent(ServeConfig{Recipe: recipe, Provider: provider, StateDir: h.stateDir()})
	a.conn = updates
	if _, err := a.LoadSession(context.Background(), acpsdk.LoadSessionRequest{SessionId: perplexityNativeID, Cwd: h.workspace}); err != nil {
		h.t.Fatal(err)
	}
	return a, updates
}

func (h *perplexityHandoff) checkReplay(updates *recordingUpdater) {
	h.t.Helper()
	got := updates.texts()
	if slices.Equal(got, h.want) {
		return
	}
	short := make([]string, len(got))
	for i, text := range got {
		short[i] = text[:min(len(text), 32)]
	}
	h.t.Fatalf("Chat replayed %d rows, want %d: %q", len(got), len(h.want), short)
}

// chatTurn saves a turn the way Prompt does, without a provider process.
func (h *perplexityHandoff) chatTurn(a *agent, prompt, reply string) {
	h.t.Helper()
	s := a.sessions[perplexityNativeID]
	s.state.Transcript = append(s.state.Transcript, transcriptRow{Role: "user", Text: prompt}, transcriptRow{Role: "agent", Text: reply})
	if err := a.save(s); err != nil {
		h.t.Fatal(err)
	}
	h.want = append(h.want, "user:"+prompt, "agent:"+reply)
}

func TestPerplexityLongSessionReturnsToChatTwiceWithoutDuplicates(t *testing.T) {
	h := newPerplexityHandoff(t)
	for i := range 24 {
		h.terminalTurn(fmt.Sprintf("prompt %d", i), strings.Repeat("x", 64<<10))
	}
	h.switchTo(domain.SessionModeChat)
	a, updates := h.chat("perplexity")
	h.checkReplay(updates)
	h.log("asked in chat", "answered in chat")
	h.chatTurn(a, "asked in chat", "answered in chat")

	h.switchTo(domain.SessionModeTUI)
	h.terminalTurn("asked in chat", "answered in terminal")
	h.switchTo(domain.SessionModeChat)
	_, updates = h.chat("perplexity")
	h.checkReplay(updates)
}

func TestPerplexityReturnsToChatAfterATurnThatEndedInAQuestion(t *testing.T) {
	h := newPerplexityHandoff(t)
	h.terminalTurn("get ready", "ready")
	h.switchTo(domain.SessionModeChat)
	a, _ := h.chat("perplexity")
	h.log("deploy it", "")
	h.chatTurn(a, "deploy it", "Which region?\n- EU\n- US")

	h.switchTo(domain.SessionModeTUI)
	h.logReply("EU", "deployed")
	h.want = append(h.want, "user:EU", "agent:deployed")
	h.switchTo(domain.SessionModeChat)
	_, updates := h.chat("perplexity")
	h.checkReplay(updates)
}

func TestPerplexityReturnsToChatAfterAQuestionAnsweredInChat(t *testing.T) {
	h := newPerplexityHandoff(t)
	h.terminalTurn("get ready", "ready")
	h.switchTo(domain.SessionModeChat)
	a, _ := h.chat("perplexity")
	h.log("deploy it", "")
	h.chatTurn(a, "deploy it", "Which region?\n- EU\n- US")
	h.logReply("EU", "deployed")
	h.chatTurn(a, "EU", "deployed")

	h.switchTo(domain.SessionModeTUI)
	h.terminalTurn("status", "healthy")
	h.switchTo(domain.SessionModeChat)
	_, updates := h.chat("perplexity")
	h.checkReplay(updates)
}

func TestPerplexityHandoffKeepsTheDeviceAndHidesItsNote(t *testing.T) {
	const bridgeID = "019fc430-1234-7abc-8def-0123456789ab"
	h := newPerplexityHandoff(t)
	h.want = []string{"user:hi", "agent:hello"}
	h.log("hi", "hello")
	toTerminal := func(device string) {
		t.Helper()
		state := bridgestate.NativeSessionState{
			ID: bridgeID, Cwd: h.workspace, NativeID: perplexityNativeID, NativeDevice: device,
			Transcript: []bridgestate.TranscriptRow{{Role: "user", Text: "hi"}, {Role: "agent", Text: "hello"}},
		}
		if err := bridgestate.PrepareSessionState(h.stateDir(), state); err != nil {
			t.Fatal(err)
		}
		if err := bridgestate.CloneNativeSession(h.stateDir(), bridgeID, perplexityNativeID, h.workspace); err != nil {
			t.Fatal(err)
		}
	}
	toTerminal("device-old")
	toTerminal("device-new")
	h.switchTo(domain.SessionModeChat)
	a, _ := h.chat("perplexity")
	turn := a.newTurn(a.sessions[perplexityNativeID], "continue")
	if turn.NativeDevice != "device-new" {
		t.Fatalf("device after the switch = %q, want device-new", turn.NativeDevice)
	}
	turn.Device = "device-next"
	invocation, err := a.cfg.Recipe.Build(turn)
	if err != nil || !strings.Contains(invocation.Stdin, "device-next") {
		t.Fatalf("prompt = %q, %v; want the device note", invocation.Stdin, err)
	}
	h.log(invocation.Stdin, "continued")
	h.chatTurn(a, "continue", "continued")

	h.switchTo(domain.SessionModeTUI)
	h.terminalTurn("one more", "done")
	h.switchTo(domain.SessionModeChat)
	_, updates := h.chat("perplexity")
	h.checkReplay(updates)
}

func TestPerplexityForksOnlyForAnEffortPickedInChat(t *testing.T) {
	models := []ports.AgentModelInfo{{ID: "glm", Label: "GLM", Efforts: []string{"low", "medium", "high"}, DefaultEffort: "medium"}}
	for _, tt := range []struct{ pick, want string }{
		{"", "--resume " + perplexityNativeID},
		{"medium", "--resume " + perplexityNativeID},
		{"high", "--fork " + perplexityNativeID + " --model glm --effort high"},
	} {
		t.Run("pick "+tt.pick, func(t *testing.T) {
			h := newPerplexityHandoff(t)
			state := bridgestate.NativeSessionState{
				Cwd: h.workspace, NativeID: perplexityNativeID, NativeModel: "glm",
				Transcript: []bridgestate.TranscriptRow{{Role: "user", Text: "hi"}, {Role: "agent", Text: "hello"}},
			}
			if err := bridgestate.PrepareNativeSessionState(h.stateDir(), state); err != nil {
				t.Fatal(err)
			}
			a, _ := h.chat("perplexity", models...)
			if tt.pick != "" {
				if _, err := a.SetSessionConfigOption(context.Background(), acpsdk.SetSessionConfigOptionRequest{ValueId: &acpsdk.SetSessionConfigOptionValueId{
					SessionId: perplexityNativeID, ConfigId: effortOptionID, Value: acpsdk.SessionConfigValueId(tt.pick),
				}}); err != nil {
					t.Fatal(err)
				}
			}
			s := a.sessions[perplexityNativeID]
			invocation, err := a.cfg.Recipe.Build(a.newTurn(s, "continue"))
			if err != nil {
				t.Fatal(err)
			}
			if args := strings.Join(invocation.Args, " "); !strings.Contains(args, tt.want) {
				t.Fatalf("args = %s, want %s", args, tt.want)
			}
		})
	}
}

func TestPerplexityKeepsTheForkMadeForAPickedEffort(t *testing.T) {
	provider, argvLog := fakeProvider(t, "echo '{\"type\":\"session.started\",\"thread_id\":\""+perplexityForkID+"\"}'\n")
	h := newPerplexityHandoff(t)
	state := bridgestate.NativeSessionState{
		Cwd: h.workspace, NativeID: perplexityNativeID, NativeModel: "glm",
		Transcript: []bridgestate.TranscriptRow{{Role: "user", Text: "hi"}, {Role: "agent", Text: "hello"}},
	}
	if err := bridgestate.PrepareNativeSessionState(h.stateDir(), state); err != nil {
		t.Fatal(err)
	}
	a, _ := h.chat(provider, ports.AgentModelInfo{ID: "glm", Label: "GLM", Efforts: []string{"medium", "high"}, DefaultEffort: "medium"})
	a.cfg.Recipe.Device = nil // the fake provider logs every call as a turn
	if _, err := a.SetSessionConfigOption(context.Background(), acpsdk.SetSessionConfigOptionRequest{ValueId: &acpsdk.SetSessionConfigOptionValueId{
		SessionId: perplexityNativeID, ConfigId: effortOptionID, Value: "high",
	}}); err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{"first", "second"} {
		if _, err := a.Prompt(context.Background(), acpsdk.PromptRequest{SessionId: perplexityNativeID, Prompt: prompt(text)}); err != nil {
			t.Fatal(err)
		}
	}
	argv, err := os.ReadFile(argvLog)
	if err != nil {
		t.Fatal(err)
	}
	turns := strings.Split(string(argv), "\n--turn--\n")
	if len(turns) != 2 || !strings.Contains(turns[0], "--fork "+perplexityNativeID+" --model glm --effort high") || !strings.Contains(turns[1], "--resume "+perplexityForkID) {
		t.Fatalf("argv = %q", turns)
	}
	if got := a.sessions[perplexityNativeID].state.NativeEffort; got != "high" {
		t.Fatalf("saved effort = %q, want high", got)
	}
}
