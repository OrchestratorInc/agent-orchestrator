package agenttools

import (
	"net/http"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

func sampleAutomation(id string) map[string]any {
	return map[string]any{
		"id": id, "projectId": "api", "displayName": "Daily triage", "prompt": "Triage new issues",
		"kind": "worker", "harness": "codex", "rrule": "FREQ=DAILY;BYHOUR=9", "timezone": "UTC", "enabled": true,
		"nextRunAt": "2026-12-01T09:00:00Z",
		"latestRun": map[string]any{"id": "run-1", "status": "completed", "scheduledFor": "2026-11-30T09:00:00Z", "sessionId": "api-7"},
	}
}

func TestAutomationTools(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodGet, "automations", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"automations": []any{sampleAutomation("au-1")}, "nextCursor": "Mg"})
	})
	d.handle(http.MethodPost, "automations", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusCreated, map[string]any{"automation": sampleAutomation("au-2")})
	})
	d.handle(http.MethodPatch, "automations/{id}", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"automation": sampleAutomation("au-1")})
	})
	d.handle(http.MethodDelete, "automations/{id}", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	d.handle(http.MethodGet, "automations/{id}/runs", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"runs": []any{map[string]any{"id": "run-1", "status": "failed", "errorMessage": "boom"}}})
	})
	r := newTestRegistry(d, nil)
	full := as(domain.MCPScopeFull)

	list := decode(t, call(as(domain.MCPScopeRead), t, r, "automation_list", `{"project":"api","enabled":true,"limit":5}`))
	if d.requests[0] != "GET /api/v1/automations?enabled=true&limit=5&projectId=api" {
		t.Fatalf("list request = %v", d.requests)
	}
	first := list["automations"].([]any)[0].(map[string]any)
	if first["schedule"] != "FREQ=DAILY;BYHOUR=9" || first["latestRunLink"] != "ao-app://sessions/api/api-7" || list["nextCursor"] != "Mg" {
		t.Fatalf("list = %v", list)
	}

	if res := call(full, t, r, "automation_create", `{"project":"api","name":"x","prompt":"y","timezone":"UTC"}`); !res.IsError {
		t.Fatalf("create without a schedule accepted: %s", text(res))
	}
	created := decode(t, call(full, t, r, "automation_create",
		`{"project":"api","name":"Daily triage","prompt":"Triage","cron":"0 9 * * *","timezone":"Asia/Kolkata","agent":"codex"}`))
	body := d.body("POST /api/v1/automations")
	if body["projectId"] != "api" || body["displayName"] != "Daily triage" || body["cron"] != "0 9 * * *" ||
		body["timezone"] != "Asia/Kolkata" || body["kind"] != "worker" || body["harness"] != "codex" || body["rrule"] != nil {
		t.Fatalf("create body = %v", body)
	}
	if created["automation"].(map[string]any)["id"] != "au-2" {
		t.Fatalf("create = %v", created)
	}

	if res := call(full, t, r, "automation_update", `{"automation":"au-1"}`); !res.IsError || !strings.Contains(text(res), "nothing to change") {
		t.Fatalf("empty update accepted: %s", text(res))
	}
	decode(t, call(full, t, r, "automation_update", `{"automation":"au-1","enabled":false}`))
	if body := d.body("PATCH /api/v1/automations/au-1"); len(body) != 1 || body["enabled"] != false {
		t.Fatalf("update body = %v", body)
	}

	runs := decode(t, call(full, t, r, "automation_runs", `{"automation":"au-1"}`))
	if runs["runs"].([]any)[0].(map[string]any)["errorMessage"] != "boom" {
		t.Fatalf("runs = %v", runs)
	}
	if res := decode(t, call(full, t, r, "automation_delete", `{"automation":"au-1"}`)); res["result"] != "deleted" {
		t.Fatalf("delete = %v", res)
	}
}

func TestCueTools(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodGet, "projects/{id}/cues", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"cues": []any{map[string]any{"id": "c1", "name": "Test", "type": "command", "command": "make test"}}})
	})
	d.handle(http.MethodPost, "projects/{id}/cues", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusCreated, map[string]any{"cue": map[string]any{"id": "c2", "name": "Review", "type": "agent", "prompt": "Review it"}})
	})
	r := newTestRegistry(d, nil)
	list := decode(t, call(as(domain.MCPScopeRead), t, r, "cue_list", `{"project":"api"}`))
	if list["cues"].([]any)[0].(map[string]any)["command"] != "make test" {
		t.Fatalf("cues = %v", list)
	}
	full := as(domain.MCPScopeFull)
	if res := call(full, t, r, "cue_create", `{"project":"api","name":"x","type":"agent"}`); !res.IsError {
		t.Fatalf("agent cue without a prompt accepted: %s", text(res))
	}
	decode(t, call(full, t, r, "cue_create", `{"project":"api","name":"Review","type":"agent","prompt":"Review it","command":"ignored"}`))
	if body := d.body("POST /api/v1/projects/api/cues"); body["prompt"] != "Review it" || body["command"] != nil || body["type"] != "agent" {
		t.Fatalf("cue body = %v", body)
	}
}

func TestSessionSearch(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodGet, "search/sessions", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"results": []any{map[string]any{
				"sessionId": "api-3", "projectId": "api", "harness": "codex", "kind": "assistant",
				"snippet": strings.Repeat("x", maxSnippetChars+50), "sessionName": "Fix login", "resumeCommand": "codex resume secret",
			}},
			"total": 1, "coverage": map[string]any{"state": "ready"},
		})
	})
	res := decode(t, call(as(domain.MCPScopeRead), t, newTestRegistry(d, nil), "session_search", `{"query":"login","agent":"codex"}`))
	if d.requests[0] != "GET /api/v1/search/sessions?harness=codex&limit=20&offset=0&q=login" {
		t.Fatalf("request = %v", d.requests)
	}
	hit := res["results"].([]any)[0].(map[string]any)
	if hit["link"] != "ao-app://sessions/api/api-3" || hit["name"] != "Fix login" || len(hit["snippet"].(string)) > maxSnippetChars+4 || res["index"] != "ready" {
		t.Fatalf("search = %v", res)
	}
	if strings.Contains(text(call(as(domain.MCPScopeRead), t, newTestRegistry(d, nil), "session_search", `{"query":"login"}`)), "resume") {
		t.Fatal("search leaked the resume command")
	}
}

func TestSessionManagementTools(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodPatch, "sessions/{id}", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "sessionId": "api-1", "displayName": "Renamed"})
	})
	d.handle(http.MethodPost, "sessions/{id}/fork", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusCreated, map[string]any{"sessionId": "api-2", "displayName": "Fix login (fork)"})
	})
	d.handle(http.MethodGet, "sessions/{id}", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"session": sampleSession("api-2", "api", "worker", "idle")})
	})
	d.handle(http.MethodPost, "sessions/{id}/pr/claim", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "prs": []any{map[string]any{"number": 42, "url": "https://x/pr/42"}}, "branchChanged": true})
	})
	r := newTestRegistry(d, nil)
	full := as(domain.MCPScopeFull)

	if res := decode(t, call(full, t, r, "session_rename", `{"session":"api-1","name":" Renamed "}`)); res["name"] != "Renamed" {
		t.Fatalf("rename = %v", res)
	}
	if body := d.body("PATCH /api/v1/sessions/api-1"); body["displayName"] != "Renamed" {
		t.Fatalf("rename body = %v", body)
	}

	fork := decode(t, call(full, t, r, "session_fork", `{"session":"api-1"}`))
	if body := d.body("POST /api/v1/sessions/api-1/fork"); body["clientRequestId"] == "" || body["clientRequestId"] == nil {
		t.Fatalf("fork body = %v", body)
	}
	if fork["session"].(map[string]any)["link"] != "ao-app://sessions/api/api-2" || fork["forkedFrom"] != "api-1" {
		t.Fatalf("fork = %v", fork)
	}

	claim := decode(t, call(full, t, r, "session_claim_pr", `{"session":"api-1","pr":"42"}`))
	if body := d.body("POST /api/v1/sessions/api-1/pr/claim"); body["pr"] != "42" || body["allowTakeover"] != false {
		t.Fatalf("claim body = %v", body)
	}
	if claim["branchChanged"] != true {
		t.Fatalf("claim = %v", claim)
	}
}

func TestReviewTools(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodPost, "sessions/{id}/reviews/trigger", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusCreated, map[string]any{"created": true, "runs": []any{map[string]any{"id": "rv-1", "harness": "codex", "prUrl": "https://x/pr/7", "status": "launching"}}})
	})
	d.handle(http.MethodPost, "sessions/{id}/reviews/cancel", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"reviews": []any{}})
	})
	r := newTestRegistry(d, nil)
	full := as(domain.MCPScopeFull)
	res := decode(t, call(full, t, r, "review_trigger", `{"session":"api-1","agent":"codex","model":"gpt-5"}`))
	body := d.body("POST /api/v1/sessions/api-1/reviews/trigger")
	if body["harness"] != "codex" || body["rejectReviewedHead"] != true || body["enableAutoInject"] != true || body["rerun"] != nil ||
		body["agentConfig"].(map[string]any)["model"] != "gpt-5" || body["source"] != nil {
		t.Fatalf("trigger body = %v", body)
	}
	if res["result"] != "started" || res["runs"].([]any)[0].(map[string]any)["id"] != "rv-1" {
		t.Fatalf("trigger = %v", res)
	}
	decode(t, call(full, t, r, "review_trigger", `{"session":"api-1","rerun":true}`))
	if body := d.body("POST /api/v1/sessions/api-1/reviews/trigger"); body["rerun"] != true || body["rejectReviewedHead"] != nil {
		t.Fatalf("rerun body = %v", body)
	}
	if res := decode(t, call(full, t, r, "review_cancel", `{"session":"api-1"}`)); res["result"] != "cancelled" {
		t.Fatalf("cancel = %v", res)
	}
}

func TestAgentAndAccountListsHideIdentities(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodGet, "agents/readiness", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"agents": []any{map[string]any{
			"id": "codex", "label": "Codex", "effectiveReadiness": "ready",
			"installation":   map[string]any{"state": "installed"},
			"authentication": map[string]any{"state": "authorized", "account": "me@example.com"},
		}}})
	})
	d.handle(http.MethodGet, "agents/accounts", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"accounts": []any{map[string]any{
			"id": "acc-1", "provider": "claude", "kind": "api_key", "default": true, "loggedIn": true,
			"email": "me@example.com", "keyHint": "abcd",
		}}})
	})
	r := newTestRegistry(d, nil)
	read := as(domain.MCPScopeRead)
	agents := call(read, t, r, "agent_list", `{}`)
	if a := decode(t, agents)["agents"].([]any)[0].(map[string]any); a["ready"] != "ready" || a["signedIn"] != "authorized" {
		t.Fatalf("agents = %s", text(agents))
	}
	accounts := call(read, t, r, "account_list", `{}`)
	if a := decode(t, accounts)["accounts"].([]any)[0].(map[string]any); a["default"] != true || a["provider"] != "claude" {
		t.Fatalf("accounts = %s", text(accounts))
	}
	for _, out := range []string{text(agents), text(accounts)} {
		if strings.Contains(out, "me@example.com") || strings.Contains(out, "abcd") {
			t.Fatalf("identity leaked: %s", out)
		}
	}
}

func TestProjectAddReturnsNoConfig(t *testing.T) {
	d := newFakeDaemon()
	d.handle(http.MethodPost, "projects", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusCreated, map[string]any{"project": map[string]any{
			"id": "web", "name": "Web", "kind": "single_repo", "path": "/src/web",
			"config": map[string]any{"env": map[string]any{"TOKEN": "secret-env"}},
		}})
	})
	res := call(as(domain.MCPScopeFull), t, newTestRegistry(d, nil), "project_add", `{"path":"/src/web","name":"Web"}`)
	if p := decode(t, res)["project"].(map[string]any); p["id"] != "web" || strings.Contains(text(res), "secret-env") {
		t.Fatalf("project_add = %s", text(res))
	}
	if body := d.body("POST /api/v1/projects"); body["path"] != "/src/web" || body["name"] != "Web" || body["projectId"] != nil {
		t.Fatalf("add body = %v", body)
	}
}

func TestLocalOnlyToolsAreNotRemoteSafe(t *testing.T) {
	r := newTestRegistry(newFakeDaemon(), nil)
	for _, tool := range r.tools {
		local := tool.Name == "cue_create" || tool.Name == "project_add"
		if tool.RemoteSafe == local {
			t.Errorf("%s RemoteSafe = %v", tool.Name, tool.RemoteSafe)
		}
		if len(tool.Name) > 64 {
			t.Errorf("%s is longer than 64 characters", tool.Name)
		}
	}
}

func TestClipKeepsWholeCharacters(t *testing.T) {
	text := "ab" + strings.Repeat("😀", 10) // each emoji is 4 bytes
	for limit := 0; limit <= len(text); limit++ {
		if got := clip(text, limit); !utf8.ValidString(got) {
			t.Fatalf("clip(%d) = %q is not valid UTF-8", limit, got)
		}
		if got := cutAtRune(text, limit); !utf8.ValidString(got) || len(got) > limit {
			t.Fatalf("cutAtRune(%d) = %q", limit, got)
		}
	}
	if got := clip(text, 4); got != "ab…" {
		t.Fatalf("clip mid-emoji = %q", got)
	}
	if got := clip("short", 10); got != "short" {
		t.Fatalf("clip within limit = %q", got)
	}
}
