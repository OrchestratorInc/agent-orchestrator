package daemon

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/mobilebridge"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/linkedproject"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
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
	save(mobilebridge.State{AccountTokenHash: hash, ProjectSync: true})
	if account, ready := cloud.Account(); account != hash || !ready || !cloud.Connected() {
		t.Fatalf("connected with remote access off: %q, %v", account, ready)
	}
	if _, err := sync(); err != nil || calls != 1 {
		t.Fatalf("connected with remote access off: %v after %d calls", err, calls)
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
		{http.StatusUnauthorized, `{"code":"unauthorized","message":"Invalid host credential."}`, false, "COMPUTER_SIGN_IN_REFUSED"},
		{http.StatusUnauthorized, "<html>", false, "CLOUD_REFUSED"},
		{http.StatusRequestEntityTooLarge, `{"code":"request_too_large","message":"too large"}`, false, "request_too_large"},
		{http.StatusRequestEntityTooLarge, "<html>", false, "REQUEST_TOO_LARGE"},
		{http.StatusUnprocessableEntity, `{"code":"validation_error","message":"bad card"}`, false, "validation_error"},
		{http.StatusForbidden, "<html>", false, "CLOUD_REFUSED"},
		{http.StatusRequestTimeout, "", false, ""},
		{http.StatusBadGateway, "<html>", false, ""},
	} {
		status, answer = tc.status, tc.answer
		_, err := sync()
		refusal := &apierr.Error{}
		errors.As(err, &refusal)
		if err == nil || errors.Is(err, linkedproject.ErrUnsupported) != tc.unsupported || refusal.Code != tc.code || errors.Is(err, linkedproject.ErrNotListed) != (tc.code == "COMPUTER_SIGN_IN_REFUSED") {
			t.Errorf("%d %s: %v", tc.status, tc.answer, err)
		}
	}
}

type placeSender struct {
	err      error
	restarts bool
	// start is what starting the agent returns; nil makes the next send arrive.
	start error
	sent  *[]string
}

func (s placeSender) SendWithClientMessageID(_ context.Context, _ domain.SessionID, _, messageID string) error {
	if s.sent == nil {
		return s.err
	}
	*s.sent = append(*s.sent, messageID)
	if len(*s.sent) > 1 {
		return nil
	}
	return s.err
}

func (s placeSender) RestartPending(domain.SessionID) bool { return s.restarts }

func (s placeSender) StartForMessage(context.Context, domain.SessionID) error { return s.start }

func TestDeliverPlaceMessageSaysWhenTheSessionGotNothing(t *testing.T) {
	unknown := errors.New("write to the terminal: broken pipe")
	for err, want := range map[error]error{
		nil:                                             nil,
		sessionmanager.ErrNotFound:                      linkedproject.ErrSessionEnded,
		sessionmanager.ErrTerminated:                    linkedproject.ErrSessionEnded,
		sessionmanager.ErrAgentExited:                   linkedproject.ErrAgentExited,
		chatsvc.ErrNoController:                         linkedproject.ErrAgentExited,
		sessionmanager.ErrAwaitingDecision:              linkedproject.ErrNotYet,
		sessionmanager.ErrComposerBusy:                  linkedproject.ErrNotYet,
		sessionmanager.ErrStartupPending:                linkedproject.ErrNotYet,
		sessionmanager.ErrOperationInProgress:           linkedproject.ErrNotYet,
		sessionmanager.ErrInterfaceTransitionInProgress: linkedproject.ErrNotYet,
		chatsvc.ErrControllerHandoff:                    linkedproject.ErrNotYet,
		ports.ErrDeliveryUnconfirmed:                    ports.ErrDeliveryUnconfirmed,
		unknown:                                         unknown,
	} {
		sent := err
		if err != nil {
			sent = errors.Errorf("send web-1: %w", err)
		}
		got := deliverPlaceMessage(placeSender{err: sent, start: sessionmanager.ErrAgentExited})(context.Background(), "web-1", "hi", "m1")
		if !errors.Is(got, want) || (got == nil) != (want == nil) {
			t.Errorf("%v: %v, want %v", err, got, want)
		}
		for _, meaning := range []error{linkedproject.ErrSessionEnded, linkedproject.ErrAgentExited, linkedproject.ErrNotYet} {
			if errors.Is(got, meaning) != errors.Is(want, meaning) {
				t.Errorf("%v also means %v", err, meaning)
			}
		}
	}
}

func TestAMessageWaitsForAnAgentThatAORestarts(t *testing.T) {
	for sent, want := range map[error]error{
		sessionmanager.ErrAgentExited: linkedproject.ErrNotYet,
		chatsvc.ErrNoController:       linkedproject.ErrNotYet,
		sessionmanager.ErrTerminated:  linkedproject.ErrSessionEnded,
	} {
		got := deliverPlaceMessage(placeSender{err: sent, restarts: true})(context.Background(), "web-1", "hi", "m1")
		if !errors.Is(got, want) || errors.Is(got, linkedproject.ErrAgentExited) {
			t.Errorf("%v: %v, want %v", sent, got, want)
		}
	}
}

func TestAMessageStartsAnAgentThatStoppedWithTheComputer(t *testing.T) {
	for _, tc := range []struct {
		start, want error
		sends       int
	}{
		{nil, nil, 2},
		{errors.New("the agent did not start within 10 s"), linkedproject.ErrNotYet, 1},
		{sessionmanager.ErrOperationInProgress, linkedproject.ErrNotYet, 1},
		{sessionmanager.ErrAgentExited, linkedproject.ErrAgentExited, 1},
	} {
		var sent []string
		got := deliverPlaceMessage(placeSender{err: chatsvc.ErrNoController, start: tc.start, sent: &sent})(context.Background(), "web-1", "hi", "m1")
		if !errors.Is(got, tc.want) || (got == nil) != (tc.want == nil) || len(sent) != tc.sends || errors.Is(got, linkedproject.ErrNotYet) && errors.Is(got, linkedproject.ErrAgentExited) {
			t.Errorf("start %v: %v after %d sends, want %v after %d", tc.start, got, len(sent), tc.want, tc.sends)
		}
		for _, id := range sent {
			if id != "m1" {
				t.Errorf("sent under id %q", id)
			}
		}
	}
}

func TestAMessageThatAOCloudRefusedIsNotSentAgain(t *testing.T) {
	path := mobilebridge.Path(t.TempDir())
	if err := mobilebridge.Save(path, mobilebridge.State{Enabled: true, Password: "secret12", AccountTokenHash: strings.Repeat("a", 64)}); err != nil {
		t.Fatal(err)
	}
	store := sqlitetest.MustOpen(t)
	ctx := context.Background()
	if err := store.UpsertProject(ctx, domain.ProjectRecord{ID: "web", Path: "/repo/web", RegisteredAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	link := domain.ProjectLink{ProjectID: "web", OrgID: "org", CloudProjectID: "P", LinkedAt: time.Now(), SyncedAt: time.Now()}
	if err := store.SaveProjectLink(ctx, link, []domain.SessionCard{{ID: "s1", Place: domain.PlaceCloud}}); err != nil {
		t.Fatal(err)
	}
	calls, status := 0, 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		w.WriteHeader(status)
	}))
	defer srv.Close()
	places := linkedproject.New(linkedproject.Deps{Store: store, HostID: "h_test",
		Cloud: cloudProjects{client: srv.Client(), controlPlaneURL: srv.URL, hostID: "h_test", statePath: path}})
	for code, want := range map[int]int{401: 1, 403: 1, 404: 1, 409: 1, 413: 1, 422: 1, 429: 1, 500: 2, 503: 2} {
		calls, status = 0, code
		_, err := places.Send(ctx, linkedproject.Outgoing{To: "s1", Text: "hi"})
		if refusal := (*apierr.Error)(nil); !errors.As(err, &refusal) || (want == 1) == (refusal.Code == "CLOUD_UNREACHABLE") || calls != want {
			t.Errorf("HTTP %d: %v after %d calls, want %d", code, err, calls, want)
		}
	}
}
