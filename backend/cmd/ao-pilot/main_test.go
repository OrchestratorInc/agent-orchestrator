package main

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/service/team"
	"github.com/aoagents/agent-orchestrator/backend/internal/teamcredential"
)

func TestRelayIsolatesLaunchAndProject(t *testing.T) {
	const valid = `{"operation":"queue","sessionId":"managed","arguments":{"action":"ready"}}`
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path != "/worker/v1/demo/queue" || string(body) != `{"action":"ready"}` || r.Header.Get(teamcredential.Header) != "" {
			t.Error("relay leaked session or untrusted routing data")
		}
		w.WriteHeader(200)
	}))
	defer upstream.Close()
	cfg := config{Project: "demo", Session: "managed", Address: strings.TrimPrefix(upstream.URL, "https://")}
	h := relay(cfg, upstream.Client(), "launch")
	check := func(project, token, body string, want int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/api/v1/projects/"+project+"/team", strings.NewReader(body))
		req.Header.Set(teamcredential.Header, token)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("HTTP %d, expected %d: %s", w.Code, want, w.Body)
		}
	}
	check("demo", "launch", valid, 200)
	check("other", "launch", valid, 404)
	check("demo", "", valid, 403)
	check("demo", "old-launch", valid, 403)
	check("demo", "launch", strings.Replace(valid, "managed", "other", 1), 403)
	check("demo", "launch", strings.Replace(valid, "queue", "agent-add", 1), 403)
	check("demo", "launch", strings.Replace(valid, "managed", "", 1), 403)
	upstream.Close()
	check("demo", "launch", valid, 503)
}

func TestEnrolledWorkerRoute(t *testing.T) {
	python := os.Getenv("AO_TEAM_PYTHON")
	if python == "" {
		python = "python3"
	}
	if exec.Command(python, "-c", "import sys; assert sys.version_info >= (3,11)").Run() != nil {
		t.Skip("needs Python 3.11+")
	}
	t.Setenv("AO_TEAM_PYTHON", python)
	cert := &x509.Certificate{Raw: []byte("enrolled certificate")}
	digest := sha256.Sum256(cert.Raw)
	w := team.PilotWorker{Host: "pc", Agent: "worker", Session: "session-pc", Peer: "127.0.0.1", Fingerprint: hex.EncodeToString(digest[:])}
	planner := &x509.Certificate{Raw: []byte("desktop planner")}
	plannerHash := sha256.Sum256(planner.Raw)
	w.PlannerFingerprint = hex.EncodeToString(plannerHash[:])
	dir := t.TempDir()
	home, err := team.OpenPilot(t.Context(), dir, "demo", []team.PilotWorker{w})
	if err != nil {
		t.Fatal(err)
	}
	h := homeHandler("demo", home)
	request := func(peer, path, body string, c *x509.Certificate, status int) string {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
		req.RemoteAddr = peer + ":4312"
		if c != nil {
			req.TLS = &tls.ConnectionState{PeerCertificates: []*x509.Certificate{c}, VerifiedChains: [][]*x509.Certificate{{c}}}
		}
		resp := httptest.NewRecorder()
		h.ServeHTTP(resp, req)
		if resp.Code != status {
			t.Fatalf("HTTP %d, expected %d: %s", resp.Code, status, resp.Body)
		}
		return resp.Body.String()
	}
	const path = "/worker/v1/demo/queue"
	const definition = `,"ste_reviewed":true,"definition":{"type":"discovery","question":"Which test fails?","background":"See log 1.","method":"Repeat each test.","expected_output":"List the failures."}}`
	const ready = `{"action":"ready"}`
	request(w.Peer, path, ready, nil, 403)
	request(w.Peer, path, ready, &x509.Certificate{Raw: []byte("revoked")}, 403)
	request("127.0.0.2", path, ready, cert, 403)
	request(w.Peer, "/api/v1/projects/demo/team", ready, cert, 404)
	request(w.Peer, "/worker/v1/other/queue", ready, cert, 404)
	request(w.Peer, path, `{"action":"create","title":"test","hosts":["missing"]}`, cert, 400)
	request(w.Peer, path, `{"action":"create","title":"test","hosts":["pc"]`+definition, cert, 200)
	request(w.Peer, path, `{"action":"cancel","task":"T-1","revision":1,"reason":"wrong actor"}`, cert, 403)
	var result struct{ Result struct{ Host, Actor string } }
	if err := json.Unmarshal([]byte(request(w.Peer, path, `{"action":"next"}`, cert, 200)), &result); err != nil || result.Result.Actor != w.Agent || result.Result.Host != w.Host {
		t.Fatalf("incorrect identity: %+v %v", result, err)
	}
	native := "/worker/v1/demo/sessions/codex/" + strings.Repeat("b", 32) + "/queue"
	request(w.Peer, native, ready, nil, 403)
	request(w.Peer, strings.Replace(native, "codex", "principal", 1), ready, cert, 403)
	request(w.Peer, native, `{"action":"claim","task":"T-1"}`, cert, 409)
	first := request(w.Peer, native, ready, cert, 200)
	second := request(w.Peer, strings.Replace(native, "codex", "claude-code", 1), ready, cert, 200)
	if first == second || !strings.Contains(first, "codex-") || !strings.Contains(second, "claude-code-") || first != request(w.Peer, native, ready, cert, 200) {
		t.Fatal("desktop queue identity not stable and isolated")
	}
	for _, provider := range []string{"muse", "agy"} {
		got := request(w.Peer, strings.Replace(native, "codex", provider, 1), ready, cert, 200)
		if !strings.Contains(got, provider+"-") {
			t.Fatalf("%s queue identity missing: %s", provider, got)
		}
	}
	request(w.Peer, strings.Replace(native, "codex", "gemini", 1), ready, cert, 403)
	request(w.Peer, native, `{"action":"create","title":"Agent task","review":"principal"`+definition, cert, 200)
	const edit = `{"action":"edit","task":"T-2","revision":1,"priority":"P0","hosts":["pc"]}`
	request(w.Peer, native, edit, planner, 403)
	request(w.Peer, path, edit, cert, 403)
	request("127.0.0.2", path, edit, planner, 403)
	request(w.Peer, strings.Replace(native, "codex", "claude-code", 1), edit, cert, 403)
	request(w.Peer, path, `{"action":"cancel","task":"T-2","revision":1,"reason":"not planning"}`, planner, 403)
	request(w.Peer, path, `{"action":"next"}`, planner, 403)
	request(w.Peer, path, `{"action":"edit","task":"T-1","revision":2,"priority":"P0"}`, planner, 409)
	edited := request(w.Peer, path, edit, planner, 200)
	if !strings.Contains(edited, "principal") || !strings.Contains(edited, "codex-") || !strings.Contains(edited, "P0") {
		t.Fatalf("missing principal or original creator: %s", edited)
	}
	request(w.Peer, path, edit, planner, 409)
	request(w.Peer, path, `{"action":"dep_add","task":"T-2","revision":2,"prerequisite":"T-1"}`, planner, 200)
	request(w.Peer, path, `{"action":"dep_remove","task":"T-2","revision":3,"prerequisite":"T-1"}`, planner, 200)
	request(w.Peer, path, `{"action":"move","task":"T-2","revision":4,"parent":null}`, planner, 200)
	request(w.Peer, native, `{"action":"claim","task":"T-2"}`, cert, 200)
	prURL := "https://github.com/owner/repo/pull/42"
	observed := time.Now().UTC().Format(time.RFC3339Nano)
	prEvent := `{"action":"sync_pr","url":"` + prURL + `","state":"open","ci":"pending","associated_at":"` + observed + `","observed_at":"` + observed + `"}`
	request(w.Peer, native, prEvent, cert, 403)
	request(w.Peer, strings.TrimSuffix(native, "queue")+"prs?label=ao-7", prEvent, planner, 403)
	request(w.Peer, strings.TrimSuffix(native, "queue")+"prs?label=ao-7", prEvent, cert, 200)
	if result := request(w.Peer, path, `{"action":"show","task":"T-2"}`, planner, 200); !strings.Contains(result, prURL) || !strings.Contains(result, "pending") {
		t.Fatalf("desktop did not receive the PR link and CI state: %s", result)
	}
	request(w.Peer, native, `{"action":"submit","task":"T-2","revision":6,"result":"Test 1 failed.","evidence":"log1"}`, cert, 200)
	request(w.Peer, path, `{"action":"review","task":"T-2","revision":7,"approve":false,"body":"Include the test input."}`, planner, 200)
	if !strings.Contains(request(w.Peer, native, `{"action":"show","task":"T-2"}`, cert, 200), "Include the test input.") {
		t.Fatal("The agent cannot see the review.")
	}
	const otherPath = "/worker/v1/aoq-second/queue"
	request(w.Peer, otherPath, `{"action":"list"}`, cert, 404)
	request(w.Peer, otherPath, `{"action":"list"}`, planner, 200)
	request(w.Peer, otherPath, `{"action":"show","task":"T-1"}`, planner, 404)
	request(w.Peer, otherPath, `{"action":"create","title":"Other project"`+definition, cert, 200)
	if strings.Contains(request(w.Peer, path, `{"action":"list"}`, planner, 200), "Other project") {
		t.Fatal("cross-project leak")
	}
	request(w.Peer, "/worker/v1/unlinked/queue", ready, planner, 404)
	// Role changes: a chat can only ask. The Principal's desktop applies the change.
	labeled := native + "?label=ao-7"
	var me struct{ Result struct{ Actor string } }
	if err := json.Unmarshal([]byte(request(w.Peer, labeled, ready, cert, 200)), &me); err != nil || me.Result.Actor == "" {
		t.Fatalf("no chat identity: %v", err)
	}
	asked := request(w.Peer, labeled, `{"action":"role_request","agent":"`+me.Result.Actor+`","role":"planner","reason":"I plan the work."}`, cert, 200)
	if !strings.Contains(asked, `"R-1"`) || !strings.Contains(asked, `"pending"`) {
		t.Fatalf("role request: %s", asked)
	}
	request(w.Peer, labeled, `{"action":"role_request","agent":"`+me.Result.Actor+`","role":"orchestrator","reason":"Again."}`, cert, 409)
	request(w.Peer, labeled, `{"action":"role_approve","request":"R-1"}`, cert, 403)
	request(w.Peer, path, `{"action":"role_approve","request":"R-1"}`, cert, 403)
	request(w.Peer, labeled, `{"action":"role_set","agent":"`+me.Result.Actor+`","role":"planner"}`, cert, 403)
	request(w.Peer, path, `{"action":"role_approve","request":"R-9"}`, planner, 404)
	request(w.Peer, path, `{"action":"role_approve","request":"R-1"}`, planner, 200)
	request(w.Peer, path, `{"action":"role_deny","request":"R-1"}`, planner, 409)
	roles := request(w.Peer, path, `{"action":"roles"}`, planner, 200)
	if !strings.Contains(roles, `"session":"ao-7"`) || !strings.Contains(roles, `"tier":"planner"`) {
		t.Fatalf("role list: %s", roles)
	}
	request(w.Peer, path, `{"action":"create","title":"Split this task"`+definition, cert, 200)
	const split = `{"action":"split","task":"T-3","revision":1,"tasks":[{"key":"part","title":"Check one part"` + definition + `]}`
	request(w.Peer, path, split, planner, 200)
	request(w.Peer, path, `{"action":"claim","task":"T-3"}`, cert, 409)
	request(w.Peer, path, `{"action":"cancel","task":"T-3","revision":2,"reason":"Cancel this plan"}`, planner, 200)
	w.Agent = "someone-else"
	if _, err = team.OpenPilot(t.Context(), dir, "demo", []team.PilotWorker{w}); err == nil {
		t.Fatal("existing host ID changed hands")
	}
}
