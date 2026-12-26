package team

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
)

// linkedChatFixture is one native queue chat with a controllable activity state.
type linkedChatFixture struct {
	sessionFixture
	record domain.SessionRecord
	mu     sync.Mutex
	state  domain.ActivityState
	sent   []string
}

func (f *linkedChatFixture) GetRecord(_ context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	record := f.record
	record.ID = id
	return record, nil
}

func (f *linkedChatFixture) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return domain.Session{ID: id, Activity: domain.Activity{State: f.state}}, nil
}

func (f *linkedChatFixture) Send(_ context.Context, _ domain.SessionID, message string, _ *ports.SpawnAttachment) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.sent = append(f.sent, message)
	return nil
}

func (f *linkedChatFixture) messages() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.sent...)
}

func (f *linkedChatFixture) setState(state domain.ActivityState) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.state = state
}

type linkedProjects struct{ projectFixture }

func (p linkedProjects) List(context.Context) ([]projectsvc.Summary, error) {
	return []projectsvc.Summary{{ID: "demo"}, {ID: "local"}}, nil
}

func newChatFixture(workspace string) *linkedChatFixture {
	f := &linkedChatFixture{state: domain.ActivityIdle}
	f.record = domain.SessionRecord{ProjectID: "demo", Mode: domain.SessionModeChat, Harness: domain.HarnessCodex,
		CreatedAt: time.Unix(1700000000, 0), Metadata: domain.SessionMetadata{WorkspacePath: workspace}}
	return f
}

func requirePython(t *testing.T) {
	t.Helper()
	python, err := pythonCommand()
	if err != nil {
		t.Skip(err)
	}
	if err := exec.Command(python, "-c", "import sys; assert sys.version_info >= (3,11)").Run(); err != nil {
		t.Skip("requires Python 3.11+")
	}
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// A pilot chat gets its role, the role permission table, the task format of
// the running queue and the memory policy pointer at start. A role change by
// the Principal sends the new instructions once. The home is a real queue
// home with the embedded Python runtime.
func TestLinkedChatGetsQueueContextAndRoleChanges(t *testing.T) {
	requirePython(t)
	dir := t.TempDir()
	worker, desktop := strings.Repeat("a", 64), strings.Repeat("b", 64)
	home, err := OpenPilot(t.Context(), filepath.Join(dir, "home"), "demo", []PilotWorker{
		{Host: "pc", Agent: "pc-worker", Session: "pc-session", Peer: "127.0.0.1", Fingerprint: worker, PlannerFingerprint: desktop}})
	if err != nil {
		t.Fatal(err)
	}
	serve := func(execute func(context.Context, json.RawMessage) (json.RawMessage, error)) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			result, err := execute(r.Context(), body)
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]string{"code": "QUEUE_FAILED", "message": err.Error()})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]json.RawMessage{"result": result})
		}
	}
	mux := http.NewServeMux()
	mux.Handle("POST /demo/queue", serve(home.Worker("127.0.0.1", worker)))
	mux.HandleFunc("POST /demo/sessions/{provider}/{session}/queue", func(w http.ResponseWriter, r *http.Request) {
		serve(home.NativeWorker("127.0.0.1", worker, r.PathValue("provider"), r.PathValue("session"), r.URL.Query().Get("label")))(w, r)
	})
	server := httptest.NewServer(mux)
	defer server.Close()

	project, workspace, memory := filepath.Join(dir, "project"), filepath.Join(dir, "worktree"), filepath.Join(dir, "memory")
	writeFile(t, filepath.Join(project, ".datashard.json"), `{"schema":2,"project_id":"ao-demo"}`)
	writeFile(t, filepath.Join(memory, "projects", "ao-demo", "POLICY.md"), "Policy")
	if err := os.MkdirAll(workspace, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DATASHARD_MEMORY_ROOT", memory)
	chat := newChatFixture(workspace)
	s := New(filepath.Join(dir, "daemon"), linkedProjects{projectFixture{project}}, chat, slog.Default())
	s.linked = &linkedQueue{project: "demo", base: server.URL + "/", client: server.Client()}

	text, err := s.Instructions(t.Context(), "demo", "ao-7")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"Your queue role is worker.",
		"You do the work in the queue.",
		"| Action | ao task commands | Worker |",
		"| edit, move, and change dependencies of open queue tasks | edit, move, deps add, deps remove, split | only when you are the task creator |",
		"- Definition type execution: type, objective, inputs, implementation, deliverables, verification.",
		"ao task batch JSON. JSON is an array of 1 to 100 objects.",
		"This worktree uses the Datashard namespace ao-demo.",
		filepath.Join(memory, "projects", "ao-demo", "POLICY.md"),
	} {
		if !strings.Contains(text, want) {
			t.Errorf("start text lacks %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "Queue version warning") {
		t.Errorf("unexpected version warning:\n%s", text)
	}
	if binding, err := os.ReadFile(filepath.Join(workspace, ".datashard.json")); err != nil || !strings.Contains(string(binding), "ao-demo") {
		t.Fatalf("worktree binding: %s %v", binding, err)
	}

	s.syncLinkedRoles(t.Context())
	if sent := chat.messages(); len(sent) != 0 {
		t.Fatalf("no role change, but sent %q", sent)
	}
	if _, err := home.Worker("127.0.0.1", desktop)(t.Context(), json.RawMessage(`{"action":"role_set","role":"planner","host":"pc","session":"ao-7"}`)); err != nil {
		t.Fatal(err)
	}
	chat.setState(domain.ActivityActive)
	s.syncLinkedRoles(t.Context())
	if sent := chat.messages(); len(sent) != 0 {
		t.Fatalf("busy chat got %q", sent)
	}
	chat.setState(domain.ActivityIdle)
	s.syncLinkedRoles(t.Context())
	s.syncLinkedRoles(t.Context())
	sent := chat.messages()
	if len(sent) != 1 || !strings.Contains(sent[0], "changed your queue role from worker to planner") ||
		!strings.Contains(sent[0], "| Action | ao task commands | Planner |") || !strings.Contains(sent[0], "You plan the work in the queue") {
		t.Fatalf("role change messages %q", sent)
	}
	if text, _ := s.Instructions(t.Context(), "demo", "ao-7"); !strings.Contains(text, "Your queue role is planner.") {
		t.Fatalf("restart text keeps the old role:\n%s", text)
	}
}

// The agent gets a version warning when the queue home has a different queue
// contract, and the fallback text when the home cannot answer.
func TestLinkedChatVersionWarning(t *testing.T) {
	var mu sync.Mutex
	response, status := "", 200
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.WriteHeader(status)
		_, _ = w.Write([]byte(response))
	}))
	defer server.Close()
	guide := func(contract string) string {
		return `{"result":{` + contract + `"agent":{"id":"codex-1","role":"worker"},"instructions":"## Shared project task queue\nHOME TEXT"}}`
	}
	tests := []struct {
		name, body string
		status     int
		want, not  []string
	}{
		{"same", guide(`"contract":` + strconv.Itoa(QueueContract) + `,`), 200, []string{"HOME TEXT"}, []string{"Queue version warning", "AO could not get your queue role"}},
		{"newer home", guide(`"contract":99,`), 200, []string{"HOME TEXT", "## Queue version warning", "The queue home uses queue contract 99. This AO daemon uses queue contract " + strconv.Itoa(QueueContract) + "."}, nil},
		{"home without contract", guide(""), 200, []string{"HOME TEXT", "The queue home uses queue contract 1.", "does not have ao task guide"}, nil},
		{"old home", `{"code":"TEAM_OPERATION_FAILED","message":"Unknown queue action"}`, 400, []string{"run ao task guide --json", "The queue home uses queue contract 1."}, []string{"HOME TEXT"}},
		{"offline", `not json`, 503, []string{"AO could not get your queue role", "run ao task guide --json"}, []string{"Queue version warning"}},
	}
	for i, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			mu.Lock()
			response, status = tt.body, tt.status
			mu.Unlock()
			chat := newChatFixture("")
			s := Service{sessions: chat, log: slog.Default(), linked: &linkedQueue{project: "demo", base: server.URL + "/", client: server.Client()}}
			text, err := s.Instructions(t.Context(), "demo", domain.SessionID("ao-"+strconv.Itoa(i)))
			if err != nil {
				t.Fatal(err)
			}
			for _, want := range tt.want {
				if !strings.Contains(text, want) {
					t.Errorf("text lacks %q:\n%s", want, text)
				}
			}
			for _, not := range tt.not {
				if strings.Contains(text, not) {
					t.Errorf("text has %q:\n%s", not, text)
				}
			}
		})
	}
	if contractWarning(QueueContract) != "" {
		t.Fatal("equal contracts must not warn")
	}
}

// A terminal session has no queue identity, so it gets the fallback text
// and never reaches the home.
func TestLinkedTerminalGetsFallbackWithoutHomeRequest(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("terminal session reached the queue home")
	}))
	defer server.Close()
	chat := newChatFixture("")
	chat.record.Mode = domain.SessionModeTUI
	s := Service{sessions: chat, log: slog.Default(), linked: &linkedQueue{project: "demo", base: server.URL + "/", client: server.Client()}}
	if text, _ := s.Instructions(t.Context(), "demo", "ao-1"); text != linkedFallback {
		t.Fatalf("terminal text %q", text)
	}
}

// The daemon compares its own contract with the contract of the embedded
// Python queue. The two values must agree.
func TestQueueContractMatchesEmbeddedRuntime(t *testing.T) {
	source, err := runtimeFiles.ReadFile("python/aoteam/queue.py")
	if err != nil {
		t.Fatal(err)
	}
	match := regexp.MustCompile(`(?m)^CONTRACT = (\d+)\r?$`).FindSubmatch(source)
	if match == nil || string(match[1]) != strconv.Itoa(QueueContract) {
		t.Fatalf("queue.py CONTRACT %q, Go QueueContract %d", match, QueueContract)
	}
}
