package orchestratorevent

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	reportsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/report"
	"github.com/aoagents/agent-orchestrator/backend/pkg/secretrequest"
)

// WorkerQuestionWait is how long a V2 orchestrator has to answer its worker's question before the user is asked.
const WorkerQuestionWait = 3 * time.Minute

const (
	questionReportPrefix = "question:"
	maxQuestionNote      = 3500
)

func isQuestionReport(id string) bool { return strings.HasPrefix(id, questionReportPrefix) }

// asksInChat reports a worker with a chat that can answer an orchestrator there: not one the user started, or a hidden routine's.
func asksInChat(worker domain.SessionRecord) bool {
	return worker.Kind == domain.KindWorker && !worker.IsTerminated && !worker.IsTaskPreparation && !worker.StartedByUser &&
		worker.RequestedOutput != domain.RequestedOutputRoutine && domain.NormalizeSessionMode(worker.Mode) == domain.SessionModeChat
}

// asksOrchestrator reports a worker whose questions its V2 orchestrator sees before the user, while it works for it.
func asksOrchestrator(worker, orchestrator domain.SessionRecord) bool {
	return asksInChat(worker) && orchestrator.ID != "" && (worker.ParentSessionID == "" || worker.ParentSessionID == orchestrator.ID)
}

// withOrchestrator reports a worker's question that is still its orchestrator's to answer. A secret card never is. It is the user's when the worker
// asks for work of theirs or they wrote to it since, and once the wait is over, the wake failed, or the woken turn ended with
// the question open.
func (n *NeedsYou) withOrchestrator(ctx context.Context, project domain.ProjectRecord, orchestrator, worker domain.SessionRecord, ask domain.OpenInteraction) (bool, error) {
	if !n.v2(ctx) || project.Config.Paused || !asksOrchestrator(worker, orchestrator) || ask.Kind != domain.ActivityKindUserInput || secretrequest.IsCard(ask.Detail) ||
		strings.HasPrefix(ask.RequestID, domain.ReportQuestionPrefix) || !n.now().Before(ask.CreatedAt.Add(WorkerQuestionWait)) {
		return false, nil
	}
	work, err := n.store.ChatWork(ctx, worker.ID)
	if err != nil || !work.ForOrchestrator(ask.CreatedAt) {
		return false, err
	}
	report, found, err := n.store.GetReport(ctx, questionReportPrefix+ask.ID)
	if err != nil {
		return false, err
	}
	switch {
	case !found, report.DeliveryState == domain.ReportPending, report.DeliveryState == domain.ReportClaimed:
		return true, nil
	case report.DeliveryState != domain.ReportAcknowledged:
		return false, nil
	case report.DeliveredTurnID == "":
		return true, nil
	}
	ended, err := n.store.WakeTurnEnded(ctx, report.DeliveredTurnID)
	return !ended, err
}

func (n *NeedsYou) v2(ctx context.Context) bool {
	return n.mode != nil && n.mode(ctx).WithDefault() == domain.OrchestratorModeV2
}

// WorkerQuestionStore is what WorkerQuestions reads and writes.
type WorkerQuestionStore interface {
	NeedsYouStore
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	GetLatestReportBySession(ctx context.Context, id domain.SessionID) (domain.ReportRecord, bool, error)
	ListPendingReportsBySession(ctx context.Context, id domain.SessionID) ([]domain.ReportRecord, error)
	SetReportFilterDecision(ctx context.Context, id string, decision domain.ReportFilterDecision, reason string, availableAt time.Time) (bool, error)
	AbandonReportsFrom(ctx context.Context, id domain.SessionID, state domain.ReportState) error
	NeedsInputNotified(ctx context.Context, id domain.SessionID, since time.Time) (bool, error)
}

// WorkerQuestionDeps configures WorkerQuestions.
type WorkerQuestionDeps struct {
	Store    WorkerQuestionStore
	NeedsYou *NeedsYou
	// Report puts a question on the orchestrator's lane, once per report ID.
	Report func(context.Context, domain.SessionRecord, reportsvc.SubagentReport) error
	Notify func(context.Context, ports.NotificationIntent) error
	// AskReport asks the user, in the worker's chat, what a blocked report says.
	AskReport func(ctx context.Context, id domain.SessionID, reportID, text string) error
	Poke      func()
}

// WorkerQuestions brings a worker's question to its V2 orchestrator first, and to the user when that leaves it.
type WorkerQuestions struct {
	d    WorkerQuestionDeps
	next time.Time
	mu   sync.Mutex
	held map[domain.SessionID]bool
}

// NewWorkerQuestions constructs WorkerQuestions.
func NewWorkerQuestions(d WorkerQuestionDeps) *WorkerQuestions {
	return &WorkerQuestions{d: d, held: map[domain.SessionID]bool{}}
}

// Held reports a worker that waits only on questions its orchestrator still has, so the user is not notified.
func (q *WorkerQuestions) Held(ctx context.Context, id domain.SessionID) bool {
	worker, ok, err := q.d.Store.GetSession(ctx, id)
	if err != nil || !ok || worker.Kind != domain.KindWorker || worker.ProjectID == "" {
		return false
	}
	project, _, err := q.d.Store.GetProject(ctx, string(worker.ProjectID))
	if err != nil {
		return false
	}
	sessions, err := q.d.Store.ListSessions(ctx, worker.ProjectID)
	if err != nil {
		return false
	}
	orchestrator, _ := newestLiveOrchestrator(sessions)
	asks, err := q.d.Store.ListProjectPendingInteractions(ctx, worker.ProjectID)
	if err != nil {
		return false
	}
	held := false
	for _, ask := range asks {
		if ask.SessionID != id {
			continue
		}
		if held, err = q.d.NeedsYou.withOrchestrator(ctx, project, orchestrator, worker, ask); err != nil || !held {
			return false
		}
	}
	if held {
		q.setHeld(id, true)
	}
	return held
}

func (q *WorkerQuestions) setHeld(id domain.SessionID, held bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if held {
		q.held[id] = true
	} else {
		delete(q.held, id)
	}
}

func (q *WorkerQuestions) isHeld(id domain.SessionID) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.held[id]
}

// Changed looks again when a session starts to wait, or one with a held question or an undelivered blocked report changes.
func (q *WorkerQuestions) Changed(id domain.SessionID, state domain.ActivityState) {
	if q.isHeld(id) || state.NeedsInput() || q.blocked(id) {
		q.d.Poke()
	}
}

func (q *WorkerQuestions) blocked(id domain.SessionID) bool {
	latest, found, err := q.d.Store.GetLatestReportBySession(context.Background(), id)
	return err == nil && found && latest.State == domain.ReportBlocked && latest.DeliveryState == domain.ReportPending
}

// NextDue is when the next held question becomes the user's.
func (q *WorkerQuestions) NextDue() time.Time { return q.next }

// HealthTick wakes V2 orchestrators for new questions and, in either mode, hands the user the ones they left.
func (q *WorkerQuestions) HealthTick(ctx context.Context, projects []domain.ProjectRecord, sessions []domain.SessionRecord, _ time.Time) error {
	byProject := map[domain.ProjectID][]domain.SessionRecord{}
	for _, rec := range sessions {
		byProject[rec.ProjectID] = append(byProject[rec.ProjectID], rec)
	}
	q.next = time.Time{}
	v2 := q.d.NeedsYou.v2(ctx)
	var errs []error
	for _, project := range projects {
		if err := q.checkProject(ctx, project, byProject[domain.ProjectID(project.ID)], v2); err != nil {
			errs = append(errs, errors.Errorf("worker questions of %s: %w", project.ID, err))
		}
	}
	return errors.Join(errs...)
}

func (q *WorkerQuestions) checkProject(ctx context.Context, project domain.ProjectRecord, sessions []domain.SessionRecord, v2 bool) error {
	asks, err := q.d.Store.ListProjectPendingInteractions(ctx, domain.ProjectID(project.ID))
	if err != nil {
		return err
	}
	if !v2 && len(asks) > 0 {
		if sessions, err = q.d.Store.ListSessions(ctx, domain.ProjectID(project.ID)); err != nil {
			return err
		}
	}
	orchestrator, _ := newestLiveOrchestrator(sessions)
	var errs []error
	var workers []domain.SessionRecord
	for _, rec := range sessions {
		if v2 && asksOrchestrator(rec, orchestrator) {
			workers = append(workers, rec)
		} else if rec.Kind == domain.KindWorker {
			errs = append(errs, q.handOver(ctx, rec, asks))
		}
	}
	blocked := false
	for _, worker := range workers {
		open := slices.DeleteFunc(slices.Clone(asks), func(ask domain.OpenInteraction) bool { return ask.SessionID != worker.ID })
		errs = append(errs, q.checkWorker(ctx, project, orchestrator, worker, open))
		latest, found, err := q.d.Store.GetLatestReportBySession(ctx, worker.ID)
		if err != nil || !found || latest.State != domain.ReportBlocked {
			errs = append(errs, err)
			continue
		}
		errs = append(errs, q.leaveToUser(ctx, worker, latest))
		blocked = blocked || (!project.Config.Paused && len(open) == 0 && worker.Activity.State == domain.ActivityIdle)
	}
	if blocked {
		errs = append(errs, q.askBlocked(ctx, project, workers))
	}
	return errors.Join(errs...)
}

// leaveToUser keeps a blocked report from waking the orchestrator once the user wrote to the worker themselves.
func (q *WorkerQuestions) leaveToUser(ctx context.Context, worker domain.SessionRecord, report domain.ReportRecord) error {
	if report.DeliveryState != domain.ReportPending || report.FilterReason != domain.ReportReasonGather {
		return nil
	}
	work, err := q.d.Store.ChatWork(ctx, worker.ID)
	if err != nil || work.ForOrchestrator(report.CreatedAt) {
		return err
	}
	_, err = q.d.Store.SetReportFilterDecision(ctx, report.ID, domain.ReportFilterRideAlong, domain.ReportReasonUserAsked, domain.ReportHeldUntil)
	return err
}

// handOver tells the user about the questions of a worker whose orchestrator had them and can no longer answer.
func (q *WorkerQuestions) handOver(ctx context.Context, worker domain.SessionRecord, asks []domain.OpenInteraction) error {
	left := false
	for _, ask := range asks {
		if ask.SessionID != worker.ID || ask.Kind != domain.ActivityKindUserInput {
			continue
		}
		_, reported, err := q.d.Store.GetReport(ctx, questionReportPrefix+ask.ID)
		if err != nil {
			return err
		}
		if !reported && !q.isHeld(worker.ID) {
			continue
		}
		left = true
		if err := q.tellUser(ctx, worker, ask); err != nil {
			return err
		}
	}
	q.setHeld(worker.ID, false)
	if !left {
		return nil
	}
	return q.dropQuestionReports(ctx, worker.ID)
}

// tellUser notifies the user of a question, once.
func (q *WorkerQuestions) tellUser(ctx context.Context, worker domain.SessionRecord, ask domain.OpenInteraction) error {
	told, err := q.d.Store.NeedsInputNotified(ctx, worker.ID, ask.CreatedAt)
	if err != nil || told {
		return err
	}
	return q.d.Notify(ctx, ports.NotificationIntent{
		Type: domain.NotificationNeedsInput, ChatRequestID: ask.RequestID, SessionID: worker.ID, ProjectID: worker.ProjectID, SessionDisplayName: worker.DisplayName,
	})
}

// dropQuestionReports keeps questions that are not the orchestrator's any more from waking one.
func (q *WorkerQuestions) dropQuestionReports(ctx context.Context, id domain.SessionID) error {
	pending, err := q.d.Store.ListPendingReportsBySession(ctx, id)
	if err != nil || !slices.ContainsFunc(pending, func(r domain.ReportRecord) bool { return isQuestionReport(r.ID) }) {
		return err
	}
	return q.d.Store.AbandonReportsFrom(ctx, id, domain.ReportNeedsInput)
}

func (q *WorkerQuestions) checkWorker(ctx context.Context, project domain.ProjectRecord, orchestrator, worker domain.SessionRecord, open []domain.OpenInteraction) error {
	held := false
	for _, ask := range open {
		with, err := q.d.NeedsYou.withOrchestrator(ctx, project, orchestrator, worker, ask)
		if err != nil {
			return err
		}
		if with {
			held = true
			q.setHeld(worker.ID, true)
			if due := ask.CreatedAt.Add(WorkerQuestionWait); q.next.IsZero() || due.Before(q.next) {
				q.next = due
			}
			if err := q.d.Report(ctx, worker, reportsvc.SubagentReport{ID: questionReportPrefix + ask.ID, State: domain.ReportNeedsInput, Note: questionNote(worker, ask)}); err != nil {
				return err
			}
			continue
		}
		if err := q.tellUser(ctx, worker, ask); err != nil {
			return err
		}
	}
	if held {
		return nil
	}
	q.setHeld(worker.ID, false)
	return q.dropQuestionReports(ctx, worker.ID)
}

// askBlocked asks the user, in the worker's own chat, about each blocked report the orchestrator left.
func (q *WorkerQuestions) askBlocked(ctx context.Context, project domain.ProjectRecord, workers []domain.SessionRecord) error {
	needs, _, err := q.d.NeedsYou.open(ctx, domain.ProjectID(project.ID))
	if err != nil {
		return err
	}
	var errs []error
	for _, item := range needs {
		reportID, reported := strings.CutPrefix(item.source, "report:")
		if item.Kind != domain.NeedsYouStuck || !reported || !slices.ContainsFunc(workers, func(rec domain.SessionRecord) bool { return rec.ID == item.SessionID }) {
			continue
		}
		if err := q.d.AskReport(ctx, item.SessionID, reportID, cmp.Or(item.Text, "It is blocked. What should it do?")); err != nil {
			errs = append(errs, errors.Errorf("ask about report %s: %w", reportID, err))
		}
	}
	return errors.Join(errs...)
}

func questionNote(worker domain.SessionRecord, ask domain.OpenInteraction) string {
	text := []rune(questionBody(ask))
	if len(text) > maxQuestionNote {
		text = append(text[:maxQuestionNote], '…')
	}
	return fmt.Sprintf("It asks in its own chat:\n%s\n\nAnswer with pending_respond (sessionId %s, requestId %s; pending_list has its schema) when the answer follows from the task or from what the user said. "+
		"Otherwise leave it: once your turn ends the user is asked in that chat, so do not repeat it. If it is no longer open, the user answered it.", string(text), worker.ID, ask.RequestID)
}

type questionField struct {
	Title       string           `json:"title"`
	Description string           `json:"description"`
	OneOf       []questionChoice `json:"oneOf"`
	Items       struct {
		AnyOf []questionChoice `json:"anyOf"`
	} `json:"items"`
}

type questionChoice struct {
	Title       string `json:"title"`
	Description string `json:"description"`
}

func (f questionField) header() string {
	if f.Title == f.Description || f.Title == "Answer" {
		return ""
	}
	return f.Title
}

// questionFields are a question card's questions, each with its text as the description, without their "Other" fields. A form
// that names its fields another way asks questions when its message is one of them, as Codex's and Cursor's do.
func questionFields(detail json.RawMessage) []questionField {
	var form struct {
		Message string `json:"message"`
		Schema  struct {
			Properties map[string]questionField `json:"properties"`
		} `json:"schema"`
	}
	if json.Unmarshal(detail, &form) != nil {
		return nil
	}
	fields := form.Schema.Properties
	var out []questionField
	for _, scheme := range []struct {
		name  string
		first int
	}{{"question_%d", 0}, {"q%d", 1}} {
		for {
			field, ok := fields[fmt.Sprintf(scheme.name, len(out)+scheme.first)]
			if !ok {
				break
			}
			if field.Description == "" && scheme.first == 0 && fields["question_1"].Title == "" {
				field.Description = form.Message
			}
			out = append(out, field.asked())
		}
		if len(out) > 0 {
			return out
		}
	}
	message := -1
	for _, name := range slices.Sorted(maps.Keys(fields)) {
		if strings.HasPrefix(name, "codex_other_") {
			continue
		}
		field := fields[name].asked()
		if message < 0 && field.Description == form.Message {
			message = len(out)
		}
		out = append(out, field)
	}
	if message < 0 {
		return nil
	}
	first := out[message]
	return slices.Insert(slices.Delete(out, message, message+1), 0, first)
}

func (f questionField) asked() questionField {
	f.Description = cmp.Or(f.Description, f.Title)
	return f
}

func questionBody(ask domain.OpenInteraction) string {
	fields := questionFields(ask.Detail)
	if len(fields) == 0 {
		return ask.Summary
	}
	var lines []string
	for _, field := range fields {
		line := "- " + field.Description
		if header := field.header(); header != "" {
			line = "- " + header + ": " + field.Description
		}
		lines = append(lines, line)
		for _, choice := range append(field.OneOf, field.Items.AnyOf...) {
			option := "  - " + choice.Title
			if choice.Description != "" {
				option += ": " + choice.Description
			}
			lines = append(lines, option)
		}
	}
	return strings.Join(lines, "\n")
}

const maxQuestionTitle = 100

// questionTitle is the first question's header, or its first sentence, on one line, and how many more questions the card has.
func questionTitle(detail json.RawMessage, summary string) (title string, more int) {
	fields := questionFields(detail)
	if len(fields) == 0 {
		return oneLine(firstSentence(summary)), 0
	}
	return oneLine(cmp.Or(fields[0].header(), firstSentence(cmp.Or(fields[0].Description, summary)))), len(fields) - 1
}

func oneLine(text string) string {
	line := []rune(strings.Join(strings.Fields(text), " "))
	if len(line) > maxQuestionTitle {
		return strings.TrimSpace(string(line[:maxQuestionTitle])) + "…"
	}
	return string(line)
}

// QuestionLine is a question card as a notification shows it: its title and how many more questions it has.
func QuestionLine(ask domain.PendingInteraction) string {
	title, more := questionTitle(ask.Detail, ask.Summary)
	if more > 0 {
		return fmt.Sprintf("%s +%d more", title, more)
	}
	return title
}
