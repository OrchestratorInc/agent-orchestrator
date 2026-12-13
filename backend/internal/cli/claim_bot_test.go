package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

// A bot's worker has no project: a PR number goes to the daemon as is, which
// resolves it against the worker's repos, and no project is looked up.
func TestSessionClaimPR_BotWorkerSendsNumberWithoutProject(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "b-1")
	cfg := setConfigEnv(t)
	log := &sessionRequestLog{}
	var claimed claimPRRequest
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		log.append(r)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/sessions/b-1":
			_, _ = io.WriteString(w, `{"session":`+sessionJSON("b-1", "", "worker", "working", false)+`}`)
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/sessions/b-1/pr/claim":
			_ = json.NewDecoder(r.Body).Decode(&claimed)
			_, _ = io.WriteString(w, `{"ok":true,"sessionId":"b-1","prs":[{"url":"https://github.com/acme/api/pull/142","number":142,"state":"open","ci":"passing","review":"review_required","mergeability":"mergeable","reviewComments":false,"updatedAt":"2026-06-04T12:00:00Z"}],"branchChanged":false}`)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	writeRunFileFor(t, cfg, srv)

	if _, errOut, err := executeCLI(t, Deps{ProcessAlive: func(int) bool { return true }}, "session", "claim-pr", "#142"); err != nil {
		t.Fatalf("claim-pr failed: %v stderr=%s", err, errOut)
	}
	if claimed.PR != "142" {
		t.Fatalf("claimed ref = %q, want the number for the daemon to resolve", claimed.PR)
	}
	want := []string{"GET /api/v1/sessions/b-1", "POST /api/v1/sessions/b-1/pr/claim"}
	if got := log.all(); !reflect.DeepEqual(got, want) {
		t.Fatalf("requests=%#v want %#v", got, want)
	}
}
