package session

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/hostcall"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// moveFixture is a session here and another computer's daemon.
type moveFixture struct {
	t          *testing.T
	mu         sync.Mutex
	calls      []string
	activity   domain.ActivityState
	midTurn    bool
	queued     []domain.SessionTransferMessage
	archive    string
	prepareErr error

	hostID   string // what the other computer answers as
	signedIn bool
	receive  func(attempt int) (int, string)
	receives int
	received []byte
	auth     []string
	server   *httptest.Server

	// A project: its live sessions, issue intake here and there, and a log of intake writes.
	live      []domain.Session
	failOn    domain.SessionID
	intake    domain.TrackerIntakeConfig
	there     string // the destination project's trackerIntake JSON
	putThere  string // "", "refused", or "lost"
	intakeLog []string
	intakeErr error
	// joins starts once the orchestrator has moved, as an intake poll that read the setting before the pause would.
	joins *domain.Session
}

func noStop() *hostMoveRuns { return &hostMoveRuns{beforeStop: context.Background()} }

func newMoveFixture(t *testing.T) *moveFixture {
	f := &moveFixture{t: t, hostID: "host-b", signedIn: true, activity: domain.ActivityIdle}
	f.archive = filepath.Join(t.TempDir(), "transfer.tar")
	if err := os.WriteFile(f.archive, []byte("bundle and conversation"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.receive = func(int) (int, string) {
		return http.StatusOK, `{"session":{"id":"web-b-7"},"warnings":["Could not claim a PR"],"resumed":true}`
	}
	f.server = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.server.Close)
	old, oldPoll := receiveRetries, turnPoll
	receiveRetries, turnPoll = []time.Duration{time.Millisecond, time.Millisecond}, time.Millisecond
	t.Cleanup(func() { receiveRetries, turnPoll = old, oldPoll })
	return f
}

func (f *moveFixture) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.URL.Path != "/api/v1/identity" {
		f.auth = append(f.auth, r.Header.Get("Authorization")+" "+r.Header.Get("X-AO-Expected-Host-ID"))
	}
	switch {
	case r.URL.Path == "/api/v1/identity":
		_, _ = fmt.Fprintf(w, `{"hostId":%q,"apiVersion":1}`, f.hostID)
	case r.URL.Path == "/api/v1/agents/readiness/ensure":
		auth := "authorized"
		if !f.signedIn {
			auth = "unauthorized"
		}
		_, _ = fmt.Fprintf(w, `{"agents":[{"id":"claude-code","label":"Claude Code","installation":{"state":"installed"},"authentication":{"state":%q}}]}`, auth)
	case strings.HasSuffix(r.URL.Path, "/archive") && r.Method == http.MethodPut:
		f.received, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusNoContent)
	case r.URL.Path == "/api/v1/projects/web-b" && r.Method == http.MethodGet:
		_, _ = fmt.Fprintf(w, `{"status":"ok","project":{"name":"Web","config":{"trackerIntake":%s}}}`, cmpOr(f.there, `{"enabled":false}`))
	case r.URL.Path == "/api/v1/projects/web-b" && r.Method == http.MethodPut:
		var in struct {
			Config struct {
				TrackerIntake json.RawMessage `json:"trackerIntake"`
			} `json:"config"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		f.intakeLog = append(f.intakeLog, "there "+string(in.Config.TrackerIntake))
		if f.putThere != "refused" {
			f.there = string(in.Config.TrackerIntake)
		}
		if f.putThere != "" {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = io.WriteString(w, `{"status":"ok"}`)
	case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/api/v1/sessions/transfer/") && strings.HasSuffix(r.URL.Path, "/cancel"):
		w.WriteHeader(http.StatusNoContent)
	case r.URL.Path == "/api/v1/sessions/transfer/receive":
		var in struct {
			ProjectID string `json:"projectId"`
			Transfer  struct {
				Source struct {
					SessionID string `json:"sessionId"`
				} `json:"source"`
			} `json:"transfer"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		if in.ProjectID == "" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"bad_request","code":"TRANSFER_INCOMPLETE","message":"projectId is required"}`)
			return
		}
		if domain.SessionID(in.Transfer.Source.SessionID) == f.failOn {
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"error":"conflict","code":"AGENT_AUTH_REQUIRED","message":"Claude isn't signed in on MacBook B."}`)
			return
		}
		f.receives++
		status, body := f.receive(f.receives)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	default:
		http.NotFound(w, r)
	}
}

func (f *moveFixture) note(call string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call)
}

func (f *moveFixture) Get(context.Context, domain.SessionID) (domain.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return domain.Session{Harness: domain.HarnessClaudeCode, Activity: domain.Activity{State: f.activity}}, nil
}

func (f *moveFixture) MidTurnForMove(context.Context, domain.SessionID) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.midTurn, nil
}

func (f *moveFixture) PrepareTransfer(_ context.Context, id domain.SessionID, transferID, _ string, dest domain.SessionTransferDestination, _ bool) (domain.SessionTransfer, error) {
	if f.prepareErr != nil {
		return domain.SessionTransfer{}, transferError(f.prepareErr)
	}
	if f.live != nil {
		f.note("move " + string(id))
	} else {
		f.note("prepare " + dest.HostID + " " + string(dest.ProjectID))
	}
	return domain.SessionTransfer{TransferID: transferID, Source: domain.SessionTransferSource{SessionID: id}, Branch: "ao/web-1", HeadSHA: "abc", Archive: &domain.SessionTransferArchive{Size: 23}, QueuedMessages: f.queued}, nil
}

func (f *moveFixture) TransferArchivePath(domain.SessionID, string) (string, error) {
	return f.archive, nil
}

func (f *moveFixture) CancelTransfer(context.Context, domain.SessionID, string) error {
	f.note("cancel")
	return nil
}

func (f *moveFixture) ResumeAgentQuietly(context.Context, domain.SessionID) (ResumeAgentOutcome, error) {
	f.note("resume")
	return ResumeAgentOutcome{}, nil
}

func (f *moveFixture) CommitTransfer(_ context.Context, id domain.SessionID, _ string, dest domain.SessionTransferDestination) (domain.SessionMovedTo, error) {
	if f.live == nil {
		f.note(fmt.Sprintf("commit %s %s resumed=%v", dest.HostID, dest.SessionID, dest.Resumed))
		return domain.SessionMovedTo{}, nil
	}
	// Committing ends the session here.
	f.mu.Lock()
	defer f.mu.Unlock()
	f.live = slices.DeleteFunc(f.live, func(sess domain.Session) bool { return sess.ID == id })
	if f.joins != nil && id == "web-orchestrator" {
		f.live, f.joins = append(f.live, *f.joins), nil
	}
	return domain.SessionMovedTo{}, nil
}

func (f *moveFixture) List(context.Context, ListFilter) ([]domain.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.live), nil
}

func (f *moveFixture) TrackerIntake(context.Context, domain.ProjectID) (domain.TrackerIntakeConfig, error) {
	return f.intake, nil
}

func (f *moveFixture) SetTrackerIntake(_ context.Context, _ domain.ProjectID, intake domain.TrackerIntakeConfig) error {
	f.note(fmt.Sprintf("here enabled=%v", intake.Enabled))
	if f.intakeErr != nil {
		return f.intakeErr
	}
	f.intake = intake
	return nil
}

func cmpOr(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

func (f *moveFixture) run(in HostMoveRequest) HostMoveStatus {
	in.Destination = hostcall.Host{HostID: "host-b", Label: "MacBook B", URL: f.server.URL, Token: "tok"}
	in.ProjectID, in.TransferID = "web-b", "tr0123456789"
	run := &hostMoveRun{cancel: make(chan struct{})}
	runHostMove(context.Background(), f, slog.New(slog.DiscardHandler), noStop(), "web-1", in, run)
	return run.get()
}

func TestHostMoveRunsTheAppsStepsWithTheTokenForThatComputer(t *testing.T) {
	f := newMoveFixture(t)
	st := f.run(HostMoveRequest{})

	if st.State != "done" || st.Destination.SessionID != "web-b-7" || !st.Destination.Resumed || len(st.Warnings) != 1 {
		t.Fatalf("status = %+v", st)
	}
	if want := []string{"prepare host-b web-b", "commit host-b web-b-7 resumed=true"}; strings.Join(f.calls, "|") != strings.Join(want, "|") {
		t.Fatalf("calls = %q, want %q", f.calls, want)
	}
	if string(f.received) != "bundle and conversation" {
		t.Fatalf("archive there = %q", f.received)
	}
	for _, auth := range f.auth {
		if auth != "Bearer tok host-b" {
			t.Fatalf("a call carried %q", auth)
		}
	}
}

type pendingMoveSource struct {
	*moveFixture
	pending domain.ProjectID
}

func (s *pendingMoveSource) PrepareTransfer(ctx context.Context, id domain.SessionID, tid, label string, dest domain.SessionTransferDestination, stop bool) (domain.SessionTransfer, error) {
	if s.pending != "" && s.pending != dest.ProjectID {
		return domain.SessionTransfer{}, transferError(sessionmanager.ErrTransferDestinationConflict)
	}
	s.pending = dest.ProjectID
	return s.moveFixture.PrepareTransfer(ctx, id, tid, label, dest, stop)
}

func TestHostMoveConflictingRetryKeepsSourceStopped(t *testing.T) {
	f := newMoveFixture(t)
	f.receive = func(int) (int, string) { return http.StatusBadGateway, "reply lost" }
	source := &pendingMoveSource{moveFixture: f}
	in := HostMoveRequest{Destination: hostcall.Host{HostID: f.hostID, URL: f.server.URL}, TransferID: newTransferID()}
	move := func(project domain.ProjectID) HostMoveStatus {
		in.ProjectID = project
		run := &hostMoveRun{status: HostMoveStatus{State: "moving", TransferID: in.TransferID}}
		runHostMove(t.Context(), source, slog.New(slog.DiscardHandler), noStop(), "1", in, run)
		return run.get()
	}

	if st := move("first"); st.Code != "RECEIVE_UNCONFIRMED" || f.receives == 0 || st.SourceRunning {
		t.Fatalf("expected unconfirmed receive, got %+v", st)
	}
	st := move("second")
	if st.Code != "TRANSFER_PENDING" || st.SourceRunning || slices.Contains(f.calls, "cancel") || slices.Contains(f.calls, "resume") {
		t.Fatalf("retry code = %s, source running = %v, calls = %q", st.Code, st.SourceRunning, f.calls)
	}
}

func TestHostMoveRetriesRollbackAfterLocalPreparationFails(t *testing.T) {
	f := newMoveFixture(t)
	f.prepareErr = sessionmanager.ErrTransferPending
	st := f.run(HostMoveRequest{})
	if st.Code != "TRANSFER_PENDING" || !st.SourceRunning || !slices.Equal(f.calls, []string{"cancel", "resume"}) || f.receives != 0 {
		t.Fatalf("code = %s, source running = %v, calls = %q, receives = %d", st.Code, st.SourceRunning, f.calls, f.receives)
	}
}

func TestHostMoveRefusesBeforeTheAgentHereStops(t *testing.T) {
	for _, tc := range []struct {
		name, code, message string
		setup               func(*moveFixture)
	}{
		{"another machine at the address", "HOST_MISMATCH", "MacBook B's address now reaches another machine", func(f *moveFixture) { f.hostID = "host-c" }},
		{"agent not signed in there", "AGENT_AUTH_REQUIRED", "Claude Code isn't signed in on MacBook B. Sign in there, then move the session.", func(f *moveFixture) { f.signedIn = false }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newMoveFixture(t)
			tc.setup(f)
			st := f.run(HostMoveRequest{})
			if st.State != "failed" || st.Code != tc.code || st.Error != tc.message || !st.SourceRunning {
				t.Fatalf("status = %+v", st)
			}
			if len(f.calls) != 0 {
				t.Fatalf("calls = %q, want none", f.calls)
			}
		})
	}
}

func TestHostMoveResumesTheAgentHereWhenTheOtherComputerRefuses(t *testing.T) {
	f := newMoveFixture(t)
	f.receive = func(int) (int, string) {
		return http.StatusConflict, `{"error":"conflict","code":"TRANSFER_BRANCH_DIVERGED","message":"ao/web-1 there has commits this one lacks"}`
	}
	st := f.run(HostMoveRequest{})

	if st.State != "failed" || st.Code != "TRANSFER_BRANCH_DIVERGED" || !st.SourceRunning {
		t.Fatalf("status = %+v", st)
	}
	if want := "prepare host-b web-b|cancel|resume"; strings.Join(f.calls, "|") != want {
		t.Fatalf("calls = %q, want %q", f.calls, want)
	}
}

func TestHostMoveAsksAgainBeforeLeavingTheMovePending(t *testing.T) {
	f := newMoveFixture(t)
	f.receive = func(attempt int) (int, string) {
		if attempt < 3 {
			return http.StatusBadGateway, "tunnel error page"
		}
		return http.StatusOK, `{"session":{"id":"web-b-7"},"resumed":false}`
	}
	if st := f.run(HostMoveRequest{}); st.State != "done" || f.receives != 3 {
		t.Fatalf("status = %+v after %d receives", st, f.receives)
	}

	f = newMoveFixture(t)
	f.receive = func(int) (int, string) { return http.StatusBadGateway, "tunnel error page" }
	st := f.run(HostMoveRequest{})
	// The session may run there already, so nothing here is cancelled or resumed.
	if st.State != "failed" || st.Code != "RECEIVE_UNCONFIRMED" || strings.Join(f.calls, "|") != "prepare host-b web-b" {
		t.Fatalf("status = %+v, calls = %q", st, f.calls)
	}
}

func TestHostMoveKeepsSourceStoppedWhenCopyRecoveryIsUnconfirmed(t *testing.T) {
	f := newMoveFixture(t)
	f.archive = filepath.Join(t.TempDir(), "missing")
	f.receive = func(int) (int, string) { return http.StatusBadGateway, "tunnel error page" }
	st := f.run(HostMoveRequest{})
	if st.Code != "RECEIVE_UNCONFIRMED" || strings.Join(f.calls, "|") != "prepare host-b web-b" {
		t.Fatalf("status = %+v, calls = %q", st, f.calls)
	}
}

func TestHostMoveAfterTheTurnWaitsAndCanBeCancelled(t *testing.T) {
	f := newMoveFixture(t)
	f.midTurn = true
	done := make(chan HostMoveStatus)
	go func() { done <- f.run(HostMoveRequest{AfterTurn: true}) }()
	time.Sleep(20 * time.Millisecond)
	if len(f.calls) != 0 {
		t.Fatalf("moved during the turn: %q", f.calls)
	}
	f.mu.Lock()
	f.midTurn = false
	f.mu.Unlock()
	if st := <-done; st.State != "done" {
		t.Fatalf("status = %+v", st)
	}

	f = newMoveFixture(t)
	f.midTurn = true
	run := &hostMoveRun{cancel: make(chan struct{}), status: HostMoveStatus{State: "waiting"}}
	finished := make(chan struct{})
	go func() {
		runHostMove(context.Background(), f, slog.New(slog.DiscardHandler), noStop(), "web-1", HostMoveRequest{AfterTurn: true, Destination: hostcall.Host{HostID: "host-b", URL: f.server.URL, Token: "tok"}, ProjectID: "web-b"}, run)
		close(finished)
	}()
	close(run.cancel)
	<-finished
	if len(f.calls) != 0 {
		t.Fatalf("calls = %q, want none", f.calls)
	}
}

type cancelOnIdleRead struct {
	*moveFixture
	cancel func()
}

func (s *cancelOnIdleRead) MidTurnForMove(ctx context.Context, id domain.SessionID) (bool, error) {
	busy, err := s.moveFixture.MidTurnForMove(ctx, id)
	if s.cancel != nil {
		s.cancel()
		s.cancel = nil
	}
	return busy, err
}

func TestHostMoveHonorsCancellationDuringIdleRead(t *testing.T) {
	f := newMoveFixture(t)
	var svc Service
	const id domain.SessionID = "1"
	run := &hostMoveRun{cancel: make(chan struct{}), status: HostMoveStatus{State: "waiting"}}
	svc.hostMoves.Store(id, run)
	source := &cancelOnIdleRead{moveFixture: f, cancel: func() {
		if err := svc.CancelHostMove(t.Context(), id, ""); err != nil {
			t.Fatal(err)
		}
	}}
	in := HostMoveRequest{AfterTurn: true, Destination: hostcall.Host{HostID: f.hostID, URL: f.server.URL}, ProjectID: "p", TransferID: newTransferID()}
	runHostMove(t.Context(), source, slog.New(slog.DiscardHandler), noStop(), id, in, run)
	if st := run.get(); st.State != "failed" || st.Code != "MOVE_CANCELLED" || len(f.calls) != 0 || f.receives != 0 {
		t.Fatalf("state = %s, code = %s, calls = %q, receives = %d", st.State, st.Code, f.calls, f.receives)
	}
}

func TestStopSendsAMoveBackBeforeItCopiesAndWaitsForItAfter(t *testing.T) {
	const cancelled, committed = "prepare host-b web-b|cancel", "prepare host-b web-b|commit host-b web-b-7 resumed=true"
	for _, tc := range []struct {
		name, hold string
		quitting   bool
		calls      string
	}{
		{"preparing", "prepare", false, cancelled + "|resume"},
		{"preparing at a quit", "prepare", true, cancelled},
		{"copying", "/archive", false, committed},
		{"receiving at a quit", "/transfer/receive", true, committed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newMoveFixture(t)
			svc := NewWithDeps(Deps{Store: newFakeStore()})
			stopped, release := make(chan error, 1), make(chan struct{})
			stop := func() {
				go func() { stopped <- svc.StopHostMoves(context.Background(), tc.quitting) }()
				<-svc.hostMoves.beforeStop.Done()
				select {
				case err := <-stopped:
					t.Errorf("the stop did not wait for the running move: %v", err)
				case <-time.After(20 * time.Millisecond):
				}
			}
			serve := f.server.Config.Handler
			f.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				r.Body = io.NopCloser(bytes.NewReader(body))
				if strings.HasSuffix(r.URL.Path, tc.hold) && string(body) != "{}" {
					stop()
					close(release)
				}
				serve.ServeHTTP(w, r)
			})
			var source moveSource = f
			if tc.hold == "prepare" {
				source = &stopInPrepare{f, func() { stop(); close(release) }}
			}
			run := &hostMoveRun{cancel: make(chan struct{})}
			move := func() HostMoveStatus {
				runHostMove(t.Context(), source, slog.New(slog.DiscardHandler), &svc.hostMoves, "web-1", HostMoveRequest{
					Destination: hostcall.Host{HostID: "host-b", URL: f.server.URL, Token: "tok"}, ProjectID: "web-b", TransferID: "tr0123456789",
				}, run)
				return run.get()
			}
			move()
			<-release
			if err := <-stopped; err != nil || strings.Join(f.calls, "|") != tc.calls {
				t.Fatalf("stop = %v, status = %+v, calls = %q", err, run.get(), f.calls)
			}
			if st := move(); st.Code != errMoveStopped.Code {
				t.Fatalf("a move during the stop: %+v", st)
			}
		})
	}
}

type stopInPrepare struct {
	*moveFixture
	stop func()
}

func (s *stopInPrepare) PrepareTransfer(ctx context.Context, id domain.SessionID, tid, label string, dest domain.SessionTransferDestination, stopTurn bool) (domain.SessionTransfer, error) {
	s.stop()
	return s.moveFixture.PrepareTransfer(ctx, id, tid, label, dest, stopTurn)
}

func TestHostMoveJoinsAMoveToTheSameComputerAndNamesTheOtherOne(t *testing.T) {
	f := newMoveFixture(t)
	f.midTurn = true
	f.queued = []domain.SessionTransferMessage{{Text: "please keep this"}}
	host := hostcall.Host{HostID: "host-b", Label: "MacBook B", URL: f.server.URL, Token: "tok"}
	in := HostMoveRequest{AfterTurn: true, Destination: host, ProjectID: "web-b", TransferID: "tr0123456789"}
	run := &hostMoveRun{cancel: make(chan struct{}), stopTurn: make(chan struct{}), status: HostMoveStatus{
		State: "waiting", TransferID: in.TransferID, Destination: domain.SessionTransferDestination{HostID: "host-b", Label: "MacBook B", ProjectID: "web-b"},
	}}
	finished := make(chan struct{})
	go func() {
		runHostMove(context.Background(), f, slog.New(slog.DiscardHandler), noStop(), "web-1", in, run)
		close(finished)
	}()

	if st, running, err := run.join(HostMoveRequest{AfterTurn: true, Destination: host, ProjectID: "web-b"}); err != nil || !running || st.State != "waiting" || st.TransferID != in.TransferID {
		t.Fatalf("same computer: status = %+v, running = %v, err = %v", st, running, err)
	}
	_, running, err := run.join(HostMoveRequest{Destination: hostcall.Host{HostID: "host-c", Label: "Mini"}, ProjectID: "web-c", StopTurn: true})
	if !running || apiCode(err) != "SESSION_MOVING" || !strings.Contains(err.Error(), "MacBook B") {
		t.Fatalf("other computer: running = %v, err = %v", running, err)
	}
	time.Sleep(20 * time.Millisecond)
	if st := run.get(); st.State != "waiting" {
		t.Fatalf("a refused request changed the move: %+v", st)
	}
	for range 2 {
		if _, _, err := run.join(HostMoveRequest{StopTurn: true, Destination: host, ProjectID: "web-b"}); err != nil {
			t.Fatal(err)
		}
	}
	<-finished
	svc := &Service{}
	svc.hostMoves.Store(domain.SessionID("web-1"), &hostMoveRun{cancel: make(chan struct{}), status: HostMoveStatus{State: "waiting", TransferID: "trreplacement"}})
	if err := svc.CancelHostMove(t.Context(), "web-1", in.TransferID); apiCode(err) != "NO_MOVE" {
		t.Fatalf("cancelling an ended move: %v", err)
	}
	if st, _ := svc.HostMove("web-1"); st.State != "waiting" {
		t.Fatalf("cancelled the move that replaced it: %+v", st)
	}
	st := run.get()
	if st.State != "done" || f.receives != 1 {
		t.Fatalf("status = %+v, receives = %d", st, f.receives)
	}
	if !strings.Contains(strings.Join(st.Warnings, "\n"), "please keep this") {
		t.Fatalf("an older destination dropped a queued message silently: %q", st.Warnings)
	}
}
