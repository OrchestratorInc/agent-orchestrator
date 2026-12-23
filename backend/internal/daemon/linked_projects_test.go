package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/linkedproject"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

func TestCloudProjectsUsesThisMachinesCredential(t *testing.T) {
	path, hash := mobilebridge.Path(t.TempDir()), strings.Repeat("a", 64)
	save := func(state mobilebridge.State) {
		t.Helper()
		if err := mobilebridge.Save(path, state); err != nil {
			t.Fatal(err)
		}
	}
	calls := 0
	status, answer := http.StatusOK, `{"projects":[{"localProjectId":"web","status":"ok"}],"syncAfterSeconds":300}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		var body map[string]json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if r.Method != http.MethodPost || r.URL.Path != "/api/cloud/v1/remote-hosts/h_test/projects/sync" || !strings.Contains(r.Header.Get("Authorization"), hash) || string(body["projects"]) != "[]" {
			t.Errorf("%s %s %q %s", r.Method, r.URL.Path, r.Header.Get("Authorization"), body)
		}
		w.WriteHeader(status)
		_, _ = w.Write([]byte(answer))
	}))
	defer srv.Close()
	cloud := cloudProjects{client: srv.Client(), controlPlaneURL: srv.URL, hostID: "h_test", statePath: path}
	sync := func() (linkedproject.SyncAnswer, error) {
		return cloud.Sync(context.Background(), linkedproject.SyncInput{Projects: []linkedproject.ProjectInput{}})
	}

	if account, ready := cloud.Account(); account != "" || ready {
		t.Fatalf("a computer nobody signed in: %q, %v", account, ready)
	}
	save(mobilebridge.State{Password: "secret12", AccountTokenHash: hash})
	if account, ready := cloud.Account(); account != hash || ready {
		t.Fatalf("remote access off: %q, %v", account, ready)
	}
	if _, err := sync(); err == nil || calls != 0 {
		t.Fatalf("remote access off: %v after %d calls", err, calls)
	}
	save(mobilebridge.State{Enabled: true, Password: "secret12", AccountTokenHash: hash})
	if account, ready := cloud.Account(); account != hash || !ready {
		t.Fatalf("remote access on: %q, %v", account, ready)
	}
	if got, err := sync(); err != nil || got.SyncAfterSeconds != 300 || got.Projects[0].LocalProjectID != "web" || got.Projects[0].Sessions != nil {
		t.Fatalf("answer %+v, %v", got, err)
	}

	for _, tc := range []struct {
		status      int
		answer      string
		unsupported bool
		code        string
	}{
		{http.StatusNotFound, `{"code":"PROJECT_COMPUTERS_DISABLED","message":"off"}`, true, ""},
		{http.StatusNotFound, "404 page not found", true, ""},
		{http.StatusForbidden, `{"code":"COMPUTER_ACCESS_OFF","message":"off"}`, false, "COMPUTER_ACCESS_OFF"},
		{http.StatusBadGateway, "<html>", false, ""},
	} {
		status, answer = tc.status, tc.answer
		_, err := sync()
		refusal := &apierr.Error{}
		errors.As(err, &refusal)
		if err == nil || errors.Is(err, linkedproject.ErrUnsupported) != tc.unsupported || refusal.Code != tc.code {
			t.Errorf("%d %s: %v", tc.status, tc.answer, err)
		}
	}
}

type placeSenderFunc func() error

func (f placeSenderFunc) SendWithClientMessageID(context.Context, domain.SessionID, string, string) error {
	return f()
}

func TestDeliverPlaceMessageSaysWhenNoSessionRuns(t *testing.T) {
	for err, ended := range map[error]bool{
		nil: false, sessionmanager.ErrNotFound: true, sessionmanager.ErrTerminated: true, errors.New("busy"): false,
	} {
		got := deliverPlaceMessage(placeSenderFunc(func() error { return err }))(context.Background(), "web-1", "hi", "m1")
		if errors.Is(got, linkedproject.ErrSessionEnded) != ended || (got == nil) != (err == nil) {
			t.Errorf("%v: %v", err, got)
		}
	}
}
