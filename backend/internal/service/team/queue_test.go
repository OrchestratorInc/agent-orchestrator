package team

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

type linkedSessionFixture struct {
	sessionFixture
	record domain.SessionRecord
}

func (f *linkedSessionFixture) GetRecord(_ context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	record := f.record
	record.ID = id
	return record, nil
}

func TestTeamLinkedQueueSessionScope(t *testing.T) {
	paths := make(chan string, 8)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		paths <- r.URL.Path
		_, _ = w.Write([]byte(`{"result":{"actor":"test"}}`))
	}))
	defer server.Close()
	f := &linkedSessionFixture{}
	f.record.ProjectID = "demo"
	f.record.Mode = domain.SessionModeChat
	f.record.Harness = domain.HarnessCodex
	s := Service{sessions: f, linked: &linkedQueue{project: "demo", base: server.URL + "/", client: server.Client()}}
	call := func(id string, allowed bool) {
		t.Helper()
		out, err := s.forwardQueue(context.Background(), "demo", Request{SessionID: id, Arguments: json.RawMessage(`{}`)})
		if allowed && (err != nil || string(out) != `{"actor":"test"}`) || !allowed && err == nil {
			t.Fatalf("session %q allowed=%v got %s, %v", id, allowed, out, err)
		}
	}
	call("", false)
	f.record.ProjectID = "other"
	call("foreign", false)
	f.record.ProjectID = "demo"
	f.record.IsTaskPreparation = true
	call("preparation", false)
	f.record.IsTaskPreparation = false
	f.record.Harness = ""
	call("unknown", false)
	if len(paths) != 0 {
		t.Fatal("unauthorized request reached queue home")
	}
	f.record.Harness = domain.HarnessCodex
	call("session-one", true)
	call("session-one", true)
	call("session-two", true)
	f.record.Harness = domain.HarnessClaudeCode
	call("session-one", true)
	first, retry, other, claude := <-paths, <-paths, <-paths, <-paths
	if first != retry || first == other || first == claude || strings.Contains(first, "session-one") {
		t.Fatalf("unexpected routes %v", []string{first, retry, other, claude})
	}
	f.record.ProjectID = "aoq-second"
	call("wrong-project", false)
	if _, err := s.forwardQueue(t.Context(), "aoq-second", Request{SessionID: "second", Arguments: json.RawMessage("{}")}); err != nil || !strings.HasPrefix(<-paths, "/aoq-second/sessions/") {
		t.Fatal("wrong project route", err)
	}
	f.record.ProjectID = "demo"
	server.Close()
	call("session-one", false)
}

func TestTeamLinkedQueueHarnessAllowList(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"result":{"actor":"test"}}`))
	}))
	defer server.Close()
	f := &linkedSessionFixture{}
	f.record.ProjectID = "demo"
	s := Service{sessions: f, linked: &linkedQueue{project: "demo", base: server.URL + "/", client: server.Client()}}
	tests := []struct {
		harness domain.AgentHarness
		mode    domain.SessionMode
		allowed bool
	}{
		{domain.HarnessClaudeCode, domain.SessionModeChat, true},
		{domain.HarnessCodex, domain.SessionModeChat, true},
		{domain.HarnessMuse, domain.SessionModeChat, true},
		{domain.HarnessAgy, domain.SessionModeChat, true},
		{domain.HarnessGemini, domain.SessionModeChat, false},
		{domain.HarnessKimi, domain.SessionModeChat, false},
		{domain.HarnessCursor, domain.SessionModeChat, false},
		{domain.HarnessMuse, domain.SessionModeTUI, false},
		{domain.HarnessAgy, domain.SessionModeTUI, false},
	}
	for _, tt := range tests {
		f.record.Harness, f.record.Mode = tt.harness, tt.mode
		_, err := s.forwardQueue(t.Context(), "demo", Request{SessionID: "s", Arguments: json.RawMessage(`{}`)})
		if (err == nil) != tt.allowed {
			t.Errorf("%s %s: allowed=%v, err=%v", tt.harness, tt.mode, tt.allowed, err)
		}
	}
}

// Use real embedded Python and a temporary project. No live agents, accounts or daemon state.
func TestTeamTaskQueueEmbedded(t *testing.T) {
	python, err := pythonCommand()
	if err != nil {
		t.Skip(err)
	}
	if err := exec.Command(python, "-c", "import sys,datashard; assert sys.version_info >= (3,11)").Run(); err != nil {
		t.Skip("requires Python 3.11+ and Datashard")
	}
	dir := t.TempDir()
	project := filepath.Join(dir, "project")
	if err := os.Mkdir(project, 0700); err != nil {
		t.Fatal(err)
	}
	svc := New(filepath.Join(dir, "data"), projectFixture{project}, sessionFixture{"demo", project}, slog.Default())
	ctx := context.Background()
	call := func(operation string, args map[string]any) {
		t.Helper()
		if _, err := svc.call(ctx, "demo", "", operation, args); err != nil {
			t.Fatalf("%s: %v", operation, err)
		}
	}
	call("enable", map[string]any{"memory_root": filepath.Join(dir, "memory")})
	call("agent-add", map[string]any{"agent": "lead", "role": "orchestrator"})
	call("agent-add", map[string]any{"agent": "worker", "role": "worker", "parent": "lead"})
	for _, id := range []string{"lead", "worker"} {
		call("attach", map[string]any{"agent": id, "session_id": "session-" + id})
	}
	queue := func(actor, args string) string {
		t.Helper()
		out, err := svc.Execute(ctx, "demo", Request{Operation: "queue", SessionID: "session-" + actor, Arguments: json.RawMessage(args)})
		if err != nil {
			t.Fatal(err)
		}
		return string(out)
	}
	queue("lead", `{"action":"create","title":"Pilot","review":"lead","ste_reviewed":true,"definition":{"type":"discovery","question":"Which test fails?","background":"See log 1.","method":"Repeat each test.","expected_output":"List the failures."}}`)
	host, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	result := queue("worker", `{"action":"next","request_id":"pick"}`)
	if !strings.Contains(result, `"owner": "worker"`) || !strings.Contains(result, strings.ToLower(host)) {
		t.Fatal(result)
	}
	event := cdc.Event{Type: cdc.EventPRCreated, ProjectID: "demo", SessionID: "session-worker", CreatedAt: time.Now().UTC(),
		Payload: json.RawMessage(`{"url":"https://github.com/owner/repo/pull/17","state":"open","ci":"pending"}`)}
	if err := svc.syncPRChange(ctx, nil, event); err != nil {
		t.Fatal(err)
	}
	linked := queue("lead", `{"action":"show","task":"T-1"}`)
	if !strings.Contains(linked, `"pull_requests": [{"task_id": "T-1", "url": "https://github.com/owner/repo/pull/17"`) ||
		!strings.Contains(linked, `"ci": "pending"`) {
		t.Fatalf("missing automatic link and CI state: %s", linked)
	}
	_, err = svc.Execute(ctx, "demo", Request{Operation: "queue", SessionID: "session-lead", Arguments: json.RawMessage(`{"action":"claim","task":"T-1"}`)})
	var conflict *apierr.Error
	if !errors.As(err, &conflict) || conflict.Kind != apierr.KindConflict || conflict.Code != "TASK_TAKEN" {
		t.Fatalf("lost queue error: %v", err)
	}
	queue("worker", `{"action":"submit","task":"T-1","revision":2,"result":"verified","evidence":"ci/1"}`)
	result = queue("lead", `{"action":"review","task":"T-1","revision":3,"approve":true,"body":"ok"}`)
	if !strings.Contains(result, `"state": "done"`) {
		t.Fatal(result)
	}
	_, err = svc.Execute(ctx, "other", Request{Operation: "queue", SessionID: "session-worker", Arguments: json.RawMessage(`{"action":"next"}`)})
	if !errors.As(err, &conflict) || conflict.Code != "TEAM_PROJECT_MISMATCH" {
		t.Fatalf("project mismatch: %v", err)
	}
}

func TestTeamLinkedQueueSendsSessionLabel(t *testing.T) {
	urls := make(chan string, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		urls <- r.URL.Path + "|" + r.URL.Query().Get("label")
		_, _ = w.Write([]byte(`{"result":{"actor":"test"}}`))
	}))
	defer server.Close()
	f := &linkedSessionFixture{}
	f.record.ProjectID, f.record.Mode, f.record.Harness = "demo", domain.SessionModeChat, domain.HarnessCodex
	s := Service{sessions: f, linked: &linkedQueue{project: "demo", base: server.URL + "/", client: server.Client()}}
	if _, err := s.forwardQueue(t.Context(), "demo", Request{SessionID: "ao-7", Arguments: json.RawMessage(`{}`)}); err != nil {
		t.Fatal(err)
	}
	path, label, _ := strings.Cut(<-urls, "|")
	if label != "ao-7" || strings.Contains(path, "ao-7") {
		t.Fatalf("label %q path %q", label, path)
	}
}
