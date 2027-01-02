package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSlackSend(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "orch-1")
	cfg := setConfigEnv(t)
	var got []slackSendRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/sessions/orch-1/slack-messages" {
			return
		}
		var req slackSendRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		got = append(got, req)
		_, _ = io.WriteString(w, `{"to":"`+req.To+`"}`)
	}))
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)
	run := func(args ...string) (string, error) {
		out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"slack", "send"}, args...)...)
		return out, err
	}
	for _, bad := range [][]string{{"hi"}, {"--to", "me"}, {"--to", "me", " "}} {
		if _, err := run(bad...); err == nil || ExitCode(err) != 2 {
			t.Errorf("%v: err = %v; want a usage error", bad, err)
		}
	}
	if len(got) != 0 {
		t.Fatalf("a refused command reached the daemon: %+v", got)
	}
	for to, want := range map[string]string{"#dev": "Sent to #dev\n", "me": "Sent to you in Slack\n"} {
		out, err := run("--to", to, "It", "works")
		if err != nil || out != want || got[len(got)-1] != (slackSendRequest{To: to, Text: "It works"}) {
			t.Errorf("--to %s: out %q, err %v, sent %+v", to, out, err, got)
		}
	}
}
