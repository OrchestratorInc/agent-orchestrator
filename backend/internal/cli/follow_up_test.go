package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFollowUpNeedsWhoAskedForIt(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "orch-1")
	cfg := setConfigEnv(t)
	var got []followUpAPIRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/follow-ups") {
			return
		}
		var req followUpAPIRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		got = append(got, req)
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"id":"fu_1","kind":"timer","status":"open","targetKind":"worker","requestedBy":"`+req.RequestedBy+`"}`)
	}))
	defer srv.Close()
	writeRunFileFor(t, cfg, srv)
	run := func(args ...string) (string, error) {
		out, _, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, append([]string{"follow-up"}, args...)...)
		return out, err
	}
	forms := [][]string{
		{"in", "2h", "check it"},
		{"in", "2h", "--user", "--unless", "user_replied", "nudge"},
		{"watch", "ao-12", "--state", "done", "review it"},
		{"watch", "--user", "--state", "user_returned", "summary"},
		{"watch", "--pr", "acme/web#42", "--state", "closed", "tell them"},
	}
	for _, form := range forms {
		for _, bad := range [][]string{nil, {"--requested-by", "me"}} {
			if _, err := run(append(form, bad...)...); err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "the user asked for it") {
				t.Errorf("%v %v: err = %v; want usage explaining both values", form, bad, err)
			}
		}
	}
	if len(got) != 0 {
		t.Fatalf("a refused command reached the daemon: %+v", got)
	}
	for _, form := range forms {
		for by, label := range map[string]string{"user": "[asked for by the user]", "orchestrator": "[your own, hidden from the user]"} {
			out, err := run(append(form, "--requested-by", by)...)
			if err != nil || got[len(got)-1].RequestedBy != by || !strings.Contains(out, label) {
				t.Errorf("%v by %s: out %q, err %v, sent %+v", form, by, out, err, got)
			}
		}
	}
}
