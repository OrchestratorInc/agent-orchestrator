// Package task answers whether a Chat session's task is done: the turn it
// started with, the workers that turn (and the turns that answer their
// reports) spawned or sent work to, those workers' reports, and background
// tasks. Everything is derived on read from stored facts.
package task

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

// Task states.
const (
	StateQueued     = "queued"
	StateStarting   = "starting"
	StateRunning    = "running"
	StateNeedsInput = "needs_input"
	StateFailed     = "failed"
	StateDone       = "done"
)

// Why a task has not started yet.
const (
	PhaseProvisioning = "provisioning"
	PhaseQueued       = "queued"
	PhaseAwaitingTurn = "awaiting_turn"
	PhaseTurnMissing  = "turn_missing"
)

// Turn selectors besides a turn id.
const (
	TurnFirst  = "first"
	TurnLatest = "latest"
)

var (
	// ErrSessionNotFound is returned when no session has the id.
	ErrSessionNotFound = errors.New("session not found")
	// ErrNotChat is returned for a terminal session, which has no turns here.
	ErrNotChat = errors.New("session is not a Chat session")
)

// Status is one reading of a task.
type Status struct {
	SessionID   domain.SessionID
	TurnID      string
	State       string
	Phase       string
	Reason      string
	FailureCode string
	Reply       string
	// Asks is set when the session itself waits on an approval or a question.
	Asks bool
	// FailedWorker is the worker whose failure failed the task.
	FailedWorker domain.SessionID
	Workers      []Worker
	// Watch lists the sessions whose changes can change this reading.
	Watch []domain.SessionID
}

// Worker is one worker of the task.
type Worker struct {
	SessionID   domain.SessionID
	Harness     domain.AgentHarness
	State       string
	Reason      string
	FailureCode string
	// Asks is set when the worker waits on an approval or a question.
	Asks bool
}

// Store reads the stored facts.
type Store interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	ConversationForSession(ctx context.Context, id domain.SessionID) (domain.ConversationRecord, error)
	TaskTurnStart(ctx context.Context, conversationID, turnID string) (domain.TaskTurn, bool, error)
	RecentTaskTurns(ctx context.Context, conversationID string, limit int) ([]domain.TaskTurn, error)
	TaskTurnsSince(ctx context.Context, conversationID string, since time.Time) ([]domain.TaskTurn, error)
	TaskTurnsOpenSince(ctx context.Context, conversationID string, since time.Time) ([]domain.TaskTurn, error)
	TaskTurnSenders(ctx context.Context, conversationID string, turnIDs []string) ([]domain.TaskTurnSender, error)
	PendingRequestTurns(ctx context.Context, conversationID string) ([]string, error)
	TurnReply(ctx context.Context, turnID string) (string, error)
	TaskAssignmentsByParent(ctx context.Context, parent domain.SessionID, since time.Time) ([]domain.TaskAssignment, error)
	TaskAssignmentsByWorkers(ctx context.Context, workers []domain.SessionID) ([]domain.TaskAssignment, error)
	ReportsBySessionsSince(ctx context.Context, sessions []domain.SessionID, since time.Time) ([]domain.ReportRecord, error)
	ReportsDeliveredToTurns(ctx context.Context, project domain.ProjectID, turns []string) ([]domain.ReportRecord, error)
}

// BackgroundTasks reads a Chat session's live background tasks.
type BackgroundTasks interface {
	BackgroundTasks(ctx context.Context, id domain.SessionID) (chatsvc.BackgroundTaskSnapshot, error)
}

// Service derives task status.
type Service struct {
	store      Store
	background BackgroundTasks
	agents     ports.AgentResolver
}

// New builds a Service. background and agents may be nil.
func New(store Store, background BackgroundTasks, agents ports.AgentResolver) *Service {
	return &Service{store: store, background: background, agents: agents}
}

func (s *Service) promptMeansFinished(harness domain.AgentHarness) bool {
	if s.agents == nil {
		return false
	}
	agent, ok := s.agents.Agent(harness)
	if !ok {
		return false
	}
	readiness, ok := agent.(ports.WaitingInputComposerReadiness)
	return ok && readiness.EmptyComposerProvesWaitingInputReady()
}

const latestCandidates = 20

// Status reads the task that starts at turn of session id: a turn id,
// TurnFirst, or TurnLatest (the newest turn that is not only worker reports,
// a retry, or merged into another turn).
func (s *Service) Status(ctx context.Context, id domain.SessionID, turn string) (Status, error) {
	sess, ok, err := s.store.GetSession(ctx, id)
	if err != nil {
		return Status{}, err
	}
	if !ok {
		return Status{}, ErrSessionNotFound
	}
	if domain.NormalizeSessionMode(sess.Mode) != domain.SessionModeChat {
		return Status{}, ErrNotChat
	}
	out := Status{SessionID: id, Watch: []domain.SessionID{id}}
	conv, err := s.store.ConversationForSession(ctx, id)
	if errors.Is(err, domain.ErrNoConversation) {
		return notStarted(out, sess, turn), nil
	}
	if err != nil {
		return Status{}, err
	}
	start, found, err := s.startTurn(ctx, conv.ID, turn)
	if err != nil {
		return Status{}, err
	}
	if !found {
		if (turn == "" || turn == TurnFirst || turn == TurnLatest) && conv.Account != nil && conv.Account.ReauthRequiredAt != nil {
			out.State, out.Reason, out.FailureCode = StateFailed, "the agent needs to sign in again (auth_required)", "auth_required"
			return out, nil
		}
		return notStarted(out, sess, turn), nil
	}
	for range 8 {
		if start.PromotedTo == "" {
			break
		}
		next, ok, err := s.store.TaskTurnStart(ctx, conv.ID, start.PromotedTo)
		if err != nil {
			return Status{}, err
		}
		if !ok {
			break
		}
		start = next
	}
	r := &reading{svc: s, sess: sess, conv: conv.ID, start: start}
	if err := r.load(ctx); err != nil {
		return Status{}, err
	}
	return r.fold(ctx, out)
}

func notStarted(out Status, sess domain.SessionRecord, turn string) Status {
	switch {
	case sess.ProvisionState == domain.SessionProvisionFailed:
		out.State, out.Reason = StateFailed, "session failed to start: "+cmp.Or(strings.TrimSpace(sess.ProvisionError), "unknown error")
	case turn != "" && turn != TurnFirst && turn != TurnLatest && sess.ProvisionState.WithDefault() == domain.SessionProvisionReady:
		out.State, out.Phase, out.Reason = StateFailed, PhaseTurnMissing, fmt.Sprintf("turn %s is not in session %s's history", turn, sess.ID)
	case sess.IsTerminated:
		out.State, out.Reason = StateFailed, fmt.Sprintf("session %s was archived before the task started", sess.ID)
	case sess.ProvisionState == domain.SessionProvisionProvisioning:
		out.State, out.Phase, out.Reason = StateStarting, PhaseProvisioning, "preparing the workspace"
	default:
		out.State, out.Phase, out.Reason = StateStarting, PhaseAwaitingTurn, "waiting for the agent to pick up the task"
	}
	return out
}

func (s *Service) startTurn(ctx context.Context, conv, turn string) (domain.TaskTurn, bool, error) {
	switch turn {
	case TurnFirst:
		turns, err := s.store.TaskTurnsSince(ctx, conv, time.Time{})
		if err != nil || len(turns) == 0 {
			return domain.TaskTurn{}, false, err
		}
		return turns[0], true, nil
	case "", TurnLatest:
		recent, err := s.store.RecentTaskTurns(ctx, conv, latestCandidates)
		if err != nil || len(recent) == 0 {
			return domain.TaskTurn{}, false, err
		}
		windows := []time.Time{recent[len(recent)-1].RequestedAt}
		if len(recent) == latestCandidates {
			windows = append(windows, time.Time{})
		}
		for _, since := range windows {
			turns, err := s.store.TaskTurnsSince(ctx, conv, since)
			if err != nil {
				return domain.TaskTurn{}, false, err
			}
			reportOnly, err := s.reportOnlyTurns(ctx, conv, turns)
			if err != nil {
				return domain.TaskTurn{}, false, err
			}
			for i := len(turns) - 1; i >= 0; i-- {
				if t := turns[i]; !reportOnly[t.ID] && t.PromotedTo == "" && t.RetryOf == "" {
					return t, true, nil
				}
			}
		}
		return domain.TaskTurn{}, false, nil
	default:
		return s.store.TaskTurnStart(ctx, conv, turn)
	}
}

// reportOnlyTurns are the turns whose only input is report batches the daemon
// delivered.
func (s *Service) reportOnlyTurns(ctx context.Context, conv string, turns []domain.TaskTurn) (map[string]bool, error) {
	ids := make([]string, len(turns))
	for i, t := range turns {
		ids[i] = t.ID
	}
	senders, err := s.store.TaskTurnSenders(ctx, conv, ids)
	if err != nil {
		return nil, err
	}
	promoted := map[string]string{}
	for _, t := range turns {
		if t.PromotedTo != "" {
			promoted[t.ID] = t.PromotedTo
		}
	}
	out, other := map[string]bool{}, map[string]bool{}
	for _, m := range senders {
		report := m.Origin == domain.MessageOriginAutomation && m.SenderSessionID == "" && !m.AuthoredByUser && strings.HasPrefix(m.ClientMessageID, domain.ReportBatchKeyPrefix)
		id := m.TurnID
		for range 8 {
			if report {
				out[id] = true
			} else {
				other[id] = true
			}
			if id = promoted[id]; id == "" {
				break
			}
		}
	}
	for id := range other {
		delete(out, id)
	}
	return out, nil
}

type span struct{ from, to time.Time }

type workerWindow struct {
	id        domain.SessionID
	from      time.Time
	lastOwn   time.Time
	release   time.Time
	spans     []span
	current   bool
	reporting []string
	failed    string
}

func (w *workerWindow) holds(at time.Time) bool {
	for _, sp := range w.spans {
		if !at.Before(sp.from) && (sp.to.IsZero() || at.Before(sp.to)) {
			return true
		}
	}
	return false
}

type reading struct {
	svc   *Service
	sess  domain.SessionRecord
	conv  string
	start domain.TaskTurn

	turns      map[string]domain.TaskTurn
	order      []string
	retryOf    map[string]string
	pending    map[string]bool
	own        map[string]bool
	answer     map[string]bool
	reportOnly map[string]bool
	workers    map[domain.SessionID]*workerWindow
	workerList []domain.SessionID
}

func (r *reading) load(ctx context.Context) error {
	turns, err := r.svc.store.TaskTurnsSince(ctx, r.conv, r.start.RequestedAt)
	if err != nil {
		return err
	}
	r.turns, r.retryOf = map[string]domain.TaskTurn{}, map[string]string{}
	for _, t := range turns {
		r.turns[t.ID] = t
		r.order = append(r.order, t.ID)
		if t.RetryOf != "" {
			r.retryOf[t.RetryOf] = t.ID
		}
	}
	if _, ok := r.turns[r.start.ID]; !ok {
		return errors.Errorf("turn %s vanished while reading", r.start.ID)
	}
	pending, err := r.svc.store.PendingRequestTurns(ctx, r.conv)
	if err != nil {
		return err
	}
	r.pending = map[string]bool{}
	for _, id := range pending {
		r.pending[id] = true
	}
	r.reportOnly, err = r.svc.reportOnlyTurns(ctx, r.conv, turns)
	if err != nil {
		return err
	}
	delivered, err := r.svc.store.ReportsDeliveredToTurns(ctx, r.sess.ProjectID, r.order)
	if err != nil {
		return err
	}
	assignments, err := r.svc.store.TaskAssignmentsByParent(ctx, r.sess.ID, r.start.RequestedAt)
	if err != nil {
		return err
	}
	r.own, r.answer, r.workers = map[string]bool{}, map[string]bool{}, map[domain.SessionID]*workerWindow{}
	r.addOwn(r.start.ID)
	var byWorker []domain.TaskAssignment
	for changed := true; changed; {
		changed = false
		added := false
		for _, a := range assignments {
			if r.own[a.ParentTurnID] && r.workers[a.Worker] == nil {
				r.workers[a.Worker] = &workerWindow{id: a.Worker}
				r.workerList = append(r.workerList, a.Worker)
				added = true
			}
		}
		if added {
			if byWorker, err = r.svc.store.TaskAssignmentsByWorkers(ctx, r.workerList); err != nil {
				return err
			}
		}
		r.windows(byWorker)
		ownedBy := map[string]bool{}
		foreign := map[string]bool{}
		for _, rep := range delivered {
			w := r.workers[rep.SessionID]
			if w == nil || !w.holds(rep.CreatedAt) {
				foreign[rep.DeliveredTurnID] = true
				continue
			}
			ownedBy[rep.DeliveredTurnID] = true
			r.answer[r.latestAttempt(r.effective(rep.DeliveredTurnID))] = true
		}
		for turnID := range ownedBy {
			if r.reportOnly[turnID] && !foreign[turnID] && !r.own[turnID] {
				r.addOwn(turnID)
				changed = true
			}
		}
	}
	return nil
}

func (r *reading) windows(assignments []domain.TaskAssignment) {
	slices.SortStableFunc(assignments, func(a, b domain.TaskAssignment) int {
		if c := a.AssignedAt.Compare(b.AssignedAt); c != 0 {
			return c
		}
		if r.own[a.ParentTurnID] != r.own[b.ParentTurnID] {
			if r.own[a.ParentTurnID] {
				return -1
			}
			return 1
		}
		return cmp.Compare(a.ParentTurnID, b.ParentTurnID)
	})
	for _, w := range r.workers {
		w.from, w.lastOwn, w.release, w.spans, w.current = time.Time{}, time.Time{}, time.Time{}, nil, false
		open := false
		for _, a := range assignments {
			if a.Worker != w.id {
				continue
			}
			if !r.own[a.ParentTurnID] {
				if open && !a.AssignedAt.Before(w.spans[len(w.spans)-1].from) {
					w.spans[len(w.spans)-1].to, open = a.AssignedAt, false
				}
				continue
			}
			if w.from.IsZero() {
				w.from = a.AssignedAt
			}
			w.lastOwn = a.AssignedAt
			if r.latestAttempt(a.ParentTurnID) == a.ParentTurnID {
				w.current = true
			}
			if !open {
				w.spans, open = append(w.spans, span{from: a.AssignedAt}), true
			}
		}
		if !open && len(w.spans) > 0 {
			w.release = w.spans[len(w.spans)-1].to
		}
	}
}

func (r *reading) addOwn(turnID string) {
	for id := turnID; id != "" && !r.own[id]; id = r.retryOf[id] {
		r.own[id] = true
	}
}

func (r *reading) effective(turnID string) string {
	for range 8 {
		next := r.turns[turnID].PromotedTo
		if next == "" {
			break
		}
		turnID = next
	}
	return turnID
}

func (r *reading) latestAttempt(turnID string) string {
	seen := map[string]bool{}
	for next := r.retryOf[turnID]; next != "" && !seen[next]; next = r.retryOf[turnID] {
		seen[next] = true
		turnID = next
	}
	return turnID
}

func ended(state domain.TurnState) bool {
	return state != domain.TurnStateQueued && state != domain.TurnStateRunning
}

func turnFailure(t domain.TaskTurn) string {
	switch t.State {
	case domain.TurnStateFailed:
		reason := cmp.Or(strings.TrimSpace(t.ErrorMessage), "the agent's turn failed")
		if t.FailureCode != "" {
			reason += " (" + t.FailureCode + ")"
		}
		return reason
	case domain.TurnStateInterrupted:
		return "the agent's turn was interrupted before it finished"
	case domain.TurnStateCancelled:
		return "the turn was cancelled before the agent started it"
	}
	return ""
}

func (r *reading) fold(ctx context.Context, out Status) (Status, error) {
	cur := r.turns[r.latestAttempt(r.start.ID)]
	out.TurnID = cur.ID
	switch {
	case cur.State == domain.TurnStateQueued:
		out.State, out.Phase, out.Reason = StateQueued, PhaseQueued, "queued behind the agent's current turn"
		return r.archived(out), nil
	case cur.State == domain.TurnStateCancelled:
		out.State, out.Reason = StateFailed, "the task was cancelled before the agent started it"
		return out, nil
	case cur.State == domain.TurnStateRunning && r.pending[cur.ID]:
		out.State, out.Reason, out.Asks = StateNeedsInput, "the agent is waiting for your answer or approval", true
		return r.withWorkers(ctx, out)
	}
	if reason := turnFailure(cur); reason != "" {
		out.State, out.Reason, out.FailureCode = StateFailed, reason, cur.FailureCode
		return out, nil
	}
	return r.withWorkers(ctx, out)
}

func (r *reading) archived(out Status) Status {
	if r.sess.IsTerminated && out.State != StateDone && out.State != StateFailed {
		out.State, out.Phase = StateFailed, ""
		out.Reason = fmt.Sprintf("session %s was archived before the task finished", r.sess.ID)
	}
	return out
}

func (r *reading) withWorkers(ctx context.Context, out Status) (Status, error) {
	read := make([]Worker, len(r.workerList))
	for i, id := range r.workerList {
		var err error
		if read[i], err = r.readWorker(ctx, r.workers[id]); err != nil {
			return Status{}, err
		}
	}
	if err := r.readReports(ctx); err != nil {
		return Status{}, err
	}
	var asks, stopped, active, failed []string
	var failReason string
	var failedWorker domain.SessionID
	for i, id := range r.workerList {
		w, worker := r.workers[id], read[i]
		switch {
		case w.failed != "":
			worker = Worker{SessionID: id, State: StateFailed, Reason: w.failed}
		case len(w.reporting) > 0 && worker.State != StateNeedsInput:
			worker = Worker{SessionID: id, State: StateRunning, Reason: "its report has not reached the orchestrator yet"}
		}
		out.Workers = append(out.Workers, worker)
		if w.release.IsZero() {
			out.Watch = append(out.Watch, id)
		}
		switch worker.State {
		case StateNeedsInput:
			if worker.Asks {
				asks = append(asks, string(id))
			} else {
				stopped = append(stopped, fmt.Sprintf("worker %s: %s", id, worker.Reason))
			}
		case StateFailed:
			if w.current {
				failed = append(failed, string(id))
				if failReason == "" {
					failReason, failedWorker = fmt.Sprintf("worker %s failed: %s", id, worker.Reason), id
				}
			}
		case StateDone:
		default:
			active = append(active, fmt.Sprintf("%s (%s)", id, worker.Reason))
		}
	}
	turnsEnded, waiting, turnFailed := true, false, ""
	for _, id := range r.order {
		if !r.own[id] && !r.answer[id] || r.latestAttempt(id) != id || id == out.TurnID {
			continue
		}
		t := r.turns[r.effective(id)]
		if !ended(t.State) {
			turnsEnded = false
			waiting = waiting || r.pending[t.ID]
		} else if reason := turnFailure(t); reason != "" && turnFailed == "" {
			turnFailed = reason
		}
	}
	own := r.turns[out.TurnID]
	orchestratorDone := ended(own.State)
	background := ""
	if orchestratorDone && turnsEnded {
		var err error
		if background, err = r.runningBackground(ctx, r.sess.ID, r.startedInTask); err != nil {
			return Status{}, err
		}
	}
	switch {
	case out.State == StateNeedsInput:
		return out, nil
	case waiting:
		out.State, out.Reason, out.Asks = StateNeedsInput, "the orchestrator is waiting for your answer or approval", true
	case len(asks) > 0 || len(stopped) > 0:
		out.State = StateNeedsInput
		var reasons []string
		if len(asks) > 0 {
			reasons = append(reasons, fmt.Sprintf("worker %s is waiting for your answer or approval", strings.Join(asks, ", ")))
		}
		out.Reason = strings.Join(append(reasons, stopped...), "; ")
	case turnFailed != "" && turnsEnded:
		out.State, out.Reason = StateFailed, "the orchestrator's turn answering its workers failed: "+turnFailed
	case len(failed) > 0 && orchestratorDone && turnsEnded:
		out.State, out.Reason, out.FailedWorker = StateFailed, failReason, failedWorker
	case !orchestratorDone:
		out.State, out.Reason = StateRunning, "the agent is working on it"
		if len(r.workerList) > 0 {
			out.Reason = "the orchestrator is working on it; workers started so far: " + joinIDs(r.workerList)
		}
	case !turnsEnded:
		out.State, out.Reason = StateRunning, "the orchestrator is answering its workers' reports"
	case len(active) > 0 || len(failed) > 0:
		out.State, out.Reason = StateRunning, "the orchestrator handed the task to its workers; still working: "+strings.Join(active, ", ")
	case background != "":
		out.State, out.Reason = StateRunning, "the agent finished its turn, but its background task "+background+" is still running"
	default:
		out.State, out.Reason = StateDone, "the agent finished its turn"
		if len(r.workerList) > 0 {
			out.Reason = fmt.Sprintf("the orchestrator and its %d worker(s) finished", len(r.workerList))
		}
		reply, err := r.reply(ctx)
		if err != nil {
			return Status{}, err
		}
		out.Reply = reply
	}
	return r.archived(out), nil
}

func (r *reading) startedInTask(at time.Time) bool {
	for _, id := range r.order {
		t := r.turns[id]
		if (r.own[id] || r.answer[id]) && !t.StartedAt.IsZero() && !at.Before(t.StartedAt) && (t.CompletedAt.IsZero() || !at.After(t.CompletedAt)) {
			return true
		}
	}
	return false
}

func (r *reading) readReports(ctx context.Context) error {
	if len(r.workerList) == 0 {
		return nil
	}
	reports, err := r.svc.store.ReportsBySessionsSince(ctx, r.workerList, r.start.RequestedAt)
	if err != nil {
		return err
	}
	for _, rep := range reports {
		w := r.workers[rep.SessionID]
		if w == nil || !w.holds(rep.CreatedAt) {
			continue
		}
		switch rep.DeliveryState {
		case domain.ReportPending, domain.ReportClaimed:
			w.reporting = append(w.reporting, rep.ID)
		case domain.ReportAcknowledged:
			if rep.DeliveredTurnID == "" || r.answer[r.latestAttempt(r.effective(rep.DeliveredTurnID))] {
				continue
			}
			if _, live, err := r.svc.store.TaskTurnStart(ctx, r.conv, rep.DeliveredTurnID); err != nil {
				return err
			} else if live {
				w.reporting = append(w.reporting, rep.ID)
			}
		case domain.ReportFailed:
			w.failed = fmt.Sprintf("its report %s could not be delivered to the orchestrator", rep.ID)
		}
	}
	return nil
}

func (r *reading) readWorker(ctx context.Context, w *workerWindow) (Worker, error) {
	out := Worker{SessionID: w.id}
	if !w.release.IsZero() {
		out.State, out.Reason = StateDone, "moved on to other work"
		return out, nil
	}
	sess, ok, err := r.svc.store.GetSession(ctx, w.id)
	if err != nil {
		return Worker{}, err
	}
	if !ok {
		out.State, out.Reason = StateFailed, "the session no longer exists"
		return out, nil
	}
	out.Harness = sess.Harness
	switch sess.ProvisionState {
	case domain.SessionProvisionFailed:
		out.State, out.Reason = StateFailed, "failed to start: "+cmp.Or(strings.TrimSpace(sess.ProvisionError), "unknown error")
		return out, nil
	case domain.SessionProvisionProvisioning:
		out.State, out.Reason = StateRunning, "starting"
		return out, nil
	}
	if domain.NormalizeSessionMode(sess.Mode) != domain.SessionModeChat {
		return r.terminalWorker(out, sess, w.lastOwn), nil
	}
	conv, err := r.svc.store.ConversationForSession(ctx, w.id)
	if errors.Is(err, domain.ErrNoConversation) {
		out.State, out.Reason = StateRunning, "starting"
		return out, nil
	}
	if err != nil {
		return Worker{}, err
	}
	turns, err := r.svc.store.TaskTurnsOpenSince(ctx, conv.ID, w.from)
	if err != nil {
		return Worker{}, err
	}
	var last *domain.TaskTurn
	for i := range turns {
		t := &turns[i]
		if t.PromotedTo != "" || t.State == domain.TurnStateCancelled {
			continue
		}
		if !ended(t.State) {
			pending, err := r.svc.store.PendingRequestTurns(ctx, conv.ID)
			if err != nil {
				return Worker{}, err
			}
			if t.State == domain.TurnStateRunning && slices.Contains(pending, t.ID) {
				out.State, out.Reason, out.Asks = StateNeedsInput, "waiting for an answer or approval", true
				return out, nil
			}
			out.State, out.Reason = StateRunning, string(t.State)
			return out, nil
		}
		last = t
	}
	withdrawn, err := r.withdrawn(ctx, conv.ID, turns, w.from)
	if err != nil {
		return Worker{}, err
	}
	switch {
	case last == nil && sess.IsTerminated:
		out.State, out.Reason = StateFailed, "archived before it started the work"
	case withdrawn:
		out.State, out.Reason = StateFailed, "the work sent to it was cancelled before it started"
	case last == nil && conv.Account != nil && conv.Account.ReauthRequiredAt != nil:
		out.State, out.Reason, out.FailureCode = StateFailed, "it needs to sign in again (auth_required)", "auth_required"
	case last == nil:
		out.State, out.Reason = StateRunning, "has not picked up the work yet"
	case turnFailure(*last) != "":
		out.State, out.Reason, out.FailureCode = StateFailed, turnFailure(*last), last.FailureCode
	default:
		background, err := r.runningBackground(ctx, w.id, w.holds)
		if err != nil {
			return Worker{}, err
		}
		if background != "" {
			out.State, out.Reason = StateRunning, "background task "+background+" is still running"
			return out, nil
		}
		out.State, out.Reason = StateDone, "finished"
	}
	return out, nil
}

// withdrawn reports whether the newest prompt this task's session sent the
// worker since from was cancelled before it ran.
func (r *reading) withdrawn(ctx context.Context, conv string, turns []domain.TaskTurn, from time.Time) (bool, error) {
	var ids []string
	for _, t := range turns {
		if t.PromotedTo == "" && !t.RequestedAt.Before(from) {
			ids = append(ids, t.ID)
		}
	}
	if len(ids) == 0 {
		return false, nil
	}
	senders, err := r.svc.store.TaskTurnSenders(ctx, conv, ids)
	if err != nil {
		return false, err
	}
	sent := map[string]bool{}
	for _, m := range senders {
		if m.SenderSessionID == string(r.sess.ID) {
			sent[m.TurnID] = true
		}
	}
	for i := len(turns) - 1; i >= 0; i-- {
		if t := turns[i]; sent[t.ID] {
			return t.State == domain.TurnStateCancelled, nil
		}
	}
	return false, nil
}

func (r *reading) terminalWorker(out Worker, sess domain.SessionRecord, from time.Time) Worker {
	worked := sess.Activity.LastActivityAt.After(from)
	switch {
	case sess.Activity.State == domain.ActivityActive:
		out.State, out.Reason = StateRunning, "working (terminal session)"
	case sess.Activity.State == domain.ActivityBlocked:
		out.State, out.Reason, out.Asks = StateNeedsInput, "waiting for an answer or approval", true
	case worked && sess.Activity.State == domain.ActivityWaitingInput && !sess.IsTerminated && !r.svc.promptMeansFinished(sess.Harness):
		out.State, out.Reason = StateNeedsInput, "back at its prompt: waiting for its next instruction or an approval (terminal session)"
	case worked && (sess.IsTerminated || sess.Activity.State == domain.ActivityIdle || sess.Activity.State == domain.ActivityWaitingInput || sess.Activity.State == domain.ActivityExited):
		out.State, out.Reason = StateDone, "finished"
	case sess.IsTerminated || sess.Activity.State == domain.ActivityExited:
		out.State, out.Reason = StateFailed, "the agent exited before it worked on the task"
	default:
		out.State, out.Reason = StateRunning, "has not picked up the work yet"
	}
	return out
}

func (r *reading) runningBackground(ctx context.Context, id domain.SessionID, counts func(time.Time) bool) (string, error) {
	if r.svc.background == nil {
		return "", nil
	}
	snapshot, err := r.svc.background.BackgroundTasks(ctx, id)
	if err != nil {
		return "", errors.Errorf("read background tasks of %s: %w", id, err)
	}
	for _, t := range snapshot.Tasks {
		if (t.State == "running" || t.State == "paused") && (t.StartedAt == nil || counts(*t.StartedAt)) {
			return cmp.Or(t.Description, t.ID), nil
		}
	}
	return "", nil
}

func (r *reading) reply(ctx context.Context) (string, error) {
	for i := len(r.order) - 1; i >= 0; i-- {
		id := r.order[i]
		t := r.turns[id]
		if (r.own[id] || r.answer[id]) && t.PromotedTo == "" && (t.State == domain.TurnStateCompleted || t.State == domain.TurnStateRecovered) {
			return r.svc.store.TurnReply(ctx, id)
		}
	}
	return "", nil
}

func joinIDs(ids []domain.SessionID) string {
	out := make([]string, len(ids))
	for i, id := range ids {
		out[i] = string(id)
	}
	return strings.Join(out, ", ")
}
