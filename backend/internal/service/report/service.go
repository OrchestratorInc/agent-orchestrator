package report

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// Store is the report service's persistence and ownership boundary.
type Store interface {
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	CreateReport(context.Context, domain.ReportRecord) (domain.ReportRecord, error)
	GetReport(context.Context, string) (domain.ReportRecord, bool, error)
}

// CreateInput is the validated caller payload before AO-derived ownership and deadlines.
type CreateInput struct {
	SessionID domain.SessionID
	State     domain.ReportState
	Note      string
	Message   string
	Outputs   []domain.ReportOutput
	// For is who a question or stuck report asks; empty picks the project's
	// live orchestrator, or the user when the note names them or there is no
	// orchestrator.
	For domain.ReportAudience
	// FollowUpID names an open follow-up aimed at this worker; the report closes it.
	FollowUpID string
	// WaitingFor is how long a waiting report expects the wait to last; zero names no duration.
	WaitingFor time.Duration
}

// Bounds of ao report --waiting --for.
const (
	MinWaitingFor = domain.MinReportWaitingFor
	MaxWaitingFor = domain.MaxReportWaitingFor
)

// ArtifactRecorder shows a reported artifact in the worker's chat thread. It
// is best effort: it skips what it cannot show and never fails the report.
type ArtifactRecorder interface {
	RecordReportedArtifact(ctx context.Context, id domain.SessionID, reference string)
}

// RoutineOutputs hands a routine worker's reported outputs to its orchestrator, since the worker is hidden and later removed.
// It returns the outputs as the orchestrator now has them, and is best effort: what it cannot hand over stays as reported.
type RoutineOutputs interface {
	AdoptRoutineOutputs(ctx context.Context, worker domain.SessionRecord, orchestrator domain.SessionID, outputs []domain.ReportOutput) []domain.ReportOutput
}

// Service validates and creates durable worker reports.
type Service struct {
	store        Store
	now          func() time.Time
	newID        func() string
	onCreated    func(context.Context, domain.ReportRecord)
	artifacts    ArtifactRecorder
	serialize    func(context.Context, func()) error
	routine      RoutineOutputs
	userName     func() string
	mode         func(context.Context) domain.OrchestratorMode
	orchestrated func(context.Context, domain.ProjectID) bool
}

// Deps configures a Service. Artifacts and UserName are optional. UserName
// is the user's name (their git user.name): a question that addresses them
// asks the user.
type Deps struct {
	Store     Store
	Now       func() time.Time
	NewID     func() string
	OnCreated func(context.Context, domain.ReportRecord)
	Artifacts ArtifactRecorder
	UserName  func() string
	// Serialize runs each insert and its OnCreated together, so delivery cannot claim a report before OnCreated classifies it.
	Serialize func(context.Context, func()) error
	// RoutineOutputs, when set, hands a routine worker's done outputs to its orchestrator.
	RoutineOutputs RoutineOutputs
	// Mode is the orchestrator mode; V2 takes only done, blocked and waiting reports. Nil means V1.
	Mode func(context.Context) domain.OrchestratorMode
	// Orchestrated reports a project with a live orchestrator. V2 report rules cover only the workers
	// of one, as the worker guard and the worker prompt do; nil means none is.
	Orchestrated func(context.Context, domain.ProjectID) bool
}

// New constructs a report Service.
func New(d Deps) *Service {
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.NewID == nil {
		d.NewID = func() string { return "rpt_" + uuid.NewString() }
	}
	return &Service{store: d.Store, now: d.Now, newID: d.NewID, onCreated: d.OnCreated, artifacts: d.Artifacts, userName: d.UserName, serialize: d.Serialize, routine: d.RoutineOutputs, mode: d.Mode, orchestrated: d.Orchestrated}
}

// sessionLister is the store capability that finds a project's orchestrator.
type sessionLister interface {
	ListSessions(context.Context, domain.ProjectID) ([]domain.SessionRecord, error)
}

// questionEscalator is the store capability that hands a question on to the
// user.
type questionEscalator interface {
	EscalateQuestion(context.Context, domain.SessionID, time.Time) (bool, error)
}

// asks decides who a question or stuck report asks: the caller's choice, or
// by default the session the report goes to, unless the note names the user.
// That is the worker's parent when one started it (target), else the
// project's live orchestrator; with neither, the user.
func (s *Service) asks(ctx context.Context, session domain.SessionRecord, target domain.SessionID, input CreateInput) (domain.ReportAudience, domain.SessionID, error) {
	if input.For == domain.ReportForUser || input.For == "" && s.namesUser(input.Note) {
		return domain.ReportForUser, "", nil
	}
	if target != "" {
		return domain.ReportForOrchestrator, target, nil
	}
	// A task the user started brings its questions to them: the orchestrator
	// only reads its reports on a turn it takes anyway.
	if session.StartedByUser && input.For == "" {
		return domain.ReportForUser, "", nil
	}
	lister, ok := s.store.(sessionLister)
	if !ok {
		return domain.ReportForUser, "", nil
	}
	recs, err := lister.ListSessions(ctx, session.ProjectID)
	if err != nil {
		return "", "", err
	}
	if orchestrator, ok := newestOrchestrator(recs); ok {
		return domain.ReportForOrchestrator, orchestrator.ID, nil
	}
	return domain.ReportForUser, "", nil
}

// namesUser reports a note that addresses the user: their first name opening
// the note or a sentence ("Will, ..."), closing a question after a comma
// ("..., Will?"), as an @-mention, or their full name anywhere. A first name
// that is also a word ("Will the cache survive?") is not an address.
func (s *Service) namesUser(note string) bool {
	if s.userName == nil {
		return false
	}
	words := strings.Fields(s.userName())
	if len(words) == 0 {
		return false
	}
	first := regexp.QuoteMeta(words[0])
	pattern := `(?i)(?:^|[.!?;\n]\s*)` + first + `\s*[,:]|,\s*` + first + `\s*[?.!]|@` + first + `\b`
	if len(words) > 1 {
		quoted := make([]string, len(words))
		for i, word := range words {
			quoted[i] = regexp.QuoteMeta(word)
		}
		pattern += `|\b` + strings.Join(quoted, `\s+`) + `\b`
	}
	return regexp.MustCompile(pattern).MatchString(strings.TrimSpace(note))
}

// Escalate hands the session's newest question or stuck report from its
// orchestrator on to the user: the session shows the user's question mark at
// once instead of waiting on the orchestrator.
func (s *Service) Escalate(ctx context.Context, id domain.SessionID) error {
	escalator, ok := s.store.(questionEscalator)
	if !ok {
		return errors.New("report: escalation store is required")
	}
	escalated, err := escalator.EscalateQuestion(ctx, id, s.now().UTC())
	if err != nil {
		return err
	}
	if !escalated {
		return apierr.NotFound("SESSION_HAS_NO_QUESTION", "The session has no question or stuck report to escalate")
	}
	return nil
}

// ListProject returns persisted report facts ordered by created_at then id,
// with each report's outputs in persisted position order. It never claims,
// acknowledges, schedules, or otherwise mutates report delivery state. Naming
// sessions reads only their reports.
func (s *Service) ListProject(ctx context.Context, projectID domain.ProjectID, sessions ...domain.SessionID) ([]domain.ReportRecord, error) {
	if s == nil || s.store == nil {
		return nil, errors.New("report: store is required")
	}
	if projectID == "" {
		return nil, apierr.Invalid("REPORT_PROJECT_REQUIRED", "Project id is required", nil)
	}
	reader, ok := s.store.(interface {
		ListReportsByProject(context.Context, domain.ProjectID) ([]domain.ReportRecord, error)
		ListReportsBySession(context.Context, domain.SessionID) ([]domain.ReportRecord, error)
	})
	if !ok {
		return nil, errors.New("report: project reader is required")
	}
	var reports []domain.ReportRecord
	if len(sessions) == 0 {
		all, err := reader.ListReportsByProject(ctx, projectID)
		if err != nil {
			return nil, err
		}
		reports = all
	}
	slices.Sort(sessions)
	for _, id := range slices.Compact(sessions) {
		own, err := reader.ListReportsBySession(ctx, id)
		if err != nil {
			return nil, err
		}
		reports = append(reports, slices.DeleteFunc(own, func(r domain.ReportRecord) bool { return r.ProjectID != projectID })...)
	}
	sort.SliceStable(reports, func(i, j int) bool {
		if reports[i].CreatedAt.Equal(reports[j].CreatedAt) {
			return reports[i].ID < reports[j].ID
		}
		return reports[i].CreatedAt.Before(reports[j].CreatedAt)
	})
	return reports, nil
}

// Create validates ownership and persists one pending report. Reports are
// coordination claims and never mutate authoritative worker lifecycle state.
func (s *Service) Create(ctx context.Context, input CreateInput) (domain.ReportRecord, error) {
	if s == nil || s.store == nil {
		return domain.ReportRecord{}, errors.New("report: store is required")
	}
	if input.SessionID == "" {
		return domain.ReportRecord{}, apierr.Invalid("INVALID_REPORT_SESSION", "Worker session id is required", nil)
	}
	// A needs-input report asks something: notes like "#11218 complete" or
	// "Restoration check complete" once held sessions with a "?" nobody could
	// answer.
	if input.State == domain.ReportNeedsInput && !strings.Contains(input.Note, "?") {
		return domain.ReportRecord{}, apierr.Invalid("REPORT_QUESTION_REQUIRED",
			"A needs-input report must ask a question: put it in --note with its question mark. Report progress with --checkpoint, or finished work with --done.", nil)
	}
	// V2 records needs_input and stuck as blocked, and V1 blocked as
	// needs_input: all three ask someone.
	asksSomeone := input.State.Blocking()
	if input.For != "" && (!asksSomeone || input.For != domain.ReportForUser && input.For != domain.ReportForOrchestrator) {
		return domain.ReportRecord{}, apierr.Invalid("INVALID_REPORT_AUDIENCE", "--for takes user or orchestrator, with --needs-input, --stuck or --blocked", nil)
	}
	session, ok, err := s.store.GetSession(ctx, input.SessionID)
	if err != nil {
		return domain.ReportRecord{}, err
	}
	if !ok {
		return domain.ReportRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if session.RequestedOutput != domain.RequestedOutputRoutine && utf8.RuneCountInString(input.Note) > domain.MaxReportTextCharacters {
		return domain.ReportRecord{}, apierr.Invalid("REPORT_NOTE_TOO_LONG", fmt.Sprintf("A note is at most %d characters; only a routine worker's done note can be longer. Shorten it and report again.", domain.MaxReportTextCharacters), nil)
	}
	if session.Kind != domain.KindWorker {
		return domain.ReportRecord{}, apierr.Invalid("REPORT_WORKER_REQUIRED", "Reports can only be created by worker sessions", nil)
	}

	target, err := s.reportTarget(ctx, session)
	if err != nil {
		return domain.ReportRecord{}, err
	}
	if input, err = s.stateForMode(ctx, input, session, target); err != nil {
		return domain.ReportRecord{}, err
	}
	if err := domain.ValidateRoutineReportContent(input.State, input.Note, input.Message, input.Outputs); err != nil {
		return domain.ReportRecord{}, apierr.Invalid("INVALID_REPORT", "Report state, note, message, or outputs are invalid", nil)
	}
	var audience domain.ReportAudience
	var asked domain.SessionID
	if asksSomeone {
		if audience, asked, err = s.asks(ctx, session, target, input); err != nil {
			return domain.ReportRecord{}, err
		}
	}

	now := s.now().UTC()
	var availableAt time.Time
	var settlementDeadline time.Time
	switch input.State {
	case domain.ReportDone:
		settlementDeadline = now.Add(domain.ReportSettlementWindow)
		availableAt = settlementDeadline
	case domain.ReportNeedsInput, domain.ReportStuck, domain.ReportBlocked:
		availableAt = now
	default:
		availableAt = now.Add(domain.ReportBatchFallback)
	}
	if input.WaitingFor > 0 {
		settlementDeadline = now.Add(input.WaitingFor)
	}
	if s.routine != nil && input.State == domain.ReportDone && session.RequestedOutput == domain.RequestedOutputRoutine {
		if orchestrator, err := s.routineOrchestrator(ctx, session); err != nil {
			return domain.ReportRecord{}, err
		} else if orchestrator != "" {
			input.Outputs = s.routine.AdoptRoutineOutputs(ctx, session, orchestrator, input.Outputs)
		}
	}
	rec := domain.ReportRecord{
		ID: s.newID(), SessionID: session.ID, ProjectID: session.ProjectID, TargetSessionID: target,
		State: input.State, Note: input.Note, Message: input.Message, Outputs: input.Outputs,
		CreatedAt: now, DeliveryState: domain.ReportPending, AvailableAt: availableAt,
		SettlementDeadline: settlementDeadline, RepeatCount: 1, FollowUpID: input.FollowUpID,
		Audience: audience, AudienceSessionID: asked,
	}
	if input.FollowUpID != "" && !input.State.AnswersFollowUp() {
		return domain.ReportRecord{}, apierr.Invalid("REPORT_FOLLOW_UP_STATE", "--follow-up goes with --done or --blocked: only those close a follow-up", nil)
	}
	if input.FollowUpID != "" && target != "" {
		// The report goes to the parent session, so the orchestrator's follow-up could
		// close without the orchestrator ever seeing the answer.
		return domain.ReportRecord{}, apierr.Invalid("REPORT_FOLLOW_UP_TARGET",
			"--follow-up answers the orchestrator, but this report goes to your parent session; send it without --follow-up", nil)
	}
	// Checked in the same serialized step that fires the watch, so only one confirmation succeeds.
	var check func() error
	if input.FollowUpID != "" {
		check = func() error { return s.checkFollowUp(ctx, session, input.FollowUpID) }
	}
	created, err := s.createAndClassify(ctx, rec, check)
	if err != nil {
		return created, err
	}
	// Synchronous on purpose: ao report --done is often the agent's last tool
	// call, so a goroutine would race the turn's completion and could drop the
	// artifact or put it on the next turn.
	if s.artifacts != nil {
		for _, output := range created.Outputs {
			if output.Kind == domain.ReportOutputArtifact {
				s.artifacts.RecordReportedArtifact(ctx, created.SessionID, output.Reference)
			}
		}
	}
	return created, nil
}

// SubagentReport is what AO reports for a subagent.
type SubagentReport struct {
	// ID is fixed per turn or question, so each is reported once.
	ID    string
	State domain.ReportState
	Note  string
	// Silent records the report without sending it.
	Silent bool
}

// FileForSubagent reports for a subagent to the session that started it.
func (s *Service) FileForSubagent(ctx context.Context, subagent domain.SessionRecord, report SubagentReport) error {
	if _, found, err := s.store.GetReport(ctx, report.ID); err != nil || found {
		return err
	}
	target, err := s.reportTarget(ctx, subagent)
	if err != nil {
		return err
	}
	now := s.now().UTC()
	rec := domain.ReportRecord{
		ID: report.ID, SessionID: subagent.ID, ProjectID: subagent.ProjectID, TargetSessionID: target,
		State: report.State, Note: report.Note, CreatedAt: now, DeliveryState: domain.ReportPending, AvailableAt: now, RepeatCount: 1,
	}
	if report.Silent {
		rec.DeliveryState = domain.ReportAbandoned
	}
	if report.State == domain.ReportDone {
		rec.SettlementDeadline = now.Add(domain.ReportSettlementWindow)
		rec.AvailableAt = rec.SettlementDeadline
	}
	_, err = s.createAndClassify(ctx, rec, nil)
	return err
}

func (s *Service) createAndClassify(ctx context.Context, rec domain.ReportRecord, check func() error) (created domain.ReportRecord, err error) {
	run := func() {
		if check != nil {
			if err = check(); err != nil {
				return
			}
		}
		created, err = s.store.CreateReport(ctx, rec)
		if err == nil && s.onCreated != nil {
			s.onCreated(ctx, created)
		}
	}
	if s.serialize != nil {
		if waitErr := s.serialize(ctx, run); waitErr != nil {
			return domain.ReportRecord{}, waitErr
		}
	} else {
		run()
	}
	return created, err
}

func (s *Service) reportTarget(ctx context.Context, worker domain.SessionRecord) (domain.SessionID, error) {
	if worker.ParentSessionID == "" {
		return "", nil
	}
	parent, found, err := s.store.GetSession(ctx, worker.ParentSessionID)
	if err != nil || !found || (parent.Kind == domain.KindOrchestrator && worker.Kind != domain.KindSubagent) {
		return "", err
	}
	return parent.ID, nil
}

// routineOrchestrator is the orchestrator a routine worker runs for: its parent. A worker reporting to an orchestrator has
// no report target, since its reports go on the orchestrator's lane, so the parent is read directly.
func (s *Service) routineOrchestrator(ctx context.Context, worker domain.SessionRecord) (domain.SessionID, error) {
	if worker.ParentSessionID == "" {
		return "", nil
	}
	parent, found, err := s.store.GetSession(ctx, worker.ParentSessionID)
	if err != nil || !found || parent.Kind != domain.KindOrchestrator {
		return "", err
	}
	return parent.ID, nil
}

// stateForMode applies the mode's report states. A V2 orchestrator's workers report done, blocked or waiting:
// needs_input and stuck become blocked, and free-form text and checkpoints are refused. Everyone else, V1 included,
// keeps every state and has blocked read as needs_input. The scope matches the worker prompt and the worker guard:
// a worker reporting to no other worker, in a project with a live orchestrator.
func (s *Service) stateForMode(ctx context.Context, input CreateInput, worker domain.SessionRecord, target domain.SessionID) (CreateInput, error) {
	// A task the user started keeps V2 states even with no orchestrator running, as its prompt teaches.
	v2 := target == "" && s.mode != nil && s.mode(ctx).WithDefault() == domain.OrchestratorModeV2 &&
		worker.ProjectID != "" && (worker.StartedByUser || s.orchestrated != nil && s.orchestrated(ctx, worker.ProjectID))
	if input.WaitingFor != 0 {
		if !v2 || input.State != domain.ReportWaiting {
			return input, apierr.Invalid("REPORT_WAITING_FOR_INVALID", "--for goes only with --waiting, in Orchestrator V2", nil)
		}
		if input.WaitingFor < MinWaitingFor || input.WaitingFor > MaxWaitingFor {
			return input, apierr.Invalid("REPORT_WAITING_FOR_INVALID", "--for must be from 1m to 24h", nil)
		}
	}
	if !v2 {
		if input.State == domain.ReportBlocked {
			input.State = domain.ReportNeedsInput
		}
		return input, nil
	}
	switch input.State {
	case "":
		return input, apierr.Invalid("REPORT_STATE_REQUIRED", "Report with --done, --blocked or --waiting and --note; free-form reports are not taken", nil)
	case domain.ReportCheckpoint:
		return input, apierr.Invalid("REPORT_CHECKPOINT_REMOVED", "Checkpoints are not taken: keep working, and report --done when finished, --blocked when you have a question or cannot proceed, or --waiting while you wait on CI or a long job", nil)
	case domain.ReportNeedsInput, domain.ReportStuck:
		input.State = domain.ReportBlocked
	}
	return input, nil
}

func (s *Service) checkFollowUp(ctx context.Context, worker domain.SessionRecord, id string) error {
	reader, ok := s.store.(interface {
		GetOrchestratorFollowUp(context.Context, string) (domain.OrchestratorFollowUp, bool, error)
	})
	if !ok {
		return errors.New("report: follow-up reader is required")
	}
	f, found, err := reader.GetOrchestratorFollowUp(ctx, id)
	if err != nil {
		return err
	}
	if !found || f.ProjectID != worker.ProjectID || f.TargetSessionID != worker.ID || f.ForUser() {
		return apierr.Invalid("FOLLOW_UP_NOT_FOR_WORKER", "No follow-up with that id is about this worker", nil)
	}
	if f.Status != domain.FollowUpOpen {
		return apierr.Conflict("FOLLOW_UP_NOT_OPEN", "That follow-up already fired, timed out or was canceled; send the report without --follow-up", nil)
	}
	return nil
}
