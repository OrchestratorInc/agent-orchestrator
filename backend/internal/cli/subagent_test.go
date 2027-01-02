package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

// subagentServer answers for the subagents of mer-1, whose results are the JSON given for each.
func subagentServer(t *testing.T, results map[string]string, posted *map[string]any) {
	t.Helper()
	t.Setenv("AO_SESSION_ID", "mer-1")
	cfg := setConfigEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		session := func(id string) string {
			return fmt.Sprintf(`{"id":%q,"projectId":"mer","kind":"subagent","parentSessionId":"mer-1","displayName":"Review","harness":"codex","model":"actual","effort":"high","activity":{"state":"idle"}}`, id)
		}
		path := strings.TrimPrefix(r.URL.Path, "/api/v1/sessions")
		switch id, rest, _ := strings.Cut(strings.TrimPrefix(path, "/"), "/"); {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions":
			body, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(body, posted)
			_, _ = fmt.Fprintf(w, `{"session":%s}`, session("mer-2"))
		case path == "" && r.URL.Query().Get("parentSessionId") == "mer-1":
			var sessions []string
			for _, id := range []string{"mer-2", "mer-3"} {
				if results[id] != "" {
					sessions = append(sessions, session(id))
				}
			}
			_, _ = fmt.Fprintf(w, `{"sessions":[%s]}`, strings.Join(sessions, ","))
		case rest == "subagent-result" && r.URL.Query().Get("callerSessionId") == "mer-1":
			_, _ = io.WriteString(w, results[id])
		case rest == "" && results[id] != "":
			_, _ = fmt.Fprintf(w, `{"session":%s}`, session(id))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)
}

func TestSubagentWait(t *testing.T) {
	done := `{"state":"done","result":"two bugs"}`
	for _, tc := range []struct {
		name    string
		results map[string]string
		args    []string
		out     string
		code    int
	}{
		{"a named one prints its result alone", map[string]string{"mer-2": done}, []string{"mer-2"}, "two bugs\n", 0},
		{"without names it leaves out a result that had arrived", map[string]string{"mer-2": done, "mer-3": `{"state":"done","result":"old","delivered":true}`},
			nil, "## mer-2 Review (codex): done\n\ntwo bugs\n\n", 0},
		{"a named one prints although it had arrived", map[string]string{"mer-2": `{"state":"done","result":"old","delivered":true}`}, []string{"mer-2"}, "old\n", 0},
		{"nothing to wait for", map[string]string{}, nil, "(no subagents working)\n", 0},
		{"one that asks ends the wait", map[string]string{"mer-2": `{"state":"needs_input","result":"Which?"}`}, []string{"mer-2"}, "", 3},
		{"unknown outcome", map[string]string{"mer-2": `{"state":"unexpected"}`}, []string{"mer-2"}, "", 1},
		{"one that failed", map[string]string{"mer-2": `{"state":"failed","result":"usage limit"}`}, []string{"mer-2"}, "", 1},
		{"one that never finishes", map[string]string{"mer-2": `{"state":"working"}`}, []string{"mer-2", "--timeout", "200ms"}, "", 4},
	} {
		t.Run(tc.name, func(t *testing.T) {
			subagentServer(t, tc.results, nil)
			out, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"subagent", "wait"}, tc.args...)...)
			if out != tc.out || ExitCode(err) != tc.code {
				t.Fatalf("out = %q, exit = %d (%v), want %q, %d\n%s", out, ExitCode(err), err, tc.out, tc.code, errOut)
			}
		})
	}
}

func TestSubagentStartWaitsForTheResult(t *testing.T) {
	var posted map[string]any
	subagentServer(t, map[string]string{"mer-2": `{"state":"done","result":"two bugs"}`}, &posted)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }, In: strings.NewReader("review it\n")},
		"subagent", "start", "-", "--agent", "codex", "--worktree", "--wait")
	if err != nil || out != "two bugs\n" {
		t.Fatalf("out = %q, err = %v, want only the result on standard output", out, err)
	}
	want := map[string]any{"parentSessionId": "mer-1", "senderSessionId": "mer-1", "kind": "subagent", "prompt": "review it", "harness": "codex", "isolation": "worktree", "awaitResult": true}
	if !reflect.DeepEqual(posted, want) {
		t.Fatalf("posted %v, want %v", posted, want)
	}
}

func TestSubagentStartReportsResolvedSettings(t *testing.T) {
	var posted map[string]any
	subagentServer(t, map[string]string{"mer-2": `{"state":"done","result":"ok"}`}, &posted)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "subagent", "start", "review", "--agent", "codex", "--model", "alias", "--effort", "high", "--wait", "--json")
	if err != nil || posted["model"] != "alias" || posted["effort"] != "high" {
		t.Fatalf("posted %v, err %v", posted, err)
	}
	wantOutput(t, out, `"model": "actual"`, `"effort": "high"`, `"state": "done"`)
}

func TestSubagentStartFromAScriptNamesTheSession(t *testing.T) {
	var posted map[string]any
	subagentServer(t, map[string]string{"mer-2": `{"state":"done","result":"two bugs"}`, "mer-3": "{}"}, &posted)
	t.Setenv("AO_SESSION_ID", "")
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	if _, _, err := executeCLI(t, deps, "subagent", "start", "review it"); ExitCode(err) != 2 {
		t.Fatalf("with no session: %v, want a usage error", err)
	}
	out, _, err := executeCLI(t, deps, "subagent", "start", "review it", "--session", "mer-3")
	if err != nil || out != "started subagent mer-2 (codex) for mer-3. Get its result with `ao subagent wait mer-2`.\n" {
		t.Fatalf("out = %q, err = %v", out, err)
	}
	if want := map[string]any{"projectId": "mer", "parentSessionId": "mer-3", "kind": "subagent", "prompt": "review it"}; !reflect.DeepEqual(posted, want) {
		t.Fatalf("posted %v, want %v: no session sent it", posted, want)
	}
}

func TestSessionAnswer(t *testing.T) {
	const pending = `{"activities":[
		{"activityKind":"user_input","status":"pending","requestId":"q","summary":"Order","detail":{"schema":{"properties":{
			"question_0":{"type":"string","oneOf":[{"const":"s","title":"Small"},{"const":"l","title":"Large"}]},
			"question_0_custom":{"type":"string"},
			"question_1":{"type":"array","items":{"anyOf":[{"const":"Cheese"},{"const":"Corn"}]}}}}}},
		{"activityKind":"user_input","status":"pending","requestId":"c","summary":"Which color?","detail":{"schema":{"properties":{
			"color":{"type":"string","title":"Color","description":"Which color?","oneOf":[{"const":"Blue"},{"const":"Green"}]},
			"codex_other_0":{"type":"string","title":"Color — other answer or additional details","description":"Which color?"}}}}},
		{"activityKind":"approval","status":"pending","requestId":"a","summary":"rm","detail":{"decisions":[{"id":"allow","label":"Allow Once"}]}}]}`
	for _, tc := range []struct {
		name, session string
		args          []string
		path, body    string
		code          int
	}{
		{"choices by title", "mer-1", []string{"small", "corn, cheese", "--request", "q"}, "inputs/q", `{"action":"accept","content":{"question_0":"s","question_1":["Corn","Cheese"]}}`, 0},
		{"own words", "mer-1", []string{"Medium", "Corn", "--request", "q"}, "inputs/q", `{"action":"accept","content":{"question_0_custom":"Medium","question_1":["Corn"]}}`, 0},
		{"a Codex choice", "mer-1", []string{"green", "--request", "c"}, "inputs/c", `{"action":"accept","content":{"color":"Green"}}`, 0},
		{"own words to Codex", "mer-1", []string{"Red", "--request", "c"}, "inputs/c", `{"action":"accept","content":{"codex_other_0":"Red"}}`, 0},
		{"no such choice", "mer-1", []string{"Small", "Olives", "--request", "q"}, "", "", 2},
		{"too few answers", "mer-1", []string{"Small", "--request", "q"}, "", "", 2},
		{"several wait", "mer-1", []string{"Small", "Corn"}, "", "", 2},
		{"a person approves", "", []string{"allow once", "--request", "a"}, "approvals/a", `{"decisionId":"allow"}`, 0},
		{"an agent does not", "mer-1", []string{"allow", "--request", "a"}, "", "", 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AO_SESSION_ID", tc.session)
			cfg := setConfigEnv(t)
			var path, body string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodGet {
					_, _ = io.WriteString(w, pending)
					return
				}
				if suffix, ok := strings.CutPrefix(r.URL.Path, "/api/v1/sessions/mer-2/conversation/"); ok {
					raw, _ := io.ReadAll(r.Body)
					path, body = suffix, string(raw)
					w.WriteHeader(http.StatusNoContent)
				}
			}))
			defer srv.Close()
			writeRunFileFor(t, cfg, srv)
			_, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"session", "answer", "mer-2"}, tc.args...)...)
			if strings.TrimSuffix(path, "/resolve") != tc.path || body != tc.body || ExitCode(err) != tc.code {
				t.Fatalf("posted %s %s, exit %d (%v), want %s %s, %d", path, body, ExitCode(err), err, tc.path, tc.body, tc.code)
			}
		})
	}
}

func TestSessionAnswerLeavesApprovalsInCloudToTheServer(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "mer-1")
	var posted []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			_, _ = io.WriteString(w, `{"activities":[{"activityKind":"approval","status":"pending","requestId":"a","summary":"make deploy","detail":{"decisions":[{"id":"yes","label":"Allow"},{"id":"no","label":"Reject"}]}}]}`)
			return
		}
		if raw, _ := io.ReadAll(r.Body); strings.HasPrefix(r.URL.Path, "/api/v1/sessions/") {
			posted = append(posted, r.URL.Path+" "+string(raw))
		}
		if strings.Contains(r.URL.Path, "/theirs/") {
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"error":"forbidden","code":"FORBIDDEN","message":"the user answers this one"}`)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	if err := runfile.Write(cfg.runFile, runfile.Info{PID: os.Getpid(), Port: serverPort(t, srv.URL), StartedAt: time.Unix(100, 0).UTC(), Hosted: true}); err != nil {
		t.Fatal(err)
	}
	for _, answer := range []string{"yes", "reject"} {
		if _, _, err := executeCLI(t, Deps{}, "session", "answer", "mine", "--request", "a", answer); err != nil {
			t.Fatalf("answer %s: %v", answer, err)
		}
	}
	if _, _, err := executeCLI(t, Deps{}, "session", "answer", "mine", "--request", "a", "always"); ExitCode(err) != 2 {
		t.Fatalf("a choice the request does not offer: %v", err)
	}
	if _, _, err := executeCLI(t, Deps{}, "session", "answer", "theirs", "--request", "a", "yes"); err == nil || !strings.Contains(err.Error(), "the user answers this one") {
		t.Fatalf("the server's refusal: %v", err)
	}
	const path = "/conversation/approvals/a/resolve "
	if want := []string{"/api/v1/sessions/mine" + path + `{"decisionId":"yes"}`, "/api/v1/sessions/mine" + path + `{"decisionId":"no"}`, "/api/v1/sessions/theirs" + path + `{"decisionId":"yes"}`}; !slices.Equal(posted, want) {
		t.Fatalf("posted %q, want %q", posted, want)
	}
}

// A session waits while its subagent asks, so the question is found, and answered, through the session.
func TestSessionAnswerFindsASubagentsQuestion(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	cfg := setConfigEnv(t)
	var answered string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/v1/sessions/mer-1/conversation":
			_, _ = io.WriteString(w, `{"activities":[]}`)
		case r.URL.Path == "/api/v1/sessions" && r.URL.Query().Get("parentSessionId") == "mer-1":
			_, _ = io.WriteString(w, `{"sessions":[{"id":"mer-2","kind":"subagent","activity":{"state":"idle"}},{"id":"mer-3","kind":"subagent","activity":{"state":"waiting_input"}}]}`)
		case r.URL.Path == "/api/v1/sessions/mer-3/conversation":
			_, _ = io.WriteString(w, `{"activities":[{"activityKind":"user_input","status":"pending","requestId":"q","detail":{"message":"Which?","schema":{"properties":{"pick":{"type":"string"}}}}}]}`)
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/"):
			answered = r.URL.Path
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	if out, _, err := executeCLI(t, deps, "session", "answer", "mer-1"); err != nil || !strings.HasPrefix(out, "mer-3, a subagent of mer-1, asks: Which?") {
		t.Fatalf("out = %q, err = %v", out, err)
	}
	if _, _, err := executeCLI(t, deps, "session", "answer", "mer-1", "Blue"); err != nil || answered != "/api/v1/sessions/mer-3/conversation/inputs/q/resolve" {
		t.Fatalf("answered %q, err = %v; want it sent to the subagent", answered, err)
	}
}

func TestSessionAnswerSendsPicksAndOwnWords(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "")
	cfg := setConfigEnv(t)
	own := `,"question_0_custom":{"type":"string"}`
	var posted string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/inputs/q/resolve") {
			body, _ := io.ReadAll(r.Body)
			posted = strings.TrimSpace(string(body))
			w.WriteHeader(http.StatusNoContent)
			return
		}
		_, _ = io.WriteString(w, `{"activities":[{"activityKind":"user_input","status":"pending","requestId":"q","detail":{"schema":{"properties":{"question_0":{"type":"array","items":{"anyOf":[{"const":"Lint"},{"const":"Tests"}]}}`+own+`}}}}]}`)
	}))
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)
	deps := Deps{ProcessAlive: func(int) bool { return true }}
	for answer, want := range map[string]string{
		"Lint, Tests, also types,and docs": `{"action":"accept","content":{"question_0":["Lint","Tests"],"question_0_custom":"also types,and docs"}}`,
		"Lint,Tests,":                      `{"action":"accept","content":{"question_0":["Lint","Tests"]}}`,
		"also types, and docs":             `{"action":"accept","content":{"question_0_custom":"also types, and docs"}}`,
	} {
		if _, _, err := executeCLI(t, deps, "session", "answer", "mer-1", answer); err != nil || posted != want {
			t.Errorf("answer %q posted %s, err = %v; want %s", answer, posted, err, want)
		}
	}
	own, posted = "", ""
	if _, _, err := executeCLI(t, deps, "session", "answer", "mer-1", "Lint,also types"); ExitCode(err) != 2 || posted != "" {
		t.Fatalf("own words a question does not take: posted %q, err = %v; want a usage error", posted, err)
	}
}
