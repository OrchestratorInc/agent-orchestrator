package report

import (
	"context"
	"sort"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// ErrTargetStopped reports a recipient whose session is stopped and can be
// started again with Inbox.Start.
var ErrTargetStopped = errors.New("report target is stopped")

// ErrRecipientGone reports a recipient that can never take its reports again,
// such as a deleted bot or a bot whose home session was deleted. The
// coordinator fails such a batch instead of retrying it.
var ErrRecipientGone = errors.New("report recipient is gone")

// Inbox routes the reports of one or more recipient kinds. The coordinator
// owns scheduling, batching, retries and expiry; an inbox only answers who
// receives a recipient's reports and which workers it waits for.
type Inbox interface {
	// Target returns the session a recipient's due batch is delivered to. ok
	// is false when no session can take the batch right now, and the batch
	// waits; ErrTargetStopped means Start can bring the session back, and
	// ErrRecipientGone that none ever will. Target must be quick: the
	// coordinator holds its lock while calling it.
	Target(ctx context.Context, recipient domain.ReportRecipient) (target domain.SessionRecord, ok bool, err error)
	// Start brings back a recipient's stopped session. The coordinator calls
	// it without its lock, since starting a session can take a while.
	Start(ctx context.Context, recipient domain.ReportRecipient) error
	// Workers returns the sessions whose activity may hold an early done
	// flush. ready is false when the recipient cannot take a batch early, and
	// the batch keeps its settlement deadline.
	Workers(ctx context.Context, recipient domain.ReportRecipient) (sessions []domain.SessionRecord, ready bool, err error)
	// RecipientFor returns the recipient whose reports a session receives,
	// so a user's message to it can carry them.
	RecipientFor(session domain.SessionRecord) (domain.ReportRecipient, bool)
}

// Inboxes routes each recipient to the inbox for its kind.
type Inboxes map[string]Inbox

// Target routes to the recipient kind's inbox. An unknown kind is gone.
func (m Inboxes) Target(ctx context.Context, recipient domain.ReportRecipient) (domain.SessionRecord, bool, error) {
	inbox, ok := m[recipient.Kind()]
	if !ok {
		return domain.SessionRecord{}, false, errors.Errorf("%w: no inbox for %q", ErrRecipientGone, recipient)
	}
	return inbox.Target(ctx, recipient)
}

// Start routes to the recipient kind's inbox.
func (m Inboxes) Start(ctx context.Context, recipient domain.ReportRecipient) error {
	inbox, ok := m[recipient.Kind()]
	if !ok {
		return nil
	}
	return inbox.Start(ctx, recipient)
}

// Workers routes to the recipient kind's inbox.
func (m Inboxes) Workers(ctx context.Context, recipient domain.ReportRecipient) ([]domain.SessionRecord, bool, error) {
	inbox, ok := m[recipient.Kind()]
	if !ok {
		return nil, false, nil
	}
	return inbox.Workers(ctx, recipient)
}

// RecipientFor asks each inbox, in kind order, whether the session receives.
func (m Inboxes) RecipientFor(session domain.SessionRecord) (domain.ReportRecipient, bool) {
	kinds := make([]string, 0, len(m))
	for kind := range m {
		kinds = append(kinds, kind)
	}
	sort.Strings(kinds)
	for _, kind := range kinds {
		if recipient, ok := m[kind].RecipientFor(session); ok {
			return recipient, true
		}
	}
	return "", false
}

// ProjectSessions lists a project's sessions.
type ProjectSessions interface {
	ListSessions(context.Context, domain.ProjectID) ([]domain.SessionRecord, error)
}

// ProjectInbox delivers a project's reports to its newest live orchestrator.
// Orchestrators come and go, so a project without one keeps its reports
// pending until one starts.
type ProjectInbox struct{ Sessions ProjectSessions }

// Target is the project's newest live orchestrator.
func (p ProjectInbox) Target(ctx context.Context, recipient domain.ReportRecipient) (domain.SessionRecord, bool, error) {
	project, ok := recipient.Project()
	if !ok {
		return domain.SessionRecord{}, false, errors.Errorf("%w: %q is not a project", ErrRecipientGone, recipient)
	}
	recs, err := p.Sessions.ListSessions(ctx, project)
	if err != nil {
		return domain.SessionRecord{}, false, err
	}
	target, ok := newestOrchestrator(recs)
	return target, ok, nil
}

// Start does nothing: orchestrators are started by the user, not by reports.
func (ProjectInbox) Start(context.Context, domain.ReportRecipient) error { return nil }

// Workers is every session of the project, ready while it has an orchestrator.
func (p ProjectInbox) Workers(ctx context.Context, recipient domain.ReportRecipient) ([]domain.SessionRecord, bool, error) {
	project, ok := recipient.Project()
	if !ok {
		return nil, false, nil
	}
	recs, err := p.Sessions.ListSessions(ctx, project)
	if err != nil {
		return nil, false, err
	}
	_, ready := newestOrchestrator(recs)
	return recs, ready, nil
}

// RecipientFor is the project of an orchestrator session.
func (ProjectInbox) RecipientFor(session domain.SessionRecord) (domain.ReportRecipient, bool) {
	if session.Kind != domain.KindOrchestrator || session.ProjectID == "" {
		return "", false
	}
	return domain.ProjectReportRecipient(session.ProjectID), true
}

// BotStore reads what a bot inbox needs: the bot, its home session, and the
// sessions it started.
type BotStore interface {
	GetBot(context.Context, domain.BotID) (domain.Bot, bool, error)
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	ListSessionsByBot(context.Context, domain.BotID) ([]domain.SessionRecord, error)
}

// BotInbox delivers a bot's reports to its one long-lived home session. The
// home is permanent, so a stopped home is started again to take them rather
// than holding reports until someone opens the bot.
type BotInbox struct {
	Store BotStore
	// Restore starts a terminated home session again.
	Restore func(context.Context, domain.SessionID) error
	// Kill ends a home session restored while its bot was being deleted.
	// Optional.
	Kill func(context.Context, domain.SessionID) error
	// Deleting reports a bot whose delete is running. Its reports wait: they
	// go with its sessions, or out once a delete that gave up leaves the bot.
	// Optional.
	Deleting func(domain.BotID) bool
}

// Target is the bot's home session. A stopped home gives ErrTargetStopped,
// and the coordinator calls Start. A hibernated home needs no start: delivery
// queues the batch and wakes it.
func (b BotInbox) Target(ctx context.Context, recipient domain.ReportRecipient) (domain.SessionRecord, bool, error) {
	if b.deleting(recipient) {
		// Starting the home now would bring back the session the delete ends.
		return domain.SessionRecord{}, false, nil
	}
	home, err := b.home(ctx, recipient)
	if err != nil {
		return domain.SessionRecord{}, false, err
	}
	if home.IsTerminated {
		if b.Restore == nil {
			return domain.SessionRecord{}, false, nil
		}
		return domain.SessionRecord{}, false, ErrTargetStopped
	}
	return home, true, nil
}

// Start restores the bot's stopped home session.
func (b BotInbox) Start(ctx context.Context, recipient domain.ReportRecipient) error {
	if b.Restore == nil || b.deleting(recipient) {
		return nil
	}
	home, err := b.home(ctx, recipient)
	if err != nil || !home.IsTerminated {
		return err
	}
	if err := b.Restore(ctx, home.ID); err != nil {
		return errors.Errorf("start home session %s for reports: %w", home.ID, err)
	}
	// A delete that started while the home was starting skipped it as
	// stopped, so nothing else would end it. Check the bot again.
	current, err := b.home(ctx, recipient)
	if !b.deleting(recipient) && !errors.Is(err, ErrRecipientGone) && (err != nil || current.ID == home.ID) {
		return err
	}
	if b.Kill != nil {
		if killErr := b.Kill(ctx, home.ID); killErr != nil {
			return errors.Errorf("end home session %s of a deleted bot: %w", home.ID, killErr)
		}
	}
	return nil
}

// Workers is every session the bot started. A bot whose home exists is always
// ready: delivery starts the home when it is stopped.
func (b BotInbox) Workers(ctx context.Context, recipient domain.ReportRecipient) ([]domain.SessionRecord, bool, error) {
	id, ok := recipient.Bot()
	if !ok || b.deleting(recipient) {
		return nil, false, nil
	}
	if _, err := b.home(ctx, recipient); errors.Is(err, ErrRecipientGone) {
		return nil, false, nil
	} else if err != nil {
		return nil, false, err
	}
	recs, err := b.Store.ListSessionsByBot(ctx, id)
	if err != nil {
		return nil, false, err
	}
	return recs, true, nil
}

// RecipientFor is the bot of a bot home session. A bot being deleted has
// none, so a message to its home does not take reports that should wait.
func (b BotInbox) RecipientFor(session domain.SessionRecord) (domain.ReportRecipient, bool) {
	if session.Kind != domain.KindBot || session.BotID == "" {
		return "", false
	}
	recipient := domain.BotReportRecipient(session.BotID)
	if b.deleting(recipient) {
		return "", false
	}
	return recipient, true
}

func (b BotInbox) deleting(recipient domain.ReportRecipient) bool {
	id, ok := recipient.Bot()
	return ok && b.Deleting != nil && b.Deleting(id)
}

func (b BotInbox) home(ctx context.Context, recipient domain.ReportRecipient) (domain.SessionRecord, error) {
	id, ok := recipient.Bot()
	if !ok {
		return domain.SessionRecord{}, errors.Errorf("%w: %q is not a bot", ErrRecipientGone, recipient)
	}
	bot, found, err := b.Store.GetBot(ctx, id)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	if !found {
		return domain.SessionRecord{}, errors.Errorf("%w: bot %s was deleted", ErrRecipientGone, id)
	}
	if bot.HomeSessionID == "" {
		return domain.SessionRecord{}, errors.Errorf("%w: bot %s has no home session", ErrRecipientGone, id)
	}
	home, found, err := b.Store.GetSession(ctx, bot.HomeSessionID)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	if !found {
		return domain.SessionRecord{}, errors.Errorf("%w: bot %s has no home session", ErrRecipientGone, id)
	}
	return home, nil
}
