package cli

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestTaskCLIFromChat(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_PROJECT_ID", "p")
	t.Setenv("AO_SESSION_ID", "session-alice")
	t.Setenv("AO_TEAM_SESSION_CREDENTIAL", "session-proof")
	t.Setenv("AO_TASK_CLI", "1")
	srv, capture := teamServer(t, `{"version":1,"actor":"alice"}`)
	writeRunFileFor(t, cfg, srv)
	call := func(args ...string) mcpReply {
		return runMCP(t, mcpCall("task_cli", map[string]any{"args": args}))[0]
	}
	got := call("ready")
	if got.Result.IsError || len(got.Result.Content) != 1 || !strings.Contains(got.Result.Content[0].Text, "alice") || !strings.Contains(capture.body, `"action":"ready"`) {
		t.Fatalf("chat CLI: %+v %s", got, capture.body)
	}
	for _, args := range [][]string{{"ready", "--project", "other"}, {"team", "act", "queue"}, {"daemon"}, {"claim"}} {
		if !call(args...).Result.IsError {
			t.Fatalf("unexpectedly allowed %v", args)
		}
	}
	t.Setenv("AO_TASK_CLI", "")
	if !call("ready").Result.IsError {
		t.Fatal("unlinked chat has a task tool")
	}
}

func TestTaskAgentCommands(t *testing.T) {
	tests := []struct {
		args    string
		payload string
	}{
		{"create test --priority P0 --hosts pc,server --after T-1,T-2 --parent T-3 --review bob", `{"action":"create","title":"test","priority":"P0","hosts":["pc","server"],"after":["T-1","T-2"],"parent":"T-3","review":"bob"}`},
		{"edit T-1 --rev 1 --definition {\"type\":\"discovery\"} --ste-reviewed", `{"action":"edit","task":"T-1","revision":1,"definition":{"type":"discovery"},"ste_reviewed":true}`},
		{"create test --assessment {\"judgement\":\"low\",\"risk\":\"high\",\"scope\":\"large\",\"reason\":\"x\"}", `{"action":"create","title":"test","assessment":{"judgement":"low","risk":"high","scope":"large","reason":"x"}}`},
		{"edit T-1 --rev 2 --assessment {\"risk\":\"high\"}", `{"action":"edit","task":"T-1","revision":2,"assessment":{"risk":"high"}}`},
		{"create plan --summary", `{"action":"create","title":"plan","summary":true}`},
		{"batch [{\"key\":\"a\",\"title\":\"plan\"}]", `{"action":"batch","tasks":[{"key":"a","title":"plan"}]}`},
		{"split T-7 [{\"key\":\"a\",\"title\":\"part\"}] --rev 2 --request-id split-1", `{"action":"split","task":"T-7","revision":2,"tasks":[{"key":"a","title":"part"}],"request_id":"split-1"}`},
		{"tree T-1 --limit 10 --depth 2 --offset 1", `{"action":"tree","task":"T-1","limit":10,"depth":2,"offset":1}`},
		{"edit T-2 --rev 3 --brief build --acceptance green --source chat/1", `{"action":"edit","task":"T-2","revision":3,"brief":"build","acceptance":"green","source":"chat/1"}`},
		{"edit T-1 --rev 4 --priority P1", `{"action":"edit","task":"T-1","revision":4,"priority":"P1"}`},
		{"move T-1 --rev 3 --parent root", `{"action":"move","task":"T-1","revision":3,"parent":null}`},
		{"tree", `{"action":"tree"}`}, {"tree T-1", `{"action":"tree","task":"T-1"}`},
		{"list --state open --owner any", `{"action":"list","state":"open","owner":"any"}`},
		{"ready --owner me", `{"action":"ready","owner":"me"}`},
		{"why T-1", `{"action":"why","task":"T-1"}`},
		{"show T-1", `{"action":"show","task":"T-1"}`},
		{"deps T-3 --reverse --transitive", `{"action":"deps","task":"T-3","reverse":true,"transitive":true}`},
		{"deps add T-3 T-1 --rev 2", `{"action":"dep_add","task":"T-3","prerequisite":"T-1","revision":2}`},
		{"deps remove T-3 T-1 --rev 3", `{"action":"dep_remove","task":"T-3","prerequisite":"T-1","revision":3}`},
		{"next --request-id pick", `{"action":"next","request_id":"pick"}`},
		{"claim T-1", `{"action":"claim","task":"T-1"}`},
		{"release T-1 --rev 2 --reason blocked", `{"action":"release","task":"T-1","revision":2,"reason":"blocked"}`},
		{"submit T-1 --rev 2 --result done --evidence ci/11", `{"action":"submit","task":"T-1","revision":2,"result":"done","evidence":"ci/11"}`},
		{"submit T-1 --rev 2 --result done --pr https://github.com/o/r/pull/1", `{"action":"submit","task":"T-1","revision":2,"result":"done","pr":"https://github.com/o/r/pull/1"}`},
		{"link-pr T-1 https://github.com/o/r/pull/1", `{"action":"link_pr","task":"T-1","url":"https://github.com/o/r/pull/1"}`},
		{"unlink-pr T-1 https://github.com/o/r/pull/1", `{"action":"unlink_pr","task":"T-1","url":"https://github.com/o/r/pull/1"}`},
		{"review T-1 --return --body retry --rev 3", `{"action":"review","task":"T-1","revision":3,"approve":false,"body":"retry"}`},
		{"post T-1 --to bob --body test", `{"action":"post","task":"T-1","to":"bob","body":"test"}`},
		{"reply M-1 --body yes", `{"action":"reply","message":"M-1","body":"yes"}`},
		{"thread T-1 --root M-1", `{"action":"thread","task":"T-1","root":"M-1"}`},
		{"inbox --unread", `{"action":"inbox","unread":true}`},
		{"ack M-1", `{"action":"ack","message":"M-1"}`},
		{"role list", `{"action":"roles"}`},
		{"guide", `{"action":"guide"}`},
		{"role request codex-1 planner --reason plans --request-id r1", `{"action":"role_request","agent":"codex-1","role":"planner","reason":"plans","request_id":"r1"}`},
		{"role set orchestrator --agent codex-1", `{"action":"role_set","role":"orchestrator","agent":"codex-1"}`},
		{"role set planner --host pc --session ao-7", `{"action":"role_set","role":"planner","host":"pc","session":"ao-7"}`},
		{"role approve R-1", `{"action":"role_approve","request":"R-1"}`},
		{"role deny R-1 --reason later", `{"action":"role_deny","request":"R-1","reason":"later"}`},
	}
	for _, tt := range tests {
		t.Run(tt.args, func(t *testing.T) {
			cfg := setConfigEnv(t)
			t.Setenv("AO_PROJECT_ID", "p")
			t.Setenv("AO_SESSION_ID", "session-alice")
			srv, capture := teamServer(t, `{"version":1,"ok":true}`)
			writeRunFileFor(t, cfg, srv)
			out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"task", "--json"}, strings.Fields(tt.args)...)...)
			if err != nil || !json.Valid([]byte(out)) {
				t.Fatalf("task: %v %s", err, out)
			}
			var want, got map[string]any
			if err := json.Unmarshal([]byte(tt.payload), &want); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(capture.body), &got); err != nil {
				t.Fatal(err)
			}
			if got["sessionId"] != "session-alice" || got["operation"] != "queue" || !reflect.DeepEqual(got["arguments"], want) {
				t.Fatalf("wrong task request: %s", capture.body)
			}
		})
	}
}

func TestTaskRejectsInvalidArguments(t *testing.T) {
	setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "agent-1")
	for _, args := range []string{"task claim", "task submit T-1 --rev 1", "task deps add T-1", "task move T-1 --rev 0", "task review T-1 --rev 1 --return --approve --body no", "task edit T-1 --rev 1", "task create x --assessment []", "task edit T-1 --rev 1 --assessment nope", "task claim T-1 --host fake", "team act queue", "task role request codex-1 planner", "task role request codex-1", "task role approve"} {
		_, _, err := executeCLI(t, Deps{}, strings.Fields(args)...)
		var misuse usageError
		if !errors.As(err, &misuse) {
			t.Errorf("%s: expected usage error, got %v", args, err)
		}
	}
	t.Setenv("AO_SESSION_ID", "")
	if _, _, err := executeCLI(t, Deps{}, "task", "next"); err == nil || !strings.Contains(err.Error(), "managed") {
		t.Fatalf("unmanaged session: %v", err)
	}
}

func TestTaskConflictIncludesRequestIdentity(t *testing.T) {
	cfg := setConfigEnv(t)
	t.Setenv("AO_SESSION_ID", "session-alice")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/v1/projects/p" {
			_, _ = io.WriteString(w, `{"project":{"id":"p","name":"P"}}`)
			return
		}
		w.WriteHeader(http.StatusConflict)
		_, _ = io.WriteString(w, `{"message":"Already claimed","code":"TASK_TAKEN","requestId":"req-7","details":{"revision":4}}`)
	}))
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)
	out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "task", "claim", "T-1", "--project", "p", "--json")
	if err == nil || !strings.Contains(out, "TASK_TAKEN") || !strings.Contains(out, "req-7") || !strings.Contains(out, `"revision":4`) || !json.Valid([]byte(out)) {
		t.Fatalf("lost conflict: %v %s", err, out)
	}
}
