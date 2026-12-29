package session

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/hostcall"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// HostMoveRequest starts a move to another computer that this daemon runs.
type HostMoveRequest struct {
	// Destination is the computer and a token it accepts. It is kept in memory
	// for this move only and never returned.
	Destination hostcall.Host
	// ProjectID is the destination's project for this repository.
	ProjectID domain.ProjectID
	// TransferID names the move; empty picks one. Repeating an unfinished
	// move's ID, or moving again to the same computer, finishes that move.
	TransferID string
	// StopTurn ends a turn in progress; AfterTurn waits for it to end.
	StopTurn  bool
	AfterTurn bool
}

// HostMoveStatus is where a daemon-run move stands.
type HostMoveStatus struct {
	State      string `json:"state" enum:"waiting,moving,done,failed"`
	Step       string `json:"step,omitempty" enum:"prepare,copy,receive,commit"`
	TransferID string `json:"transferId,omitempty"`
	// Destination gains the new session's ID, and whether it resumed its conversation, once received.
	Destination domain.SessionTransferDestination `json:"destination"`
	Warnings    []string                          `json:"warnings,omitempty"`
	// CommitError is set when the session runs there but could not be marked moved here.
	CommitError string `json:"commitError,omitempty"`
	Error       string `json:"error,omitempty"`
	Code        string `json:"code,omitempty"`
	// SourceRunning is set after a failure when the agent runs here again.
	SourceRunning bool `json:"sourceRunning,omitempty"`
}

type hostMoveRun struct {
	mu          sync.Mutex
	status      HostMoveStatus
	cancel      chan struct{}
	stopTurn    chan struct{} // closed when a later request ends the turn instead of waiting for it
	stopping    bool
	pendingHost hostcall.Host
}

func (r *hostMoveRun) get() HostMoveStatus {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.status
}

func (r *hostMoveRun) set(change func(*HostMoveStatus)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	change(&r.status)
}

// receiveRetries are the waits between receive attempts that got no answer.
// Receive is idempotent per transfer, so asking again cannot start a second
// session; giving up leaves the move pending instead of resuming it here.
var receiveRetries = []time.Duration{2 * time.Second, 5 * time.Second, 10 * time.Second, 20 * time.Second, 30 * time.Second, time.Minute}

// turnPoll is how often a move waiting for a turn checks again.
var turnPoll = 2 * time.Second

// StartHostMove moves a session to another computer in the background and
// returns at once. The move keeps going after the caller disconnects.
func (s *Service) StartHostMove(ctx context.Context, id domain.SessionID, in HostMoveRequest) (HostMoveStatus, error) {
	if in.Destination.HostID == "" || in.Destination.URL == "" || in.Destination.Token == "" || in.ProjectID == "" {
		return HostMoveStatus{}, apierr.Invalid("INVALID_MOVE", "destination.hostId, destination.url, destination.token and projectId are required", nil)
	}
	if _, err := s.Get(ctx, id); err != nil {
		return HostMoveStatus{}, err
	}
	if in.TransferID == "" {
		in.TransferID = newTransferID()
	}
	if moved, found, err := s.SessionMovedTo(ctx, id); err != nil {
		return HostMoveStatus{}, err
	} else if found && !moved.Pending() {
		if moved.HostID == in.Destination.HostID && moved.ProjectID == in.ProjectID {
			return s.finishedMove(id, moved), nil
		}
		return HostMoveStatus{}, movedElsewhere(moved)
	}
	run := &hostMoveRun{cancel: make(chan struct{}), stopTurn: make(chan struct{}), status: HostMoveStatus{
		State:       "moving",
		Step:        "prepare",
		TransferID:  in.TransferID,
		Destination: domain.SessionTransferDestination{HostID: in.Destination.HostID, Label: in.Destination.Label, ProjectID: in.ProjectID},
	}}
	if in.AfterTurn {
		run.status.State, run.status.Step = "waiting", ""
	}
	for {
		old, loaded := s.hostMoves.LoadOrStore(id, run)
		if !loaded {
			break
		}
		oldRun, _ := old.(*hostMoveRun)
		if status, running, err := oldRun.join(in); running {
			return status, err
		}
		if s.hostMoves.CompareAndSwap(id, old, run) {
			break
		}
	}
	go s.runHostMove(context.WithoutCancel(ctx), id, in, run)
	return run.get(), nil
}

// join answers a request for a session that is already on its way: the same
// computer shares the move, and may end the turn it waits for; another computer
// is refused with where the session is going.
func (r *hostMoveRun) join(in HostMoveRequest) (status HostMoveStatus, running bool, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	waiting := r.status.State == "waiting"
	if !waiting && r.status.State != "moving" {
		return HostMoveStatus{}, false, nil
	}
	if to := r.status.Destination; to.HostID != in.Destination.HostID || to.ProjectID != in.ProjectID {
		message := fmt.Sprintf("This session is already moving to %s.", to.Label)
		if waiting {
			message = fmt.Sprintf("This session moves to %s when its turn ends. Cancel that move first to pick another computer.", to.Label)
		}
		return HostMoveStatus{}, true, apierr.Conflict("SESSION_MOVING", message, map[string]any{"move": r.status})
	}
	if waiting && in.StopTurn && r.stopTurn != nil && !r.stopping {
		r.stopping = true
		close(r.stopTurn)
	}
	return r.status, true, nil
}

func (s *Service) finishedMove(id domain.SessionID, moved domain.SessionMovedTo) HostMoveStatus {
	if status, ok := s.HostMove(id); ok && status.State == "done" && status.TransferID == moved.TransferID {
		return status
	}
	return HostMoveStatus{State: "done", TransferID: moved.TransferID, Destination: domain.SessionTransferDestination{
		HostID: moved.HostID, Label: moved.Label, ProjectID: moved.ProjectID, SessionID: moved.SessionID,
	}}
}

func movedElsewhere(moved domain.SessionMovedTo) error {
	return apierr.Conflict("SESSION_MOVED", fmt.Sprintf("This session already moved to %s and continues there as %s.", moved.Label, moved.SessionID), nil)
}

// HostMove reports the last daemon-run move of a session.
func (s *Service) HostMove(id domain.SessionID) (HostMoveStatus, bool) {
	run, ok := s.hostMoves.Load(id)
	if !ok {
		return HostMoveStatus{}, false
	}
	r, _ := run.(*hostMoveRun)
	return r.get(), true
}

// CancelHostMove stops a move still waiting for its turn, or forgets an
// unfinished one and resumes the agent here. A transferID limits it to that move.
func (s *Service) CancelHostMove(ctx context.Context, id domain.SessionID, transferID string) error {
	if value, ok := s.hostMoves.Load(id); ok {
		run, _ := value.(*hostMoveRun)
		run.mu.Lock()
		if transferID != "" && transferID != run.status.TransferID {
			run.mu.Unlock()
			return apierr.NotFound("NO_MOVE", "That move already ended.")
		}
		waiting := run.status.State == "waiting"
		if waiting {
			run.status.State, run.status.Error, run.status.Code = "failed", "Cancelled.", "MOVE_CANCELLED"
			run.status.SourceRunning = true
			close(run.cancel)
		}
		moving := run.status.State == "moving"
		run.mu.Unlock()
		if waiting {
			return nil
		}
		if moving {
			return apierr.Conflict("SESSION_MOVING", "The move is under way and can no longer be cancelled.", nil)
		}
	}
	moved, found, err := s.SessionMovedTo(ctx, id)
	if err != nil {
		return err
	}
	if !found || !moved.Pending() {
		return apierr.NotFound("NO_MOVE", "This session has no unfinished move.")
	}
	value, ok := s.hostMoves.Load(id)
	if !ok {
		return apierr.Unavailable("RECEIVE_UNCONFIRMED", "Run the move again to reconnect to the destination.")
	}
	run, _ := value.(*hostMoveRun)
	run.mu.Lock()
	host, tid := run.pendingHost, run.status.TransferID
	run.mu.Unlock()
	if host.HostID != moved.HostID || tid != moved.TransferID {
		return apierr.Unavailable("RECEIVE_UNCONFIRMED", "Run the move again to verify the destination.")
	}
	mover := hostMover{in: HostMoveRequest{Destination: host}, client: hostcall.NewClient(http.DefaultClient, 0)}
	if err := mover.blockReceive(ctx, tid); err != nil {
		return err
	}
	if err := s.CancelTransfer(ctx, id, moved.TransferID); err != nil {
		return err
	}
	run.mu.Lock()
	run.pendingHost = hostcall.Host{}
	run.mu.Unlock()
	if _, err := s.ResumeAgentQuietly(ctx, id); err != nil && apiCode(err) != "AGENT_NOT_EXITED" {
		return err
	}
	return nil
}

func (s *Service) runHostMove(ctx context.Context, id domain.SessionID, in HostMoveRequest, run *hostMoveRun) {
	runHostMove(ctx, s, s.logger, id, in, run)
}

func runHostMove(ctx context.Context, s moveSource, logger *slog.Logger, id domain.SessionID, in HostMoveRequest, run *hostMoveRun) {
	m := hostMover{s: s, id: id, in: in, run: run, client: hostcall.NewClient(http.DefaultClient, 0)}
	fail := func(err error) {
		message, code := err.Error(), apiCode(err)
		run.set(func(st *HostMoveStatus) {
			st.State, st.Error, st.Code = "failed", message, code
			if code == "RECEIVE_UNCONFIRMED" {
				run.pendingHost = in.Destination
			}
		})
		logger.Warn("host move failed", "session", id, "destination", in.Destination.Label, "code", code, "error", message)
	}
	for {
		if in.AfterTurn {
			run.set(func(st *HostMoveStatus) {
				if st.Code != "MOVE_CANCELLED" {
					st.State, st.Step, st.SourceRunning = "waiting", "", false
				}
			})
			ready, err := m.waitForTurn(ctx)
			if err != nil {
				run.set(func(st *HostMoveStatus) { st.SourceRunning = true })
				fail(err)
				return
			}
			if !ready {
				return
			}
			run.mu.Lock()
			if run.status.Code == "MOVE_CANCELLED" {
				run.mu.Unlock()
				return
			}
			run.status.State, run.status.Step = "moving", "prepare"
			run.mu.Unlock()
		}
		err := m.move(ctx)
		// The user started another turn while this one waited: wait for that too.
		if in.AfterTurn && apiCode(err) == "TRANSFER_AGENT_BUSY" {
			time.Sleep(turnPoll)
			continue
		}
		if err != nil {
			fail(err)
			return
		}
		run.set(func(st *HostMoveStatus) { st.State = "done" })
		return
	}
}

// moveSource is the part of Service a move runs on; tests stand in for it.
type moveSource interface {
	ProjectRepoKeys(ctx context.Context, id domain.ProjectID) ([]string, error)
	SessionMovedTo(ctx context.Context, id domain.SessionID) (domain.SessionMovedTo, bool, error)
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
	MidTurnForMove(ctx context.Context, id domain.SessionID) (bool, error)
	PrepareTransfer(ctx context.Context, id domain.SessionID, transferID, sourceLabel string, dest domain.SessionTransferDestination, stopTurn bool) (domain.SessionTransfer, error)
	TransferArchivePath(id domain.SessionID, transferID string) (string, error)
	CancelTransfer(ctx context.Context, id domain.SessionID, transferID string) error
	ResumeAgentQuietly(ctx context.Context, id domain.SessionID) (ResumeAgentOutcome, error)
	CommitTransfer(ctx context.Context, id domain.SessionID, transferID string, dest domain.SessionTransferDestination) (domain.SessionMovedTo, error)
}

type hostMover struct {
	s      moveSource
	id     domain.SessionID
	in     HostMoveRequest
	run    *hostMoveRun
	client *http.Client
}

func (m *hostMover) label() string { return m.in.Destination.Label }

func (m *hostMover) step(step string) { m.run.set(func(st *HostMoveStatus) { st.Step = step }) }

// waitForTurn returns false when the move was cancelled while it waited.
func (m *hostMover) waitForTurn(ctx context.Context) (bool, error) {
	for {
		busy, err := m.s.MidTurnForMove(ctx, m.id)
		if apiCode(err) == "SESSION_NOT_FOUND" {
			return false, err
		}
		if err == nil && !busy {
			return true, nil
		}
		select {
		case <-m.run.cancel:
			return false, nil
		case <-m.run.stopTurn:
			m.in.StopTurn = true
			return true, nil
		case <-time.After(turnPoll):
		}
	}
}

// move follows the app's move: refuse early while nothing has stopped, prepare
// here, copy the work there, receive there, then mark this session moved.
func (m *hostMover) move(ctx context.Context) error {
	dest := domain.SessionTransferDestination{HostID: m.in.Destination.HostID, Label: m.label(), ProjectID: m.in.ProjectID}
	earlierMove, found, err := m.s.SessionMovedTo(ctx, m.id)
	if err != nil {
		return err
	}
	pending := found && earlierMove.Pending()
	// Refused before anything stopped: the agent keeps running here, unless an unfinished move had stopped it.
	untouched := func(err error) error {
		m.run.set(func(st *HostMoveStatus) { st.SourceRunning = !pending })
		return err
	}
	if err := m.checkDestination(ctx); err != nil {
		return untouched(err)
	}
	sess, err := m.s.Get(ctx, m.id)
	if err != nil {
		return untouched(err)
	}
	// The other computer may already have the session, even if its project changed since.
	if !pending || earlierMove.HostID != dest.HostID || earlierMove.ProjectID != dest.ProjectID {
		if err := m.checkDestinationProject(ctx, sess); err != nil {
			return untouched(err)
		}
	}
	agentName, err := m.checkAgent(ctx, string(sess.Harness))
	if err != nil {
		return untouched(err)
	}
	t, err := m.s.PrepareTransfer(ctx, m.id, m.in.TransferID, "", dest, m.in.StopTurn)
	if err != nil {
		if errors.Is(err, sessionmanager.ErrTransferDestinationConflict) {
			return err
		}
		return m.cancelAndResume(ctx, m.in.TransferID, err)
	}
	// An unfinished earlier move to this computer comes back instead of a new one.
	earlier := t.TransferID != m.in.TransferID
	m.run.set(func(st *HostMoveStatus) { st.TransferID = t.TransferID })
	var received *receiveResult
	if earlier {
		received, err = m.receiveUnlessNotCopied(ctx, t)
	}
	if err == nil && received == nil {
		if t.Archive != nil {
			m.step("copy")
			if err = m.copyArchive(ctx, t.TransferID); err != nil {
				// Another app moving this session may have delivered it while this copy failed.
				var recoveryErr error
				received, recoveryErr = m.receiveUnlessNotCopied(ctx, t)
				if recoveryErr != nil {
					err = recoveryErr
				}
			}
		}
		if received == nil && err == nil {
			m.step("receive")
			received, err = m.receive(ctx, t)
		}
	}
	if received == nil {
		if apiCode(err) == "RECEIVE_UNCONFIRMED" {
			return err
		}
		if blockErr := m.blockReceive(ctx, t.TransferID); blockErr != nil {
			return blockErr
		}
		return m.cancelAndResume(ctx, t.TransferID, m.describe(err, agentName))
	}
	m.step("commit")
	dest.SessionID, dest.Resumed = domain.SessionID(received.Session.ID), received.Resumed
	if missed := len(t.QueuedMessages) - received.QueuedMessages; missed > 0 {
		received.Warnings = append(received.Warnings, undeliveredMessages(m.label(), t.QueuedMessages))
	}
	for _, message := range t.OtherAgentMessages {
		received.Warnings = append(received.Warnings, message.UnsentNote())
	}
	_, commitErr := m.s.CommitTransfer(ctx, m.id, t.TransferID, dest)
	m.run.set(func(st *HostMoveStatus) {
		st.Destination, st.Warnings = dest, received.Warnings
		if commitErr != nil {
			st.CommitError = commitErr.Error()
		}
	})
	return nil
}

// undeliveredMessages names the messages an older destination ignored, so the user can send them again.
func undeliveredMessages(host string, messages []domain.SessionTransferMessage) string {
	texts := make([]string, 0, len(messages))
	for _, message := range messages {
		texts = append(texts, message.Text)
	}
	return host + " runs an older version that does not take queued messages. Send these again: " + strings.Join(texts, " | ")
}

// describe turns a refusal from the other computer into what the user reads.
func (m *hostMover) describe(err error, agentName string) error {
	switch apiCode(err) {
	case "AGENT_AUTH_REQUIRED":
		return apierr.Conflict("AGENT_AUTH_REQUIRED", notSignedIn(agentName, m.label()), nil)
	case "TRANSFER_INCOMPLETE":
		return apierr.Conflict("TRANSFER_INCOMPLETE", m.label()+" runs an AO version that cannot receive this session; update AO there first", nil)
	}
	if isUnreachable(err) {
		return apierr.Unavailable("HOST_UNREACHABLE", m.label()+" is not reachable")
	}
	return err
}

func notSignedIn(agent, host string) string {
	return agent + " isn't signed in on " + host + ". Sign in there, then move the session."
}

func (m *hostMover) blockReceive(ctx context.Context, transferID string) error {
	if err := m.call(ctx, http.MethodPost, "/api/v1/sessions/transfer/"+transferID+"/cancel", nil, nil, time.Minute); err != nil {
		return apierr.Unavailable("RECEIVE_UNCONFIRMED", err.Error())
	}
	return nil
}

// cancelAndResume forgets the move here and resumes the agent, so nothing is lost.
func (m *hostMover) cancelAndResume(ctx context.Context, transferID string, cause error) error {
	if err := m.s.CancelTransfer(ctx, m.id, transferID); err != nil {
		return apierr.Unavailable("RECEIVE_UNCONFIRMED", err.Error())
	}
	_, err := m.s.ResumeAgentQuietly(ctx, m.id)
	running := err == nil || apiCode(err) == "AGENT_NOT_EXITED"
	m.run.set(func(st *HostMoveStatus) { st.SourceRunning = running })
	return cause
}

// checkDestination refuses a computer whose AO has no receive route, before the agent here stops.
func (m *hostMover) checkDestination(ctx context.Context) error {
	err := m.call(ctx, http.MethodPost, "/api/v1/sessions/transfer/receive", struct{}{}, nil, time.Minute)
	var refused *apierr.Error
	switch code := apiCode(err); {
	case code == "TRANSFER_INCOMPLETE":
		return nil
	case errors.Is(err, hostcall.ErrOtherMachine):
		return apierr.Conflict("HOST_MISMATCH", m.label()+"'s address now reaches another machine", nil)
	case errors.As(err, &refused) && refused.Kind == apierr.KindForbidden:
		return apierr.Forbidden("HOST_REFUSED", m.label()+" did not accept the credential for it: "+refused.Message)
	case code != "" || errors.Is(err, hostcall.ErrIncompatible):
		return apierr.Conflict("TRANSFER_UNSUPPORTED", m.label()+" runs an AO version that cannot receive sessions; update AO there first", nil)
	}
	return apierr.Unavailable("HOST_UNREACHABLE", m.label()+" is not reachable")
}

// workspaceThere is the destination project when it is a workspace of several
// repositories, or nil. Keys is nil on a version that cannot receive into one.
func (m *hostMover) workspaceThere(ctx context.Context) (*destinationWorkspace, error) {
	var out struct {
		Projects []destinationWorkspace `json:"projects"`
	}
	if err := m.call(ctx, http.MethodGet, "/api/v1/projects", nil, &out, time.Minute); err != nil {
		if isUnreachable(err) {
			return nil, apierr.Unavailable("HOST_UNREACHABLE", m.label()+" is not reachable")
		}
		return nil, err
	}
	for _, project := range out.Projects {
		if project.ID == m.in.ProjectID && project.Kind == domain.ProjectKindWorkspace {
			return &project, nil
		}
	}
	return nil, nil
}

type destinationWorkspace struct {
	ID   domain.ProjectID          `json:"id"`
	Name string                    `json:"name"`
	Kind domain.ProjectKind        `json:"kind"`
	Keys []domain.WorkspaceRepoKey `json:"workspaceRepoKeys"`
}

// checkDestinationProject refuses a workspace that cannot take this session, before the agent here stops.
func (m *hostMover) checkDestinationProject(ctx context.Context, sess domain.Session) error {
	there, err := m.workspaceThere(ctx)
	if err != nil || there == nil {
		return err
	}
	switch {
	case there.Keys == nil:
		return apierr.Conflict("TRANSFER_UNSUPPORTED", m.label()+" runs an older version that can't receive a session into a workspace. Update Orchestrator on "+m.label()+", then move the session.", nil)
	case sess.Kind == domain.KindOrchestrator:
		return apierr.Conflict("TRANSFER_UNSUPPORTED", there.Name+" on "+m.label()+" is a workspace of several repositories with its own orchestrator, so this one can't move into it.", nil)
	}
	keys, err := m.s.ProjectRepoKeys(ctx, sess.ProjectID)
	if err != nil {
		return err
	}
	switch names := domain.MatchWorkspaceRepos(there.Keys, keys); {
	case len(names) == 0:
		return apierr.Conflict("TRANSFER_REPO_MISMATCH", "The workspace "+there.Name+" on "+m.label()+" does not have this session's repository.", nil)
	case len(names) > 1:
		return apierr.Conflict("TRANSFER_UNSUPPORTED", "The workspace "+there.Name+" on "+m.label()+" has this repository more than once ("+strings.Join(names, ", ")+"), so there is no one place for the session.", nil)
	}
	return nil
}

// ProjectRepoKeys are the keys that name a project's repository on another computer.
func (s *Service) ProjectRepoKeys(ctx context.Context, id domain.ProjectID) ([]string, error) {
	project, ok, err := s.store.GetProject(ctx, string(id))
	if err != nil || !ok {
		return nil, err
	}
	renames, err := s.store.ListRepositoryRenames(ctx)
	key := domain.TransferRepoKey(project.RepoOriginURL)
	return []string{key, domain.CurrentRepoKey(key, renames)}, err
}

// checkAgent refuses before the agent here stops when the other computer lacks
// the agent or its sign-in. It returns the agent's name.
func (m *hostMover) checkAgent(ctx context.Context, agent string) (string, error) {
	if agent == "" {
		return "The agent", nil
	}
	var out struct {
		Agents []struct {
			ID             string                 `json:"id"`
			Label          string                 `json:"label"`
			Installation   struct{ State string } `json:"installation"`
			Authentication struct{ State string } `json:"authentication"`
		} `json:"agents"`
	}
	body := map[string]any{"purpose": "launch", "agentIds": []string{agent}}
	if err := m.call(ctx, http.MethodPost, "/api/v1/agents/readiness/ensure", body, &out, time.Minute); err != nil {
		return agent, err
	}
	for _, ready := range out.Agents {
		if ready.ID != agent {
			continue
		}
		name := ready.Label
		if name == "" {
			name = agent
		}
		switch {
		case ready.Installation.State == "not_installed":
			return name, apierr.Conflict("AGENT_NOT_INSTALLED", name+" is not installed on "+m.label()+". Install it there, then move the session.", nil)
		case ready.Authentication.State == "unauthorized":
			return name, apierr.Conflict("AGENT_AUTH_REQUIRED", notSignedIn(name, m.label()), nil)
		}
		return name, nil
	}
	return agent, apierr.Unavailable("TRANSFER_UNAVAILABLE", "Could not verify "+agent+" on "+m.label()+".")
}

func (m *hostMover) copyArchive(ctx context.Context, transferID string) error {
	path, err := m.s.TransferArchivePath(m.id, transferID)
	if err != nil {
		return err
	}
	f, err := os.Open(path) // #nosec G304 -- the transfer's own archive in the daemon's data dir.
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	header := http.Header{"Content-Type": {"application/octet-stream"}}
	resp, err := m.do(ctx, http.MethodPut, "/api/v1/sessions/transfer/"+transferID+"/archive", f, header, 15*time.Minute)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	return readAnswer(resp, nil)
}

type receiveResult struct {
	Session struct {
		ID string `json:"id"`
	} `json:"session"`
	Warnings []string `json:"warnings"`
	Resumed  bool     `json:"resumed"`
	// QueuedMessages is how many queued messages it took on; an older daemon takes none.
	QueuedMessages int `json:"queuedMessages"`
}

// receive asks the other computer to start the session. Without an answer it
// asks again, then leaves the move pending: the session may run there already.
func (m *hostMover) receive(ctx context.Context, t domain.SessionTransfer) (*receiveResult, error) {
	body := map[string]any{"projectId": m.in.ProjectID, "transfer": t}
	for attempt := 0; ; attempt++ {
		var out receiveResult
		err := m.call(ctx, http.MethodPost, "/api/v1/sessions/transfer/receive", body, &out, (10+domain.MaxScriptStepTimeoutMinutes)*time.Minute)
		if err == nil && out.Session.ID != "" {
			return &out, nil
		}
		if err == nil {
			err = &hostcall.UnreachableError{Err: errors.New("missing destination session")}
		}
		if !isUnreachable(err) && apiCode(err) != "TRANSFER_UNCONFIRMED" {
			return nil, err
		}
		if attempt >= len(receiveRetries) {
			return nil, apierr.Unavailable("RECEIVE_UNCONFIRMED", m.label()+" did not confirm it started the session. Run the move again to finish it, or keep the session here.")
		}
		time.Sleep(receiveRetries[attempt])
	}
}

// receiveUnlessNotCopied is nil when the other computer has neither the session nor the copied file.
func (m *hostMover) receiveUnlessNotCopied(ctx context.Context, t domain.SessionTransfer) (*receiveResult, error) {
	out, err := m.receive(ctx, t)
	if apiCode(err) == "TRANSFER_ARCHIVE_INVALID" {
		return nil, nil
	}
	return out, err
}

// call sends a JSON body and decodes the answer into out.
func (m *hostMover) call(ctx context.Context, method, path string, body, out any, timeout time.Duration) error {
	var payload io.Reader
	header := http.Header{}
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload, header = bytes.NewReader(data), http.Header{"Content-Type": {"application/json"}}
	}
	resp, err := m.do(ctx, method, path, payload, header, timeout)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	return readAnswer(resp, out)
}

func (m *hostMover) do(ctx context.Context, method, path string, body io.Reader, header http.Header, timeout time.Duration) (*http.Response, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	resp, err := hostcall.Do(ctx, m.client, m.in.Destination, method, path, body, header)
	if err != nil {
		cancel()
		return nil, err
	}
	resp.Body = cancelOnClose{resp.Body, cancel}
	return resp, nil
}

type cancelOnClose struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c cancelOnClose) Close() error {
	defer c.cancel()
	return c.ReadCloser.Close()
}

// readAnswer decodes a success into out, and an error into an apierr with the
// other daemon's code. An answer that is not the daemon's own, such as a
// tunnel's error page, says nothing about the request.
func readAnswer(resp *http.Response, out any) error {
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return &hostcall.UnreachableError{Err: err}
	}
	if resp.StatusCode < http.StatusBadRequest {
		if out == nil || len(data) == 0 {
			return nil
		}
		if err := json.Unmarshal(data, out); err != nil {
			return &hostcall.UnreachableError{Err: err}
		}
		return nil
	}
	var remote struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if json.Unmarshal(data, &remote) != nil || remote.Code == "" {
		return &hostcall.UnreachableError{Err: errors.Errorf("HTTP %d", resp.StatusCode)}
	}
	return apierr.New(kindFor(resp.StatusCode), remote.Code, remote.Message, nil)
}

func kindFor(status int) apierr.Kind {
	switch status {
	case http.StatusUnauthorized, http.StatusForbidden:
		return apierr.KindForbidden
	case http.StatusNotFound:
		return apierr.KindNotFound
	case http.StatusConflict:
		return apierr.KindConflict
	case http.StatusServiceUnavailable:
		return apierr.KindUnavailable
	}
	return apierr.KindInvalid
}

func apiCode(err error) string {
	var e *apierr.Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

func isUnreachable(err error) bool {
	var e *hostcall.UnreachableError
	return errors.As(err, &e)
}

func newTransferID() string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return "tr" + hex.EncodeToString(b[:])
}
