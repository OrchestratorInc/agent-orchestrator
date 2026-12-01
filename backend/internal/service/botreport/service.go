// Package botreport takes the reports a bot's workers send with `ao report`
// and delivers them to the bot's home session. It is the bot counterpart of
// the project report coordinator and shares no state with it: bot reports have
// their own table and their own delivery loop, and project reports are not
// touched.
package botreport

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/report"
)

// Store is the bot report persistence boundary.
type Store interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
	GetBot(ctx context.Context, id domain.BotID) (domain.Bot, bool, error)
	InsertBotReport(ctx context.Context, report domain.BotReport) error
	ListDueBotReports(ctx context.Context, now time.Time) ([]domain.BotReport, error)
	MarkBotReportDelivered(ctx context.Context, id string, at time.Time) error
	DeferBotReport(ctx context.Context, id string, next time.Time, cause string) error
}

// Sender delivers a message to a session. A chat session queues it while a
// turn is running, so reports reach the home session in order with the
// user's own requests.
type Sender interface {
	Send(ctx context.Context, id domain.SessionID, message string) error
}

// Deps wires a Service.
type Deps struct {
	Store  Store
	Sender Sender
	Logger *slog.Logger
	// Clock and NewID default to the wall clock and random ids.
	Clock func() time.Time
	NewID func() string
	// Interval is how often due reports are looked for without a wake.
	Interval time.Duration
}

// Service accepts and delivers bot reports.
type Service struct {
	store    Store
	sender   Sender
	logger   *slog.Logger
	clock    func() time.Time
	newID    func() string
	interval time.Duration
	wake     chan struct{}
	mu       sync.Mutex
}

// ErrNotABotWorker reports a report from a session no bot started. It is a
// request error, so the API answers it with a 400.
var ErrNotABotWorker = apierr.Invalid("REPORT_BOT_WORKER_REQUIRED", "Only a bot's worker sessions report to a bot", nil)

// New builds a Service.
func New(d Deps) *Service {
	s := &Service{store: d.Store, sender: d.Sender, logger: d.Logger, clock: d.Clock, newID: d.NewID, interval: d.Interval, wake: make(chan struct{}, 1)}
	if s.logger == nil {
		s.logger = slog.Default()
	}
	if s.clock == nil {
		s.clock = func() time.Time { return time.Now().UTC() }
	}
	if s.newID == nil {
		s.newID = func() string { return "brpt_" + uuid.NewString() }
	}
	if s.interval <= 0 {
		s.interval = 5 * time.Second
	}
	return s
}

// Input is one report, already validated by the report API.
type Input struct {
	State   domain.ReportState
	Note    string
	Message string
	Outputs []domain.ReportOutput
}

// Create stores a report from a bot's worker. A report the bot must act on
// (done, needs input, stuck) is due at once; a checkpoint or message waits to
// be batched with the next one.
func (s *Service) Create(ctx context.Context, session domain.SessionRecord, in Input) (domain.BotReport, error) {
	if session.BotID == "" || session.ProjectID != "" || session.Kind != domain.KindWorker {
		return domain.BotReport{}, ErrNotABotWorker
	}
	now := s.clock()
	available := now
	switch in.State {
	case domain.ReportDone, domain.ReportNeedsInput, domain.ReportStuck:
	default:
		available = now.Add(domain.ReportBatchFallback)
	}
	created := domain.BotReport{
		ID: s.newID(), BotID: session.BotID, SessionID: session.ID,
		State: in.State, Note: in.Note, Message: in.Message, Outputs: in.Outputs,
		CreatedAt: now, AvailableAt: available,
	}
	if err := s.store.InsertBotReport(ctx, created); err != nil {
		return domain.BotReport{}, err
	}
	s.Wake()
	return created, nil
}

// Wake asks the delivery loop to look for due reports now.
func (s *Service) Wake() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// Run delivers due reports until ctx ends.
func (s *Service) Run(ctx context.Context) {
	ticker := time.NewTicker(s.interval)
	defer ticker.Stop()
	for {
		if err := s.RunDue(ctx); err != nil && ctx.Err() == nil {
			s.logger.Warn("bot reports: delivery pass failed", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-s.wake:
		}
	}
}

// RunDue delivers every due report: one message per bot, to its home session.
// A bot whose home session is stopped keeps its reports until it runs again.
func (s *Service) RunDue(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.clock()
	due, err := s.store.ListDueBotReports(ctx, now)
	if err != nil {
		return err
	}
	var errs []error
	for start := 0; start < len(due); {
		end := start
		for end < len(due) && due[end].BotID == due[start].BotID {
			end++
		}
		if err := s.deliver(ctx, due[start:end], now); err != nil {
			errs = append(errs, err)
		}
		start = end
	}
	return errors.Join(errs...)
}

func (s *Service) deliver(ctx context.Context, batch []domain.BotReport, now time.Time) error {
	botID := batch[0].BotID
	bot, found, err := s.store.GetBot(ctx, botID)
	if err != nil {
		return err
	}
	if !found || bot.HomeSessionID == "" {
		// The bot is gone or has no home session: nobody will read these.
		return s.settle(ctx, batch, now)
	}
	home, found, err := s.store.GetSession(ctx, bot.HomeSessionID)
	if err != nil {
		return err
	}
	if !found {
		return s.settle(ctx, batch, now)
	}
	if home.IsTerminated {
		// Kept until the home session runs again; invoking the bot brings it
		// back, and the next pass delivers them.
		return s.deferBatch(ctx, batch, now.Add(time.Minute), "the bot's home session is stopped")
	}
	if err := s.sender.Send(ctx, home.ID, s.render(ctx, batch)); err != nil {
		return errors.Join(err, s.deferBatch(ctx, batch, now.Add(backoff(batch)), err.Error()))
	}
	return s.settle(ctx, batch, now)
}

func (s *Service) settle(ctx context.Context, batch []domain.BotReport, now time.Time) error {
	var errs []error
	for _, report := range batch {
		if err := s.store.MarkBotReportDelivered(ctx, report.ID, now); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (s *Service) deferBatch(ctx context.Context, batch []domain.BotReport, next time.Time, cause string) error {
	var errs []error
	for _, report := range batch {
		if err := s.store.DeferBotReport(ctx, report.ID, next, cause); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// backoff doubles from 10 seconds per failed attempt, up to 5 minutes.
func backoff(batch []domain.BotReport) time.Duration {
	attempts := int64(0)
	for _, report := range batch {
		attempts = max(attempts, report.Attempts)
	}
	delay := 10 * time.Second
	for range min(attempts, 5) {
		delay *= 2
	}
	return min(delay, 5*time.Minute)
}

// render is the message the home session receives. Its heading is the one
// the bot's prompt tells it to expect.
func (s *Service) render(ctx context.Context, batch []domain.BotReport) string {
	var b strings.Builder
	b.WriteString("Reports since your previous turn (from your workers, not the user):\n")
	names := map[domain.SessionID]string{}
	for _, report := range batch {
		name, ok := names[report.SessionID]
		if !ok {
			name = string(report.SessionID)
			if rec, found, err := s.store.GetSession(ctx, report.SessionID); err == nil && found && strings.TrimSpace(rec.DisplayName) != "" {
				name = fmt.Sprintf("%s (%s)", rec.DisplayName, report.SessionID)
			}
			names[report.SessionID] = name
		}
		b.WriteString("- ")
		b.WriteString(name)
		if report.State != "" {
			fmt.Fprintf(&b, " [%s]: %s", report.State, report.Note)
		} else {
			fmt.Fprintf(&b, ": %s", report.Message)
		}
		for _, output := range report.Outputs {
			fmt.Fprintf(&b, "\n  %s: %s", output.Kind, output.Reference)
		}
		b.WriteString("\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

// ReportAPI adapts Service to the report API, which takes every worker's
// `ao report` and hands a bot worker's here.
type ReportAPI struct{ Service *Service }

// CreateBotReport stores a bot worker's report and returns it in the report
// API's shape. It has no project and no project delivery state.
func (a ReportAPI) CreateBotReport(ctx context.Context, session domain.SessionRecord, in report.CreateInput) (domain.ReportRecord, error) {
	created, err := a.Service.Create(ctx, session, Input{State: in.State, Note: in.Note, Message: in.Message, Outputs: in.Outputs})
	if err != nil {
		return domain.ReportRecord{}, err
	}
	return domain.ReportRecord{
		ID: created.ID, SessionID: created.SessionID, State: created.State, Note: created.Note,
		Message: created.Message, Outputs: created.Outputs, CreatedAt: created.CreatedAt,
		DeliveryState: domain.ReportPending, AvailableAt: created.AvailableAt, RepeatCount: 1,
	}, nil
}
