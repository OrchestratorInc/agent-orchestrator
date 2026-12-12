package controllers_test

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
)

type workerApprovalSettings struct{ controllers.SettingsService }

func (workerApprovalSettings) Get(context.Context) (settingssvc.Snapshot, error) {
	return settingssvc.Snapshot{DefaultSessionMode: domain.SessionModeChat}, nil
}

type workerApprovalChat struct {
	*fakeConversationService
	plan atomic.Bool
}

func (c *workerApprovalChat) Snapshot(context.Context, domain.SessionID) (chatsvc.Snapshot, error) {
	snap := c.snapshot
	snap.Conversation.Settings.PlanMode = c.plan.Load()
	return snap, nil
}

func TestAutoWorkerRequiresOneHumanDecision(t *testing.T) {
	for _, decision := range []string{"allow-once", "deny", "changed", "cancel"} {
		t.Run(decision, func(t *testing.T) {
			gate, err := approval.Open(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			registry, err := access.LoadRegistry(filepath.Join(t.TempDir(), "tokens.json"))
			if err != nil {
				t.Fatal(err)
			}
			_, token, err := registry.Create("fixture", access.Grant{Level: access.LevelManage}, time.Now())
			if err != nil {
				t.Fatal(err)
			}
			sessions := newFakeSessionService()
			parent := sessions.sessions["ao-1"]
			parent.Mode, parent.Harness = domain.SessionModeChat, domain.HarnessCodex
			sessions.sessions[parent.ID] = parent
			chat := &workerApprovalChat{fakeConversationService: &fakeConversationService{snapshot: chatsvc.Snapshot{
				Controller: ports.ChatControllerBusy,
				SessionID:  parent.ID, Harness: parent.Harness, Conversation: domain.ConversationRecord{ID: "conv", SessionID: parent.ID, ProjectID: parent.ProjectID, Settings: domain.ConversationSettings{ApprovalMode: domain.PermissionModeAuto}},
			}}}
			srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, httpd.APIDeps{
				Sessions: sessions, Conversations: chat, Projects: previewProjectManager{}, Settings: workerApprovalSettings{}, Approvals: gate, Access: registry,
			}, httpd.ControlDeps{}))
			defer srv.Close()
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, srv.URL+"/api/v1/sessions/propose-worker", strings.NewReader(`{"prompt":"run the unit tests","projectId":"ao","parentSessionId":"ao-1","harness":"codex"}`))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("X-AO-Caller-Session", "ao-1")
			req.Header.Set("Content-Type", "application/json")
			result := make(chan int, 1)
			go func() {
				reply, err := srv.Client().Do(req)
				if err != nil {
					result <- 0
					return
				}
				_ = reply.Body.Close()
				result <- reply.StatusCode
			}()
			pending := onlyPending(t, srv)
			target := srv.URL + "/api/v1/approvals/" + pending["id"].(string) + "/decision"
			proposal := pending["worker"].(map[string]any)
			if sessions.lastSpawn.ProjectID != "" || proposal["prompt"] != "run the unit tests" || proposal["parentSessionId"] != "ao-1" || proposal["permissions"] != "auto" {
				t.Fatalf("unexpected pending worker: %v", proposal)
			}
			for _, headers := range []map[string]string{{"X-AO-Caller-Session": "ao-1"}, {"Authorization": "Bearer " + token}} {
				reply := post(t, target, `{"decision":"allow-once"}`, headers)
				reply.Body.Close()
				if reply.StatusCode != http.StatusForbidden {
					t.Fatalf("agent decision status %d", reply.StatusCode)
				}
			}
			if decision == "cancel" {
				cancel()
			} else {
				choice := decision
				if choice == "changed" {
					chat.plan.Store(true)
					choice = "allow-once"
				}
				reply := post(t, target, `{"decision":"`+choice+`"}`, nil)
				reply.Body.Close()
				if reply.StatusCode != http.StatusOK {
					t.Fatalf("app decision status %d", reply.StatusCode)
				}
			}
			status := <-result
			srv.CloseClientConnections()
			srv.Close()
			if decision == "allow-once" {
				if status != http.StatusCreated || sessions.lastSpawn.Kind != domain.KindWorker || sessions.lastSpawn.ParentSessionID != parent.ID || sessions.lastSpawn.ProjectID != parent.ProjectID || sessions.lastSpawn.Prompt != "run the unit tests" {
					t.Fatalf("status %d, spawn %+v", status, sessions.lastSpawn)
				}
			} else if (status != 0 && status != http.StatusForbidden) || sessions.lastSpawn.ProjectID != "" {
				t.Fatalf("status %d, unexpected spawn %+v", status, sessions.lastSpawn)
			}
			if err := gate.Decide(pending["id"].(string), approval.DecisionAllowOnce); !errors.Is(err, approval.ErrNotPending) {
				t.Fatalf("replayed decision: %v", err)
			}
		})
	}
}

func approvalServer(t *testing.T) (*httptest.Server, *approval.Gate) {
	t.Helper()
	gate, err := approval.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Sessions:  newFakeSessionService(),
		Approvals: gate,
	}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	return srv, gate
}

func pendingRequest(gate *approval.Gate, sessionID string) <-chan approval.Outcome {
	out := make(chan approval.Outcome, 1)
	go func() {
		outcome, _ := gate.Request(context.Background(), approval.Request{
			Kind: approval.KindBrowserAction, SessionID: sessionID, Site: "shop.example",
			Action: `Click "Place order" on shop.example`, Category: approval.CategoryPayment,
			Reason: "reads like a payment", Image: "iVBORw0KGgo=", Timeout: 5 * time.Second,
		})
		out <- outcome
	}()
	return out
}

func onlyPending(t *testing.T, srv *httptest.Server) map[string]any {
	t.Helper()
	for range 200 {
		resp, err := http.Get(srv.URL + "/api/v1/approvals")
		if err != nil {
			t.Fatal(err)
		}
		var body struct {
			Pending []map[string]any `json:"pending"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()
		if len(body.Pending) == 1 {
			return body.Pending[0]
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("no pending approval")
	return nil
}

func post(t *testing.T, url, body string, headers map[string]string) *http.Response {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, url, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestApprovalDecisionFromTheApp(t *testing.T) {
	srv, gate := approvalServer(t)
	out := pendingRequest(gate, "s1")
	pending := onlyPending(t, srv)
	if pending["action"] != `Click "Place order" on shop.example` || pending["image"] != "iVBORw0KGgo=" || pending["expiresAt"] == nil {
		t.Fatalf("pending = %v", pending)
	}
	url := srv.URL + "/api/v1/approvals/" + pending["id"].(string) + "/decision"
	resp := post(t, url, `{"decision":"allow-once"}`, nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	if outcome := <-out; outcome.Decision != approval.DecisionAllowOnce {
		t.Fatalf("outcome = %+v", outcome)
	}
	// The request has ended; a second answer conflicts.
	resp = post(t, url, `{"decision":"deny"}`, nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("late status = %d", resp.StatusCode)
	}
}

func TestApprovalRefusesAgentCallers(t *testing.T) {
	srv, gate := approvalServer(t)
	out := pendingRequest(gate, "s1")
	id := onlyPending(t, srv)["id"].(string)
	for _, headers := range []map[string]string{
		{"X-AO-Caller-Session": "s1"},
		{"X-AO-Browser-Capability": "token"},
	} {
		resp := post(t, srv.URL+"/api/v1/approvals/"+id+"/decision", `{"decision":"allow-once"}`, headers)
		var body map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden || !strings.Contains(toJSON(body), "APPROVAL_REQUIRES_USER") {
			t.Fatalf("headers %v: status %d body %v", headers, resp.StatusCode, body)
		}
		req, _ := http.NewRequest(http.MethodPut, srv.URL+"/api/v1/approvals/policy", strings.NewReader(`{"sessionId":"s1","mode":"off"}`))
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		policy, _ := http.DefaultClient.Do(req)
		policy.Body.Close()
		if policy.StatusCode != http.StatusForbidden {
			t.Fatalf("agent changed policy: %d", policy.StatusCode)
		}
	}
	if gate.SessionMode("s1") != approval.ModeRisky {
		t.Fatal("agent turned the gate off")
	}
	_ = gate.Decide(id, approval.DecisionDeny)
	<-out
}

func TestApprovalRejectsUnknownDecision(t *testing.T) {
	srv, gate := approvalServer(t)
	out := pendingRequest(gate, "s1")
	id := onlyPending(t, srv)["id"].(string)
	resp := post(t, srv.URL+"/api/v1/approvals/"+id+"/decision", `{"decision":"site-allowed"}`, nil)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	_ = gate.Decide(id, approval.DecisionDeny)
	<-out
}

func TestApprovalAuditAndPolicy(t *testing.T) {
	srv, gate := approvalServer(t)
	for _, session := range []string{"s1", "s2"} {
		out := pendingRequest(gate, session)
		_ = gate.Decide(onlyPending(t, srv)["id"].(string), approval.DecisionDeny)
		<-out
	}
	resp, _ := http.Get(srv.URL + "/api/v1/approvals/audit?sessionId=s2")
	var audit struct {
		Entries []map[string]any `json:"entries"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&audit)
	resp.Body.Close()
	if len(audit.Entries) != 1 || audit.Entries[0]["sessionId"] != "s2" || audit.Entries[0]["decision"] != "deny" || audit.Entries[0]["site"] != "shop.example" {
		t.Fatalf("audit = %v", audit.Entries)
	}
	if resp, _ := http.Get(srv.URL + "/api/v1/approvals/audit?limit=0"); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("limit=0 status = %d", resp.StatusCode)
	}

	req, _ := http.NewRequest(http.MethodPut, srv.URL+"/api/v1/approvals/policy", strings.NewReader(`{"sessionId":"s1","mode":"every-submit"}`))
	put, _ := http.DefaultClient.Do(req)
	var policy map[string]any
	_ = json.NewDecoder(put.Body).Decode(&policy)
	put.Body.Close()
	if put.StatusCode != http.StatusOK || policy["mode"] != "every-submit" || gate.SessionMode("s1") != approval.ModeEverySubmit {
		t.Fatalf("policy = %d %v", put.StatusCode, policy)
	}
	req, _ = http.NewRequest(http.MethodPut, srv.URL+"/api/v1/approvals/policy", strings.NewReader(`{"mode":"off"}`))
	put, _ = http.DefaultClient.Do(req)
	policy = map[string]any{}
	_ = json.NewDecoder(put.Body).Decode(&policy)
	put.Body.Close()
	if put.StatusCode != http.StatusOK || policy["defaultMode"] != "off" || gate.SessionMode("s3") != approval.ModeOff || gate.SessionMode("s1") != approval.ModeEverySubmit {
		t.Fatalf("default policy = %d %v", put.StatusCode, policy)
	}
}

func TestApprovalStream(t *testing.T) {
	srv, gate := approvalServer(t)
	resp, err := http.Get(srv.URL + "/api/v1/approvals/stream")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	lines := bufio.NewScanner(resp.Body)
	next := func() string {
		for lines.Scan() {
			if line := lines.Text(); strings.HasPrefix(line, "event: ") && line != "event: heartbeat" {
				return strings.TrimPrefix(line, "event: ")
			}
		}
		return ""
	}
	if ev := next(); ev != "ready" {
		t.Fatalf("first event = %q", ev)
	}
	out := pendingRequest(gate, "s1")
	if ev := next(); ev != "approval_requested" {
		t.Fatalf("event = %q", ev)
	}
	_ = gate.Decide(gate.Pending()[0].ID, approval.DecisionDeny)
	if ev := next(); ev != "approval_resolved" {
		t.Fatalf("event = %q", ev)
	}
	<-out
}

func toJSON(v any) string {
	raw, _ := json.Marshal(v)
	return string(raw)
}

func TestApprovalListAndStreamRefuseAgentCallers(t *testing.T) {
	// The agent must never see request ids: with one it could answer its own
	// request from a header-less call.
	srv, gate := approvalServer(t)
	out := pendingRequest(gate, "s1")
	id := onlyPending(t, srv)["id"].(string)
	for _, headers := range []map[string]string{
		{"X-AO-Caller-Session": "s1"},
		{"X-AO-Browser-Capability": "token"},
	} {
		for _, path := range []string{"/api/v1/approvals", "/api/v1/approvals/stream"} {
			req, _ := http.NewRequest(http.MethodGet, srv.URL+path, nil)
			for k, v := range headers {
				req.Header.Set(k, v)
			}
			// An open stream would never end: a refusal answers at once.
			client := &http.Client{Timeout: 2 * time.Second}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("%s with %v: %v", path, headers, err)
			}
			raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			if resp.StatusCode != http.StatusForbidden || strings.Contains(string(raw), id) {
				t.Fatalf("%s with %v: status %d body %s", path, headers, resp.StatusCode, raw)
			}
		}
	}
	_ = gate.Decide(id, approval.DecisionDeny)
	<-out
}

func TestApprovalRefusesAllowSiteForScript(t *testing.T) {
	srv, gate := approvalServer(t)
	out := make(chan approval.Outcome, 1)
	go func() {
		outcome, _ := gate.Request(context.Background(), approval.Request{
			Kind: approval.KindBrowserAction, SessionID: "s1", Site: "shop.example",
			Action: `Run "eval 1"`, Category: approval.CategoryScript, Reason: "runs JavaScript", Timeout: 5 * time.Second,
		})
		out <- outcome
	}()
	id := onlyPending(t, srv)["id"].(string)
	resp := post(t, srv.URL+"/api/v1/approvals/"+id+"/decision", `{"decision":"allow-site"}`, nil)
	var body map[string]any
	_ = json.NewDecoder(resp.Body).Decode(&body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest || !strings.Contains(toJSON(body), "APPROVAL_SITE_RULE_NOT_ALLOWED") {
		t.Fatalf("status %d body %v", resp.StatusCode, body)
	}
	if len(gate.SiteRules()) != 0 {
		t.Fatalf("saved %+v", gate.SiteRules())
	}
	_ = gate.Decide(id, approval.DecisionDeny)
	<-out
}
