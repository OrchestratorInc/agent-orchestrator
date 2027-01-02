package perplexity

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/binaryutil"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/bridgestate"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

const (
	firstID  = "92a74ac6-347b-44eb-bba5-3f41ebc1a8c6"
	secondID = "19cdaf87-9bb6-4518-a44c-a939e694ec64"
)

func fakePlugin(t *testing.T, known string) (*Plugin, string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "known-session"), []byte(known), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(fakeDirEnv, dir)
	t.Setenv(homeEnv, t.TempDir())
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return &Plugin{resolvedBinary: executable}, dir
}

func calls(t *testing.T, dir string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "calls.log"))
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return string(data)
}

func TestBinarySpecProbesInstallerCurrent(t *testing.T) {
	winCurrent := []string{"perplexity", "cli", "current", "perplexity.exe"}
	winHomeBin := []string{".local", "bin", "perplexity.exe"}
	foundWinCurrent := false
	foundWinHomeBin := false
	for _, wp := range binarySpec.WinPaths {
		if slices.Equal(wp.Parts, winCurrent) && wp.Base == binaryutil.WinLocalAppData {
			foundWinCurrent = true
		}
		if slices.Equal(wp.Parts, winHomeBin) && wp.Base == binaryutil.WinHome {
			foundWinHomeBin = true
		}
	}
	if !foundWinCurrent || !foundWinHomeBin {
		t.Fatalf("WinPaths = %v, want installer current under LOCALAPPDATA and .local bin under home", binarySpec.WinPaths)
	}
	for _, want := range [][]string{
		{".local", "bin", "perplexity"},
		{".local", "share", "perplexity", "cli", "current", "perplexity"},
	} {
		found := false
		for _, parts := range binarySpec.UnixHomePaths {
			if slices.Equal(parts, want) {
				found = true
			}
		}
		if !found {
			t.Fatalf("UnixHomePaths = %v, missing %v", binarySpec.UnixHomePaths, want)
		}
	}
}

func TestVersionIdentity(t *testing.T) {
	if parseVersion("perplexity 2026.12.23.1797984783+5211dfa\n") == "" {
		t.Fatal("official version output was rejected")
	}
	for _, other := range []string{"", "perplexity", "perplexity-mcp 1.2.3", "perplexity version unknown"} {
		if parseVersion(other) != "" {
			t.Errorf("%q was accepted as the Perplexity CLI", other)
		}
	}
}

func TestLaunchCommand(t *testing.T) {
	p, _ := fakePlugin(t, "")
	cfg := ports.LaunchConfig{WorkspacePath: "/work", Prompt: "- fix\nthe bug", SystemPrompt: "You are a worker.", Config: ports.AgentConfig{Model: "pplx_asi_glm", Effort: "high"}}
	argv, err := p.GetLaunchCommand(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"computer", "--device", "here", "--no-project", "--cwd", "/work", "--model", "pplx_asi_glm", "--effort", "high", "--prompt=/ao-standing-instructions - fix\nthe bug"}
	if !slices.Equal(argv[1:], want) {
		t.Fatalf("argv = %q, want %q", argv[1:], want)
	}
	cfg.DisallowedTools = []string{"Edit"}
	if _, err := p.GetLaunchCommand(context.Background(), cfg); err == nil {
		t.Fatal("a tool restriction Perplexity cannot enforce was accepted")
	}
}

func TestStandingInstructionsSkill(t *testing.T) {
	p, workspace := New(), t.TempDir()
	path := filepath.Join(workspace, ".agents", "skills", instructionsSkill, "SKILL.md")
	cfg := ports.WorkspaceHookConfig{WorkspacePath: workspace, SystemPrompt: "Role code PLUM42."}
	if err := p.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil || !strings.HasPrefix(string(data), "---\nname: "+instructionsSkill+"\n") || !strings.Contains(string(data), "PLUM42") {
		t.Fatalf("skill = %q, %v", data, err)
	}
	cfg.SystemPrompt = ""
	if err := p.GetAgentHooks(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("old instructions survived a launch without any: %v", err)
	}
	if err := os.WriteFile(path, []byte("the user's own skill"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg.SystemPrompt = "Role."
	if err := p.GetAgentHooks(context.Background(), cfg); err == nil {
		t.Fatal("a skill AO did not write was overwritten")
	}
}

func writePanes(t *testing.T, records ...paneRecord) {
	t.Helper()
	dir := filepath.Join(os.Getenv(homeEnv), ".perplexity", "computer", "runtime", "prod")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, r := range records {
		_, _ = fmt.Fprintf(&b, "{\"pane\":%q,\"folder\":%q,\"task\":%q}\n", r.Pane, r.Folder, r.Task)
	}
	if err := os.WriteFile(filepath.Join(dir, "panes.jsonl"), []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestNativeSessionComesFromThisLaunchOnly(t *testing.T) {
	p, _ := fakePlugin(t, firstID)
	workspace := t.TempDir()
	ctx := context.Background()
	resolve := func(session, launch string) string {
		id, _, err := p.ResolveNativeSessionID(ctx, ports.NativeSessionResolveConfig{SessionID: domain.SessionID(session), LaunchID: launch})
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	if id := resolve("app-1", "l1"); id != "" {
		t.Fatalf("resolved %q before Perplexity recorded anything", id)
	}
	writePanes(t,
		paneRecord{"custom:ao:app-1:l1", workspace, firstID},
		paneRecord{"custom:ao:app-10:l9", workspace, secondID},
		paneRecord{"tmux:%4", workspace, secondID},
	)
	if id := resolve("app-1", "l1"); id != firstID {
		t.Fatalf("resolved %q, want this launch's session", id)
	}
	if id := resolve("app-1", "l2"); id != "" {
		t.Fatalf("a new launch resolved the earlier session %q", id)
	}

	argv, ok, err := p.GetRestoreCommand(ctx, ports.RestoreConfig{Session: ports.SessionRef{ID: "app-1", WorkspacePath: workspace}})
	if err != nil || !ok || !slices.Equal(argv[1:], []string{"computer", "--resume", firstID}) {
		t.Fatalf("restore = %q, %v, %v", argv, ok, err)
	}
	if _, ok, err := p.GetRestoreCommand(ctx, ports.RestoreConfig{Session: ports.SessionRef{ID: "app-1", WorkspacePath: t.TempDir()}}); ok || err != nil {
		t.Fatalf("restored a same-named session of another folder: %v, %v", ok, err)
	}
}

func TestRestoreDistinguishesAMissingSessionFromAFailure(t *testing.T) {
	p, _ := fakePlugin(t, firstID)
	ref := ports.SessionRef{ID: "app-1", Metadata: map[string]string{ports.MetadataKeyAgentSessionID: secondID}}
	if _, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{Session: ref}); ok || err != nil {
		t.Fatalf("missing session: ok=%v err=%v, want a fresh launch", ok, err)
	}
	if _, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{Session: ref, Env: map[string]string{homeEnv: "offline"}}); ok || err == nil {
		t.Fatalf("outage: ok=%v err=%v, want an error that keeps the history", ok, err)
	}
}

func TestNativeConversationIDBridgesBothInterfaces(t *testing.T) {
	p := New()
	dataDir := t.TempDir()
	t.Setenv("AO_DATA_DIR", dataDir)
	stateDir := filepath.Join(dataDir, "chat-bridge", "perplexity")
	if err := bridgestate.PrepareNativeSession(stateDir, firstID, t.TempDir()); err != nil {
		t.Fatal(err)
	}
	ref := ports.SessionRef{ID: "ao-session", WorkspacePath: t.TempDir(), Metadata: map[string]string{
		ports.MetadataKeyAgentSessionID: firstID,
	}}
	for _, tc := range []struct {
		name       string
		mode       domain.SessionMode
		providerID string
		want       string
	}{
		{name: "chat to terminal", mode: domain.SessionModeChat, providerID: firstID, want: firstID},
		{name: "terminal to chat", mode: domain.SessionModeTUI, providerID: "ignored-provider-id", want: firstID},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok, err := p.NativeConversationID(context.Background(), ref, tc.mode, tc.providerID)
			if err != nil || !ok || got != tc.want {
				t.Fatalf("identity = %q, %v, %v; want %q", got, ok, err, tc.want)
			}
		})
	}
	if _, ok, err := p.NativeConversationID(context.Background(), ref, domain.SessionModeChat, "missing-bridge-id"); err != nil || ok {
		t.Fatalf("missing Chat identity = %v, %v; want unavailable", ok, err)
	}
	if err := bridgestate.PrepareNativeSession(stateDir, "../../outside", t.TempDir()); err == nil {
		t.Fatal("path-like native identity was accepted")
	}
	ref.Metadata[ports.MetadataKeyAgentSessionID] = " "
	if _, ok, err := p.NativeConversationID(context.Background(), ref, domain.SessionModeTUI, firstID); err != nil || ok {
		t.Fatalf("missing Terminal identity = %v, %v; want unavailable", ok, err)
	}
}

func TestPrepareTerminalHandoffCreatesChatResumeState(t *testing.T) {
	p := New()
	dataDir, workspace := t.TempDir(), t.TempDir()
	ref := ports.SessionRef{ID: "ao-session", WorkspacePath: workspace}
	ref.Metadata = map[string]string{metadataKeyLatestUserPrompt: "marker from terminal", metadataKeyLatestAssistantUpdate: "terminal answer", metadataKeySessionModel: "model-one", metadataKeySessionEffort: "high"}
	if err := p.PrepareInterfaceHandoffStorage(context.Background(), ref, domain.SessionModeTUI, domain.SessionModeChat, firstID,
		map[string]string{"AO_DATA_DIR": dataDir}); err != nil {
		t.Fatal(err)
	}
	stateDir := filepath.Join(dataDir, "chat-bridge", "perplexity")
	id, ok, err := bridgestate.NativeSessionID(stateDir, firstID)
	if err != nil || !ok || id != firstID {
		t.Fatalf("prepared Chat native identity = %q, %v, %v", id, ok, err)
	}
	sessionDir, ok := bridgestate.SessionDir(stateDir, firstID)
	if !ok {
		t.Fatal("native session ID was rejected")
	}
	data, err := os.ReadFile(filepath.Join(sessionDir, "session.json"))
	var state struct {
		Cwd          string `json:"cwd"`
		NativeModel  string `json:"nativeModel"`
		NativeEffort string `json:"nativeEffort"`
		Transcript   []struct {
			Role string `json:"role"`
			Text string `json:"text"`
		} `json:"transcript"`
	}
	if err != nil || json.Unmarshal(data, &state) != nil || state.Cwd != workspace || state.NativeModel != "model-one" || state.NativeEffort != "high" || len(state.Transcript) != 2 || state.Transcript[0].Text != "marker from terminal" {
		t.Fatalf("prepared Chat state = %+v, err=%v", state, err)
	}
}

func TestPrepareTerminalHandoffRejectsMissingReplayCheckpoint(t *testing.T) {
	p := New()
	dataDir := t.TempDir()
	err := p.PrepareInterfaceHandoffStorage(context.Background(), ports.SessionRef{
		ID: "ao-session", WorkspacePath: t.TempDir(),
	}, domain.SessionModeTUI, domain.SessionModeChat, firstID, map[string]string{"AO_DATA_DIR": dataDir})
	if err == nil || !strings.Contains(err.Error(), "no settled Terminal checkpoint") {
		t.Fatalf("missing checkpoint error = %v, want explicit history limitation", err)
	}
}

func cloneSavedChatCheckpoint(t *testing.T, p *Plugin, dataDir, workspace string) bridgestate.NativeSessionState {
	t.Helper()
	stateDir := filepath.Join(dataDir, "chat-bridge", "perplexity")
	bridgeID := "019fc430-1234-7abc-8def-0123456789ab"
	initial := bridgestate.NativeSessionState{
		ID: bridgeID, Cwd: workspace, NativeID: firstID, NativeModel: "model-one", NativeEffort: "high",
		Transcript: []bridgestate.TranscriptRow{{Role: "user", Text: "saved marker"}, {Role: "agent", Text: "chat answer"}},
	}
	if err := bridgestate.PrepareSessionState(stateDir, initial); err != nil {
		t.Fatal(err)
	}
	chatRef := ports.SessionRef{ID: "ao-session", WorkspacePath: workspace, Metadata: map[string]string{metadataKeyProviderConversationID: bridgeID}}
	if err := p.PrepareInterfaceHandoffStorage(context.Background(), chatRef, domain.SessionModeChat, domain.SessionModeTUI, firstID, map[string]string{"AO_DATA_DIR": dataDir}); err != nil {
		t.Fatal(err)
	}
	return initial
}

func readNativeState(t *testing.T, stateDir, id string) bridgestate.NativeSessionState {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(mustSessionDir(t, stateDir, id), "session.json"))
	if err != nil {
		t.Fatal(err)
	}
	var state bridgestate.NativeSessionState
	if err := json.Unmarshal(data, &state); err != nil {
		t.Fatal(err)
	}
	return state
}

func TestTerminalHandoffKeepsResumedModelFromCheckpoint(t *testing.T) {
	p := New()
	dataDir, workspace := t.TempDir(), t.TempDir()
	stateDir := filepath.Join(dataDir, "chat-bridge", "perplexity")
	initial := cloneSavedChatCheckpoint(t, p, dataDir, workspace)
	returnRef := ports.SessionRef{ID: "ao-session", WorkspacePath: workspace, Metadata: map[string]string{
		metadataKeySessionModel: "model-two", metadataKeySessionEffort: "low",
	}}
	if err := p.PrepareInterfaceHandoffStorage(context.Background(), returnRef, domain.SessionModeTUI, domain.SessionModeChat, firstID, map[string]string{"AO_DATA_DIR": dataDir}); err != nil {
		t.Fatalf("return without Terminal work = %v", err)
	}
	got := readNativeState(t, stateDir, firstID)
	if got.NativeModel != "model-one" || got.NativeEffort != "high" || got.Cwd != workspace || !slices.Equal(got.Transcript, initial.Transcript) {
		t.Fatalf("reused checkpoint = %+v, want transcript %+v with the resumed model-one/high", got, initial.Transcript)
	}
}

func TestTerminalHandoffAppendsTerminalTurnToClonedCheckpoint(t *testing.T) {
	p := New()
	dataDir, workspace := t.TempDir(), t.TempDir()
	stateDir := filepath.Join(dataDir, "chat-bridge", "perplexity")
	initial := cloneSavedChatCheckpoint(t, p, dataDir, workspace)
	returnRef := ports.SessionRef{ID: "ao-session", WorkspacePath: workspace, Metadata: map[string]string{
		metadataKeyLatestUserPrompt: "marker from terminal", metadataKeyLatestAssistantUpdate: "terminal answer",
		metadataKeySessionModel: "model-two", metadataKeySessionEffort: "low",
	}}
	if err := p.PrepareInterfaceHandoffStorage(context.Background(), returnRef, domain.SessionModeTUI, domain.SessionModeChat, firstID, map[string]string{"AO_DATA_DIR": dataDir}); err != nil {
		t.Fatal(err)
	}
	got := readNativeState(t, stateDir, firstID)
	want := append(slices.Clone(initial.Transcript),
		bridgestate.TranscriptRow{Role: "user", Text: "marker from terminal"},
		bridgestate.TranscriptRow{Role: "agent", Text: "terminal answer"})
	if got.NativeModel != "model-one" || got.NativeEffort != "high" || !slices.Equal(got.Transcript, want) {
		t.Fatalf("updated checkpoint = %+v, want transcript %+v with the resumed model-one/high", got, want)
	}
}

func TestTerminalHandoffReplaysEveryTranscriptTurn(t *testing.T) {
	p := New()
	dataDir, workspace, home := t.TempDir(), t.TempDir(), t.TempDir()
	stateDir := filepath.Join(dataDir, "chat-bridge", "perplexity")
	writeTerminalTranscript(t, home, firstID, [][2]string{
		{"run the tests", "they pass"},
		{"run the tests", "they pass"},
		{"and the linter", "it is clean"},
	})
	ref := ports.SessionRef{ID: "ao-session", WorkspacePath: workspace, Metadata: map[string]string{
		metadataKeyLatestUserPrompt: "and the linter", metadataKeyLatestAssistantUpdate: "it is clean",
	}}
	env := map[string]string{"AO_DATA_DIR": dataDir, homeEnv: home}
	if err := p.PrepareInterfaceHandoffStorage(context.Background(), ref, domain.SessionModeTUI, domain.SessionModeChat, firstID, env); err != nil {
		t.Fatal(err)
	}
	got := readNativeState(t, stateDir, firstID)
	want := []bridgestate.TranscriptRow{
		{Role: "user", Text: "run the tests", ID: "turn-1"},
		{Role: "agent", Text: "they pass", ID: "answer-1"},
		{Role: "user", Text: "run the tests", ID: "turn-2"},
		{Role: "agent", Text: "they pass", ID: "answer-2"},
		{Role: "user", Text: "and the linter", ID: "turn-3"},
		{Role: "agent", Text: "it is clean", ID: "answer-3"},
	}
	if !slices.Equal(got.Transcript, want) {
		t.Fatalf("replayed transcript = %+v, want %+v", got.Transcript, want)
	}
}

func writeTerminalTranscript(t *testing.T, home, sessionID string, turns [][2]string) {
	t.Helper()
	dir := filepath.Join(home, ".perplexity", "computer", "runtime", "prod", "transcripts")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	lines := make([]string, 0, len(turns)*2)
	for i, turn := range turns {
		at := fmt.Sprintf("2026-01-02T03:%02d:00Z", i)
		lines = append(lines,
			fmt.Sprintf(`{"ts":%q,"item":{"id":"turn-%d","kind":"user_message","text":%q,"created_at":%q}}`, at, i+1, turn[0], at),
			fmt.Sprintf(`{"ts":%q,"item":{"id":"answer-%d","kind":"answer_markdown","markdown":%q}}`, at, i+1, turn[1]))
	}
	if err := os.WriteFile(filepath.Join(dir, sessionID+".jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func longTerminalTurns(prefix string, count int) [][2]string {
	turns := make([][2]string, count)
	for i := range turns {
		turns[i] = [2]string{fmt.Sprintf("%s prompt %d", prefix, i), fmt.Sprintf("%s answer %d %s", prefix, i, strings.Repeat("x", 64<<10))}
	}
	return turns
}

func TestTerminalHandoffKeepsTurnsBeyondThePollingTail(t *testing.T) {
	p := New()
	dataDir, workspace, home := t.TempDir(), t.TempDir(), t.TempDir()
	turns := longTerminalTurns("long", 24)
	writeTerminalTranscript(t, home, firstID, turns)
	path := filepath.Join(home, ".perplexity", "computer", "runtime", "prod", "transcripts", firstID+".jsonl")
	if polled := readMessages(path); len(polled) == 0 || len(polled) >= len(turns)*2 {
		t.Fatalf("polling read %d messages, want only the newest of %d", len(polled), len(turns)*2)
	}
	ref := ports.SessionRef{ID: "ao-session", WorkspacePath: workspace}
	env := map[string]string{"AO_DATA_DIR": dataDir, homeEnv: home}
	if err := p.PrepareInterfaceHandoffStorage(context.Background(), ref, domain.SessionModeTUI, domain.SessionModeChat, firstID, env); err != nil {
		t.Fatal(err)
	}
	got := readNativeState(t, filepath.Join(dataDir, "chat-bridge", "perplexity"), firstID).Transcript
	if len(got) != len(turns)*2 {
		t.Fatalf("Chat got %d rows, want %d", len(got), len(turns)*2)
	}
	for i, turn := range turns {
		if got[i*2].Text != turn[0] || got[i*2+1].Text != turn[1] {
			t.Fatalf("turn %d = %.40q, %.40q", i, got[i*2].Text, got[i*2+1].Text)
		}
	}
}

func TestTerminalHandoffUsesTheModelTheSessionWasLaunchedWith(t *testing.T) {
	for _, launched := range []ports.AgentConfig{{Model: "model-one", Effort: "high"}, {}} {
		p, _ := fakePlugin(t, firstID)
		dataDir, workspace, home := t.TempDir(), t.TempDir(), t.TempDir()
		env := map[string]string{"AO_DATA_DIR": dataDir, homeEnv: home}
		if _, err := p.GetLaunchCommand(context.Background(), ports.LaunchConfig{SessionID: "ao-session", DataDir: dataDir, WorkspacePath: workspace, Env: env, Config: launched}); err != nil {
			t.Fatal(err)
		}
		restored := ports.SessionRef{ID: "ao-session", WorkspacePath: workspace, Metadata: map[string]string{
			ports.MetadataKeyAgentSessionID: firstID, metadataKeySessionModel: "model-two", metadataKeySessionEffort: "low",
		}}
		if _, ok, err := p.GetRestoreCommand(context.Background(), ports.RestoreConfig{Session: restored, DataDir: dataDir, Env: env, Config: ports.AgentConfig{Model: "model-two", Effort: "low"}}); err != nil || !ok {
			t.Fatalf("restore = %v, %v", ok, err)
		}
		writeTerminalTranscript(t, home, firstID, [][2]string{{"run the tests", "they pass"}})
		if err := p.PrepareInterfaceHandoffStorage(context.Background(), restored, domain.SessionModeTUI, domain.SessionModeChat, firstID, env); err != nil {
			t.Fatal(err)
		}
		got := readNativeState(t, filepath.Join(dataDir, "chat-bridge", "perplexity"), firstID)
		if got.NativeModel != launched.Model || got.NativeEffort != launched.Effort {
			t.Fatalf("Chat was told %q/%q is running, want the launched %q/%q", got.NativeModel, got.NativeEffort, launched.Model, launched.Effort)
		}
	}
}

func TestTerminalHandoffRejectsSavedCheckpointFromAnotherWorkspace(t *testing.T) {
	p := New()
	dataDir, workspace := t.TempDir(), t.TempDir()
	cloneSavedChatCheckpoint(t, p, dataDir, workspace)
	err := p.PrepareInterfaceHandoffStorage(context.Background(), ports.SessionRef{
		ID: "ao-session", WorkspacePath: t.TempDir(),
	}, domain.SessionModeTUI, domain.SessionModeChat, firstID, map[string]string{"AO_DATA_DIR": dataDir})
	if err == nil || !strings.Contains(err.Error(), "no settled Terminal checkpoint") {
		t.Fatalf("mismatched workspace error = %v, want explicit history limitation", err)
	}
}

func TestChatHandoffCopiesBridgeStateForSourceRecovery(t *testing.T) {
	p := New()
	dataDir, workspace := t.TempDir(), t.TempDir()
	stateDir := filepath.Join(dataDir, "chat-bridge", "perplexity")
	bridgeID := "019fc430-1234-7abc-8def-0123456789ab"
	state := bridgestate.NativeSessionState{ID: bridgeID, Cwd: workspace, NativeID: firstID, NativeModel: "model-one", NativeEffort: "high", Transcript: []bridgestate.TranscriptRow{{Role: "user", Text: "saved marker"}}}
	if err := bridgestate.PrepareSessionState(stateDir, state); err != nil {
		t.Fatal(err)
	}
	ref := ports.SessionRef{ID: "ao-session", WorkspacePath: workspace, Metadata: map[string]string{metadataKeyProviderConversationID: bridgeID}}
	if err := p.PrepareInterfaceHandoffStorage(context.Background(), ref, domain.SessionModeChat, domain.SessionModeTUI, firstID, map[string]string{"AO_DATA_DIR": dataDir}); err != nil {
		t.Fatal(err)
	}
	id, ok, err := bridgestate.NativeSessionID(stateDir, firstID)
	if err != nil || !ok || id != firstID {
		t.Fatalf("recovery identity = %q, %v, %v", id, ok, err)
	}
	data, err := os.ReadFile(filepath.Join(mustSessionDir(t, stateDir, firstID), "session.json"))
	var copied struct {
		NativeModel string `json:"nativeModel"`
		Transcript  []struct {
			Text string `json:"text"`
		} `json:"transcript"`
	}
	if err != nil || json.Unmarshal(data, &copied) != nil || copied.NativeModel != "model-one" || len(copied.Transcript) != 1 || copied.Transcript[0].Text != "saved marker" {
		t.Fatalf("recovery checkpoint = %+v, err=%v", copied, err)
	}
}

func TestNativeConversationIDUsesResolvedDataDir(t *testing.T) {
	p := New()
	dataDir, workspace := t.TempDir(), t.TempDir()
	bridgeID := "019fc430-1234-7abc-8def-0123456789ab"
	state := bridgestate.NativeSessionState{ID: bridgeID, Cwd: workspace, NativeID: firstID}
	if err := bridgestate.PrepareSessionState(filepath.Join(dataDir, "chat-bridge", "perplexity"), state); err != nil {
		t.Fatal(err)
	}
	id, ok, err := p.NativeConversationID(context.Background(), ports.SessionRef{
		ID: "ao-session", WorkspacePath: workspace,
		Metadata: map[string]string{metadataKeyDataDir: dataDir},
	}, domain.SessionModeChat, bridgeID)
	if err != nil || !ok || id != firstID {
		t.Fatalf("resolved native conversation = %q, %v, %v", id, ok, err)
	}
}

func TestNativeConversationIDReadsLegacyBridgeBinding(t *testing.T) {
	p := New()
	dataDir, workspace := t.TempDir(), t.TempDir()
	bridgeID := "019fc430-1234-7abc-8def-0123456789ab"
	legacyDir := filepath.Join(dataDir, "chat-bridge", "perplexity", "sessions", bridgeID)
	if err := os.MkdirAll(legacyDir, 0o700); err != nil {
		t.Fatal(err)
	}
	state, err := json.Marshal(bridgestate.NativeSessionState{ID: bridgeID, Cwd: workspace, NativeID: firstID})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(legacyDir, "session.json"), state, 0o600); err != nil {
		t.Fatal(err)
	}
	id, ok, err := p.NativeConversationID(context.Background(), ports.SessionRef{
		ID: "ao-session", WorkspacePath: workspace,
		Metadata: map[string]string{metadataKeyDataDir: dataDir},
	}, domain.SessionModeChat, bridgeID)
	if err != nil || !ok || id != firstID {
		t.Fatalf("legacy native conversation = %q, %v, %v", id, ok, err)
	}
}

func mustSessionDir(t *testing.T, stateDir, id string) string {
	t.Helper()
	dir, ok := bridgestate.SessionDir(stateDir, id)
	if !ok {
		t.Fatal("session ID was rejected")
	}
	return dir
}

func TestChatStateDirUsesCanonicalDefault(t *testing.T) {
	t.Setenv("AO_DATA_DIR", "")
	home := t.TempDir()
	t.Setenv("USERPROFILE", home)
	t.Setenv("HOME", home)
	got, err := chatStateDir(nil)
	want := filepath.Join(home, ".ao", "data", "chat-bridge", "perplexity")
	if err != nil || got != want {
		t.Fatalf("Chat state dir = %q, %v; want %q", got, err, want)
	}
}

func TestTerminateStopsTheNativeSession(t *testing.T) {
	p, dir := fakePlugin(t, firstID)
	stop := func(id string) error {
		return p.TerminateNativeSession(context.Background(), ports.SessionRef{Metadata: map[string]string{ports.MetadataKeyAgentSessionID: id}})
	}
	if err := stop(firstID); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(calls(t, dir), "computer session stop "+firstID+" --yes --json") {
		t.Fatalf("calls = %s", calls(t, dir))
	}
	if err := stop(secondID); err != nil {
		t.Fatalf("a deleted session blocked the kill: %v", err)
	}
	t.Setenv(homeEnv, "refused")
	if err := stop(firstID); err == nil {
		t.Fatal("a refused stop was reported as success")
	}
	t.Setenv(homeEnv, "offline")
	if err := stop(firstID); err != nil {
		t.Fatalf("being offline blocked the kill: %v", err)
	}
	if err := StopSession(context.Background(), p.resolvedBinary, firstID, ""); err == nil {
		t.Fatal("Chat was told an unreached session stopped")
	}
	p.resolvedBinary = filepath.Join(dir, "uninstalled")
	if err := stop(firstID); err != nil {
		t.Fatalf("an uninstalled CLI blocked the kill: %v", err)
	}
}

func TestLaunchEnvironmentKeepsUserSwitches(t *testing.T) {
	env := map[string]string{disableEnv: "telemetry,OPENER"}
	New().AugmentRuntimeLaunchEnv(env, "", "app-1", "l1")
	if env[paneEnv] != "ao:app-1:l1" || env[disableEnv] != "telemetry,OPENER,update-check" {
		t.Fatalf("env = %v", env)
	}
}

func TestAuthStatus(t *testing.T) {
	t.Setenv("LC_ALL", "de_DE.UTF-8")
	p, dir := fakePlugin(t, "")
	status, identity, _, err := p.AuthStatusWithDiagnostics(context.Background())
	if err != nil || status != ports.AgentAuthStatusAuthorized || identity.Email != "dev@example.test" || identity.Plan != "pro" || identity.Usage != "This seat: 1.00 credit used of 5.00 credits · Organization pool: 0.00 credits used" {
		t.Fatalf("signed in: %v %+v %v", status, identity, err)
	}
	if details := identity.UsageDetails; details == nil || details.Seat == nil || *details.Seat != (domain.AgentCreditAllowance{Used: 1, Total: 5}) || details.Pool == nil {
		t.Fatalf("usage details = %+v", details)
	}
	if err := os.WriteFile(filepath.Join(dir, "usage-fails"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if status, identity, _, err := p.AuthStatusWithDiagnostics(context.Background()); err != nil || status != ports.AgentAuthStatusAuthorized || identity.Usage != "" || identity.UsageDetails != nil {
		t.Fatalf("a failed usage read changed the sign-in: %v %+v %v", status, identity, err)
	}
	if err := os.Rename(filepath.Join(dir, "usage-fails"), filepath.Join(dir, "usage-hangs")); err != nil {
		t.Fatal(err)
	}
	hangCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if status, identity, _, err := p.AuthStatusWithDiagnostics(hangCtx); err != nil || status != ports.AgentAuthStatusAuthorized || identity.Usage != "" || identity.UsageDetails != nil {
		t.Fatalf("a hung usage read changed the sign-in: %v %+v %v", status, identity, err)
	}
	for hung, want := range map[string]string{
		"computer usage --json":            "This seat: 1.00 credit used of 5.00 credits · Organization pool: 0.00 credits used",
		"computer usage --non-interactive": "",
	} {
		if err := os.WriteFile(filepath.Join(dir, "usage-hangs"), []byte(hung), 0o600); err != nil {
			t.Fatal(err)
		}
		hangCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if status, identity, _, err := p.AuthStatusWithDiagnostics(hangCtx); err != nil || status != ports.AgentAuthStatusAuthorized || identity.Usage != want || identity.UsageDetails != nil {
			t.Fatalf("%s hung: %v %+v %v, want usage %q", hung, status, identity, err, want)
		}
	}
	if err := os.Remove(filepath.Join(dir, "usage-hangs")); err != nil {
		t.Fatal(err)
	}
	usageReads := strings.Count(calls(t, dir), "computer usage")
	if status, err := p.AuthStatus(context.Background()); err != nil || status != ports.AgentAuthStatusAuthorized {
		t.Fatalf("status only: %v %v", status, err)
	}
	if got := strings.Count(calls(t, dir), "computer usage"); got != usageReads {
		t.Fatalf("AuthStatus read usage %d times, want 0", got-usageReads)
	}
	folder, err := json.Marshal(dir)
	if err != nil {
		t.Fatal(err)
	}
	missing, err := json.Marshal(filepath.Join(dir, "deleted"))
	if err != nil {
		t.Fatal(err)
	}
	for state, want := range map[string]string{
		`{"state":"offline"}`: "perplexity_not_connected",
		`{"state":"offline","workspace":` + string(folder) + `}`:    "perplexity_not_connected",
		`{"state":"offline","workspace":` + string(missing) + `}`:   "perplexity_not_connected perplexity_folder_missing",
		`{"state":"connected","workspace":` + string(missing) + `}`: "perplexity_connected",
		`{"state":"connected"}`:                                     "perplexity_connected",
		`{"state":"connecting"}`:                                    "",
		"broken":                                                    "",
	} {
		if err := os.WriteFile(filepath.Join(dir, "device-state"), []byte(state), 0o600); err != nil {
			t.Fatal(err)
		}
		_, _, steps, _ := p.AuthStatusWithDiagnostics(context.Background())
		var codes []string
		for _, step := range steps {
			if step.Method == "perplexity device status" {
				codes = append(codes, step.Code)
			}
		}
		if got := strings.Join(codes, " "); got != want {
			t.Errorf("device %s reported %q, want %q", state, got, want)
		}
	}
	for home, want := range map[string]ports.AgentAuthStatus{"signed-out": ports.AgentAuthStatusUnauthorized, "offline": ports.AgentAuthStatusUnknown} {
		t.Setenv(homeEnv, home)
		if status, err := p.AuthStatus(context.Background()); err != nil || status != want {
			t.Errorf("%s: %v, %v; want %v", home, status, err, want)
		}
	}
}
