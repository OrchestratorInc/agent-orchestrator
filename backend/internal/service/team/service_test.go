package team

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

type projectFixture struct{ path string }

func (p projectFixture) Get(context.Context, domain.ProjectID) (projectsvc.GetResult, error) {
	return projectsvc.GetResult{Status: "ok", Project: &projectsvc.Project{Path: p.path}}, nil
}
func (p projectFixture) List(context.Context) ([]projectsvc.Summary, error) { return nil, nil }

func TestTeamPythonStatusUsesEmbeddedRuntime(t *testing.T) {
	python, err := pythonCommand()
	if err != nil {
		t.Skip(err)
	}
	probe := exec.Command(python, "-c", "import sys; assert sys.version_info >= (3,11)")
	if err := probe.Run(); err != nil {
		t.Skip("Python 3.11+ is required for team integration")
	}
	root := t.TempDir()
	service := New(filepath.Join(root, "data"), projectFixture{root}, nil, slog.Default())
	result, err := service.Execute(context.Background(), "project", Request{Operation: "status"})
	if err != nil {
		t.Fatal(err)
	}
	var state struct {
		Enabled bool  `json:"enabled"`
		Agents  []any `json:"agents"`
	}
	if err := json.Unmarshal(result, &state); err != nil {
		t.Fatal(err)
	}
	if state.Enabled || len(state.Agents) != 0 {
		t.Fatalf("unexpected initial state: %s", result)
	}
	if _, err := os.Stat(filepath.Join(root, "data", "teams", "project", "team.sqlite3")); !os.IsNotExist(err) {
		t.Fatal("read-only status initialized an unconfigured team")
	}
}

func TestTeamRejectsInternalOperationsAndInvalidProjectPaths(t *testing.T) {
	service := New(t.TempDir(), projectFixture{t.TempDir()}, nil, slog.Default())
	for _, operation := range []string{"attach", "resolve", "dispatch", "launch-result"} {
		if _, err := service.Execute(context.Background(), "project", Request{Operation: operation}); err == nil {
			t.Fatalf("public action accepted %q", operation)
		}
	}
	for _, id := range []string{"../outside", "project/other", "..", ""} {
		if _, err := service.statePath(domain.ProjectID(id)); err == nil {
			t.Fatalf("accepted project path %q", id)
		}
	}
}

func TestEmbeddedRuntimeHasNoMachineSpecificPaths(t *testing.T) {
	data, err := runtimeFiles.ReadFile("python/aoteam/runtime.py")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), `C:\Users\`) {
		t.Fatal("runtime contains a machine-specific path")
	}
}

type sessionFixture struct {
	project domain.ProjectID
	path    string
}

func (s sessionFixture) GetRecord(_ context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	return domain.SessionRecord{ID: id, ProjectID: s.project, Metadata: domain.SessionMetadata{WorkspacePath: s.path}}, nil
}

// fenceSessionFixture serves one mutable session record so hook-fence tests
// can rotate the committed launch generation between calls.
type fenceSessionFixture struct {
	sessionFixture
	mu       sync.Mutex
	mode     domain.SessionMode
	launchID string
}

func (f *fenceSessionFixture) setMode(mode domain.SessionMode) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.mode = mode
}

func (f *fenceSessionFixture) setLaunchID(launchID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.launchID = launchID
}

func (f *fenceSessionFixture) GetRecord(_ context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return domain.SessionRecord{ID: id, ProjectID: f.project, Mode: f.mode,
		Metadata: domain.SessionMetadata{WorkspacePath: f.path, RuntimeLaunchID: f.launchID}}, nil
}

func (s sessionFixture) Get(context.Context, domain.SessionID) (domain.Session, error) {
	return domain.Session{}, fmt.Errorf("unused session lookup")
}

func (s sessionFixture) Spawn(context.Context, ports.SpawnConfig) (domain.Session, int, int, error) {
	return domain.Session{}, 0, 0, fmt.Errorf("unused session spawn")
}

func (s sessionFixture) Send(context.Context, domain.SessionID, string, *ports.SpawnAttachment) error {
	return fmt.Errorf("unused session send")
}

func (s sessionFixture) ExitAgent(context.Context, domain.SessionID) (sessionsvc.ExitAgentOutcome, error) {
	return sessionsvc.ExitAgentOutcome{}, fmt.Errorf("unused agent exit")
}

func (s sessionFixture) ResumeAgent(context.Context, domain.SessionID) (sessionsvc.ResumeAgentOutcome, error) {
	return sessionsvc.ResumeAgentOutcome{}, fmt.Errorf("unused agent resume")
}

// TestTeamSupervisionModesThroughDaemonAPI drives both supervision modes
// through the same service entrypoint the daemon controller and CLI use,
// with the embedded Python runtime and per-agent sessions.
func TestTeamSupervisionModesThroughDaemonAPI(t *testing.T) {
	python, err := pythonCommand()
	if err != nil {
		t.Skip(err)
	}
	for _, probe := range []string{
		"import sys; assert sys.version_info >= (3,11)",
		"import os, sys; sys.path.insert(0, os.environ.get('AO_DATASHARD_SOURCE') or os.environ['AO_LLMWIKI_SOURCE']); import datashard",
	} {
		if err := exec.Command(python, "-c", probe).Run(); err != nil {
			t.Skip("Python 3.11+ with datashard is required for team integration")
		}
	}
	root := t.TempDir()
	project := domain.ProjectID("project")
	fixture := projectFixture{filepath.Join(root, "proj")}
	if err := os.MkdirAll(fixture.path, 0o755); err != nil {
		t.Fatal(err)
	}
	service := New(filepath.Join(root, "data"), fixture, sessionFixture{project, fixture.path}, slog.Default())
	ctx := context.Background()
	act := func(session, operation string, arguments map[string]any) map[string]any {
		t.Helper()
		encoded, err := json.Marshal(arguments)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := service.Execute(ctx, project, Request{Operation: operation, SessionID: session, Arguments: encoded})
		if err != nil {
			t.Fatalf("%s %s: %v", operation, session, err)
		}
		var result map[string]any
		if err := json.Unmarshal(raw, &result); err != nil {
			t.Fatal(err)
		}
		return result
	}
	act("", "enable", map[string]any{"memory_root": filepath.Join(root, "memory")})
	for _, spec := range [][3]string{
		{"orch", "orchestrator", ""},
		{"chief", "chief", "orch"},
		{"worker", "worker", "chief"},
		{"direct", "worker", "orch"},
	} {
		agent, role, parent := spec[0], spec[1], spec[2]
		args := map[string]any{"agent": agent, "role": role}
		if parent != "" {
			args["parent"] = parent
		}
		act("", "agent-add", args)
		if _, err := service.call(ctx, project, "", "attach", map[string]any{"agent": agent, "session_id": "session-" + agent}); err != nil {
			t.Fatal(err)
		}
	}
	created := act("session-orch", "mission-create", map[string]any{
		"mission": "direct", "supervisor": "orch", "objective": "Work", "criteria": "Verify", "workers": []string{"direct"},
	})
	if created["supervisor"] != "orch" || created["orchestrator"] != "orch" {
		t.Fatalf("direct mission=%v", created)
	}
	act("session-orch", "task-assign", map[string]any{"task": "direct-task", "mission": "direct", "worker": "direct", "objective": "Work"})
	act("session-direct", "submit", map[string]any{"kind": "task", "record": "direct-task", "revision": 1, "result": "Done", "evidence": "Tests"})
	if _, err := service.Execute(ctx, project, Request{Operation: "review", SessionID: "session-chief",
		Arguments: json.RawMessage(`{"kind":"task","record":"direct-task","revision":2,"approve":true,"feedback":"Chief"}`)}); err == nil {
		t.Fatal("chief reviewed a directly supervised task")
	}
	act("session-orch", "review", map[string]any{"kind": "task", "record": "direct-task", "revision": 2, "approve": true, "feedback": "Verified"})
	act("session-orch", "submit", map[string]any{"kind": "mission", "record": "direct", "revision": 1, "result": "Integrated", "evidence": "Checks"})
	signed := act("session-orch", "review", map[string]any{"kind": "mission", "record": "direct", "revision": 2, "approve": true, "feedback": "Final signoff"})
	if signed["status"] != "approved" {
		t.Fatalf("direct mission status=%v", signed["status"])
	}
	legacy := act("session-orch", "mission-create", map[string]any{
		"mission": "led", "chief": "chief", "objective": "Work", "criteria": "Verify", "workers": []string{"worker"},
	})
	if legacy["supervisor"] != "chief" {
		t.Fatalf("legacy mission=%v", legacy)
	}
	act("session-chief", "task-assign", map[string]any{"task": "led-task", "mission": "led", "worker": "worker", "objective": "Work"})
	act("session-worker", "submit", map[string]any{"kind": "task", "record": "led-task", "revision": 1, "result": "Done", "evidence": "Tests"})
	act("session-chief", "review", map[string]any{"kind": "task", "record": "led-task", "revision": 2, "approve": true, "feedback": "Verified"})
	act("session-chief", "submit", map[string]any{"kind": "mission", "record": "led", "revision": 1, "result": "Integrated", "evidence": "Checks"})
	signed = act("session-orch", "review", map[string]any{"kind": "mission", "record": "led", "revision": 2, "approve": true, "feedback": "Final signoff"})
	if signed["status"] != "approved" {
		t.Fatalf("legacy mission status=%v", signed["status"])
	}
}

// dispatchNativeFixture records wake sends for controllable native sessions.
type dispatchNativeFixture struct {
	sessionFixture
	mu       sync.Mutex
	sessions map[domain.SessionID]domain.Session
	sends    []domain.SessionID
}

func (f *dispatchNativeFixture) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	session, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, fmt.Errorf("unknown session %s", id)
	}
	return session, nil
}

func (f *dispatchNativeFixture) Send(_ context.Context, id domain.SessionID, _ string, _ *ports.SpawnAttachment) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sends = append(f.sends, id)
	return nil
}

func (f *dispatchNativeFixture) sendCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.sends)
}

func (f *dispatchNativeFixture) setSession(session domain.Session) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sessions[session.ID] = session
}

// TestTeamDispatchWakesIdleSessionsOnce drives the dispatcher wake path for a
// Claude Chat worker with pending mail: exactly one wake while idle, fenced by
// the notify throttle against redelivery, and no wake once the session turns
// busy or terminates.
func TestTeamDispatchWakesIdleSessionsOnce(t *testing.T) {
	python, err := pythonCommand()
	if err != nil {
		t.Skip(err)
	}
	for _, probe := range []string{
		"import sys; assert sys.version_info >= (3,11)",
		"import os, sys; sys.path.insert(0, os.environ.get('AO_DATASHARD_SOURCE') or os.environ['AO_LLMWIKI_SOURCE']); import datashard",
	} {
		if err := exec.Command(python, "-c", probe).Run(); err != nil {
			t.Skip("Python 3.11+ with datashard is required for team integration")
		}
	}
	root := t.TempDir()
	project := domain.ProjectID("project")
	fixture := projectFixture{filepath.Join(root, "proj")}
	if err := os.MkdirAll(fixture.path, 0o755); err != nil {
		t.Fatal(err)
	}
	native := &dispatchNativeFixture{sessions: map[domain.SessionID]domain.Session{}}
	service := New(filepath.Join(root, "data"), fixture, native, slog.Default())
	ctx := context.Background()
	act := func(session, operation string, arguments map[string]any) {
		t.Helper()
		encoded, err := json.Marshal(arguments)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := service.Execute(ctx, project, Request{Operation: operation, SessionID: session, Arguments: encoded}); err != nil {
			t.Fatalf("%s %s: %v", operation, session, err)
		}
	}
	act("", "enable", map[string]any{"memory_root": filepath.Join(root, "memory")})
	act("", "agent-add", map[string]any{"agent": "orch", "role": "orchestrator"})
	act("", "agent-add", map[string]any{"agent": "chief", "role": "chief", "parent": "orch"})
	act("", "agent-add", map[string]any{"agent": "worker", "role": "worker", "parent": "chief", "provider": "claude-code", "mode": "chat"})
	for _, agent := range []string{"orch", "chief", "worker"} {
		if _, err := service.call(ctx, project, "", "attach", map[string]any{"agent": agent, "session_id": "session-" + agent}); err != nil {
			t.Fatal(err)
		}
	}
	// Every agent holds its unacknowledged "Team agent ready" mail, so the
	// worker's wake is due. Only the worker has a native session; the rest
	// are skipped without sends.
	native.setSession(domain.Session{ID: "session-worker", Activity: domain.Activity{State: domain.ActivityIdle}, ProvisionState: domain.SessionProvisionReady})
	if err := service.dispatchProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	if got := native.sendCount(); got != 1 {
		t.Fatalf("wake sends = %d, want exactly 1", got)
	}
	// Immediate redispatch must not deliver again: the wake receipt fences it.
	if err := service.dispatchProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	if got := native.sendCount(); got != 1 {
		t.Fatalf("wake sends after redispatch = %d, want still 1", got)
	}
	// A session that turned busy or terminated is never woken.
	native.setSession(domain.Session{ID: "session-worker", Activity: domain.Activity{State: domain.ActivityActive}, ProvisionState: domain.SessionProvisionReady})
	if err := service.dispatchProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	native.setSession(domain.Session{ID: "session-worker", IsTerminated: true, Activity: domain.Activity{State: domain.ActivityIdle}, ProvisionState: domain.SessionProvisionReady})
	if err := service.dispatchProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	if got := native.sendCount(); got != 1 {
		t.Fatalf("wake sends after busy/terminated = %d, want still 1", got)
	}
}

// TestTeamHookFencesStaleLaunches drives the mailbox-hook fence: a callback
// naming a replaced launch reads nothing and marks nothing, while the current
// launch and pre-fencing callers still deliver. Delivery marks are proven
// through acknowledge, which refuses mail the hook never delivered.
func TestTeamHookFencesStaleLaunches(t *testing.T) {
	python, err := pythonCommand()
	if err != nil {
		t.Skip(err)
	}
	for _, probe := range []string{
		"import sys; assert sys.version_info >= (3,11)",
		"import os, sys; sys.path.insert(0, os.environ.get('AO_DATASHARD_SOURCE') or os.environ['AO_LLMWIKI_SOURCE']); import datashard",
	} {
		if err := exec.Command(python, "-c", probe).Run(); err != nil {
			t.Skip("Python 3.11+ with datashard is required for team integration")
		}
	}
	root := t.TempDir()
	dataDir := filepath.Join(root, "data")
	project := domain.ProjectID("project")
	fixture := projectFixture{filepath.Join(root, "proj")}
	if err := os.MkdirAll(fixture.path, 0o755); err != nil {
		t.Fatal(err)
	}
	sessions := &fenceSessionFixture{sessionFixture: sessionFixture{project: project, path: fixture.path}}
	service := New(dataDir, fixture, sessions, slog.Default())
	ctx := context.Background()
	act := func(session, operation string, arguments map[string]any) map[string]any {
		t.Helper()
		encoded, err := json.Marshal(arguments)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := service.Execute(ctx, project, Request{Operation: operation, SessionID: session, Arguments: encoded})
		if err != nil {
			t.Fatalf("%s %s: %v", operation, session, err)
		}
		var out map[string]any
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	act("", "enable", map[string]any{"memory_root": filepath.Join(root, "memory")})
	act("", "agent-add", map[string]any{"agent": "orch", "role": "orchestrator"})
	act("", "agent-add", map[string]any{"agent": "chief", "role": "chief", "parent": "orch"})
	act("", "agent-add", map[string]any{"agent": "worker", "role": "worker", "parent": "chief", "provider": "claude-code", "mode": "tui"})
	if _, err := service.call(ctx, project, "", "attach", map[string]any{"agent": "worker", "session_id": "session-worker"}); err != nil {
		t.Fatal(err)
	}
	if _, err := service.call(ctx, project, "", "attach", map[string]any{"agent": "chief", "session_id": "session-chief"}); err != nil {
		t.Fatal(err)
	}
	writeBoot := func(boot string) {
		t.Helper()
		dir := filepath.Join(dataDir, "chat-hosts", "session-worker")
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		content, err := json.Marshal(map[string]any{
			"version": 1, "sessionId": "session-worker",
			"address": "127.0.0.1:1", "token": "test", "pid": 1,
			"startedAt": "2026-01-01T00:00:00Z", "bootId": boot,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "host.json"), content, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// hookCase sends one fresh mail, invokes the hook as described, and checks
	// both what the callback read and whether it marked the mail delivered.
	hookCase := func(name, mode domain.SessionMode, recorded, provided string, wantDelivered bool) {
		t.Helper()
		sessions.setMode(mode)
		sessions.setLaunchID(recorded)
		sent := act("session-chief", "send", map[string]any{"recipient": "worker", "subject": name, "body": "probe", "key": name})
		id, _ := sent["id"].(string)
		if id == "" {
			t.Fatalf("%s: send returned no id: %v", name, sent)
		}
		raw, err := service.Hook(ctx, "session-worker", "Stop", provided)
		if err != nil {
			t.Fatalf("%s: hook: %v", name, err)
		}
		var decoded map[string]any
		if err := json.Unmarshal(raw, &decoded); err != nil {
			t.Fatalf("%s: decode hook response: %v", name, err)
		}
		delivered := decoded["decision"] == "block"
		if delivered != wantDelivered {
			t.Fatalf("%s: hook read mail = %v, want %v (%s)", name, delivered, wantDelivered, raw)
		}
		_, err = service.call(ctx, project, "session-worker", "ack", map[string]any{"message": id})
		if wantDelivered && err != nil {
			t.Fatalf("%s: ack after delivery: %v", name, err)
		}
		if !wantDelivered && err == nil {
			t.Fatalf("%s: ack succeeded although the hook was dropped", name)
		}
	}
	hookCase("tui-current", domain.SessionModeTUI, "launch-live", "launch-live", true)
	hookCase("tui-stale", domain.SessionModeTUI, "launch-live", "launch-dead", false)
	hookCase("tui-legacy-hook", domain.SessionModeTUI, "launch-live", "", true)
	hookCase("tui-prelaunch-record", domain.SessionModeTUI, "", "launch-live", true)
	sessions.setMode(domain.SessionModeChat)
	writeBoot("boot-live")
	hookCase("chat-current", domain.SessionModeChat, "ignored", "boot-live", true)
	hookCase("chat-stale", domain.SessionModeChat, "ignored", "boot-dead", false)
	hookCase("chat-legacy-hook", domain.SessionModeChat, "ignored", "", true)
	if err := os.Remove(filepath.Join(dataDir, "chat-hosts", "session-worker", "host.json")); err != nil {
		t.Fatal(err)
	}
	hookCase("chat-no-descriptor", domain.SessionModeChat, "ignored", "boot-live", true)
}

func TestTeamSpawnConfigStartsThreadsWithTheirAsk(t *testing.T) {
	title, ask := "Explore report export", "Explore report export\nCheck the filters."
	thread := spawnConfig("project", nativeAgent{ID: "explore", Tier: "thread", Provider: "claude-code", RequestID: "team-x", Mode: "chat", Title: &title, Prompt: &ask})
	if thread.Prompt != ask || thread.DisplayName != title || thread.Kind != domain.KindWorker || thread.ClientRequestID != "team-x" {
		t.Fatalf("thread launch = %+v", thread)
	}
	worker := spawnConfig("project", nativeAgent{ID: "worker", Tier: "worker", Provider: "codex", RequestID: "team-y", Mode: "tui"})
	if worker.Prompt != teamLaunchPrompt || worker.DisplayName != "worker (worker)" {
		t.Fatalf("worker launch = %+v", worker)
	}
	orchestrator := spawnConfig("project", nativeAgent{ID: "orch", Tier: "orchestrator", RequestID: "team-z"})
	if orchestrator.Kind != domain.KindOrchestrator || orchestrator.ClientRequestID != "" {
		t.Fatalf("orchestrator launch = %+v", orchestrator)
	}
}

// TestTeamStartupBroadcastNoticesRunningAgentsWithoutWaking proves the daemon's
// startup context broadcast reaches each running agent's mailbox once per
// daemon run and never triggers a wake send, so restarts cannot reawaken idle
// or capped agents in a loop.
func TestTeamStartupBroadcastNoticesRunningAgentsWithoutWaking(t *testing.T) {
	python, err := pythonCommand()
	if err != nil {
		t.Skip(err)
	}
	for _, probe := range []string{
		"import sys; assert sys.version_info >= (3,11)",
		"import os, sys; sys.path.insert(0, os.environ.get('AO_DATASHARD_SOURCE') or os.environ['AO_LLMWIKI_SOURCE']); import datashard",
	} {
		if err := exec.Command(python, "-c", probe).Run(); err != nil {
			t.Skip("Python 3.11+ with datashard is required for team integration")
		}
	}
	root := t.TempDir()
	project := domain.ProjectID("project")
	fixture := projectFixture{filepath.Join(root, "proj")}
	if err := os.MkdirAll(fixture.path, 0o755); err != nil {
		t.Fatal(err)
	}
	native := &dispatchNativeFixture{sessionFixture: sessionFixture{project: project}, sessions: map[domain.SessionID]domain.Session{}}
	service := New(filepath.Join(root, "data"), fixture, native, slog.Default())
	ctx := context.Background()
	act := func(session, operation string, arguments map[string]any) json.RawMessage {
		t.Helper()
		encoded, err := json.Marshal(arguments)
		if err != nil {
			t.Fatal(err)
		}
		result, err := service.Execute(ctx, project, Request{Operation: operation, SessionID: session, Arguments: encoded})
		if err != nil {
			t.Fatalf("%s %s: %v", operation, session, err)
		}
		return result
	}
	act("", "enable", map[string]any{"memory_root": filepath.Join(root, "memory")})
	act("", "agent-add", map[string]any{"agent": "orch", "role": "orchestrator"})
	if _, err := service.call(ctx, project, "", "attach", map[string]any{"agent": "orch", "session_id": "session-orch"}); err != nil {
		t.Fatal(err)
	}
	native.setSession(domain.Session{ID: "session-orch", Activity: domain.Activity{State: domain.ActivityIdle}, ProvisionState: domain.SessionProvisionReady})
	// Clear the "Team agent ready" mail so only the broadcast is pending.
	var inbox []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(act("", "inbox", map[string]any{"agent": "orch"}), &inbox); err != nil {
		t.Fatal(err)
	}
	for _, message := range inbox {
		act("session-orch", "ack", map[string]any{"message": message.ID})
	}
	done := map[domain.ProjectID]bool{}
	service.broadcastStartup(ctx, project, done)
	service.broadcastStartup(ctx, project, done)
	var exported struct {
		Messages []struct {
			Subject        string  `json:"subject"`
			AcknowledgedAt *string `json:"acknowledged_at"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(act("", "export", map[string]any{}), &exported); err != nil {
		t.Fatal(err)
	}
	notices := 0
	for _, message := range exported.Messages {
		if message.Subject == "Team context updated" {
			notices++
		}
	}
	if notices != 1 {
		t.Fatalf("startup notices = %d, want exactly 1 per daemon run", notices)
	}
	for range 2 {
		if err := service.dispatchProject(ctx, project); err != nil {
			t.Fatal(err)
		}
	}
	if got := native.sendCount(); got != 0 {
		t.Fatalf("wake sends = %d; a context notice must never wake an idle agent", got)
	}
}

// TestTeamSpawnConfigCarriesThePrincipalsModelChoice proves an agent's chosen
// model reaches the native launch, and an empty choice keeps the harness default.
func TestTeamSpawnConfigCarriesThePrincipalsModelChoice(t *testing.T) {
	model := " claude-opus-5-5 "
	chosen := spawnConfig("project", nativeAgent{ID: "worker", Tier: "worker", Provider: "claude-code", RequestID: "team-y", Mode: "chat", Model: &model})
	if chosen.Harness != domain.AgentHarness("claude-code") || chosen.RequestedMode != "chat" || chosen.AgentConfig.Model != "claude-opus-5-5" {
		t.Fatalf("chosen launch = %+v", chosen)
	}
	if chosen.AgentConfigResolved {
		t.Fatal("a model choice must merge with project defaults, not replace them")
	}
	agyModel := "gemini-3-pro"
	if launch := spawnConfig("project", nativeAgent{ID: "g", Tier: "worker", Provider: "agy", RequestID: "team-g", Mode: "chat", Model: &agyModel}); launch.Harness != domain.HarnessAgy || launch.RequestedMode != "chat" || launch.AgentConfig.Model != "gemini-3-pro" {
		t.Fatalf("Antigravity launch = %+v", launch)
	}
	empty := ""
	for _, agent := range []nativeAgent{{ID: "a", Tier: "worker", Provider: "codex"}, {ID: "b", Tier: "worker", Provider: "codex", Model: &empty}} {
		if got := spawnConfig("project", agent).AgentConfig.Model; got != "" {
			t.Fatalf("default launch model = %q", got)
		}
	}
}
