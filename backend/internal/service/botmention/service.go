// Package botmention shares a chat message with the other orchestrators it
// mentions and brings their answers back to that chat.
package botmention

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd/apierr"
	reportsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/report"
)

// MaxMentions is how many orchestrators one message may mention.
const MaxMentions = 5

const (
	recheck          = 2 * time.Second
	idle             = time.Minute
	quickRecheckFor  = 10 * time.Minute
	maxPending       = 7 * 24 * time.Hour
	deliveryGrace    = time.Minute
	deliveryTimeout  = 30 * time.Second
	maxReplyInPrompt = 4000
	deliveryIDPrefix = "bot-mention:"
)

// Store is what the service reads and records.
type Store interface {
	GetProject(context.Context, string) (domain.ProjectRecord, bool, error)
	ListProjects(context.Context) ([]domain.ProjectRecord, error)
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	ListSessions(context.Context, domain.ProjectID) ([]domain.SessionRecord, error)
	InsertBotMention(context.Context, domain.BotMention) (bool, error)
	PendingBotMentions(context.Context) ([]domain.BotMention, error)
	UnsharedBotReplies(context.Context, domain.ProjectID) ([]domain.BotMention, error)
	SettleBotMention(context.Context, domain.BotMention, domain.BotMentionState, string) error
	SetBotMentionNeedsInputTold(context.Context, domain.BotMention, bool) error
	SetBotMentionCloudSequence(context.Context, domain.BotMention, int64) error
	MarkBotReplyShared(context.Context, domain.BotMention) error
	BotMentionTurn(context.Context, domain.SessionID, string) (string, bool, error)
	TurnByID(context.Context, string) (domain.ConversationTurn, error)
	WakeTurnReply(context.Context, string) (domain.TurnState, string, error)
	TurnFinalText(context.Context, string) (string, error)
}

// Chat delivers to an orchestrator's chat and shows its answer.
type Chat interface {
	RelaySharedChatTurn(ctx context.Context, id domain.SessionID, text, clientMessageID, senderName string) error
	RecordBotReply(ctx context.Context, id domain.SessionID, turnID, key string, reply domain.BotReply) error
}

// Deps configures a Service.
type Deps struct {
	Store  Store
	Chat   Chat
	Mode   func(context.Context) domain.OrchestratorMode
	Logger *slog.Logger
	Now    func() time.Time
	// DeliveryTimeout bounds each delivery; zero means the default.
	DeliveryTimeout time.Duration
}

// Service shares mentions and follows them until each is answered.
type Service struct {
	store Store
	chat  Chat
	mode  func(context.Context) domain.OrchestratorMode
	log   *slog.Logger
	now   func() time.Time
	wake  chan struct{}
	// startedAt is when the watcher started, since orchestrators that ran before a restart come back after it.
	startedAt time.Time
	// settling keeps a mention to one final outcome.
	settling sync.Mutex

	deliveryTimeout time.Duration
}

// New builds an idle Service.
func New(d Deps) *Service {
	if d.Logger == nil {
		d.Logger = slog.Default()
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	if d.DeliveryTimeout == 0 {
		d.DeliveryTimeout = deliveryTimeout
	}
	return &Service{store: d.Store, chat: d.Chat, mode: d.Mode, log: d.Logger, now: d.Now, wake: make(chan struct{}, 1),
		deliveryTimeout: d.DeliveryTimeout}
}

// Mention is an orchestrator picked in the composer.
type Mention struct {
	ProjectID domain.ProjectID
	Name      string
	// Host names the user's other machine the orchestrator runs on; the desktop delivers to it.
	Host           string
	CloudOrgID     string
	CloudSessionID domain.SessionID
}

// Plan is a checked set of mentions, ready to deliver once the message is accepted.
type Plan struct {
	// OriginNote tells the mentioning orchestrator its message was shared.
	OriginNote string
	mentions   []domain.BotMention
}

// Prepare refuses the whole message when any mentioned orchestrator cannot take it.
func (s *Service) Prepare(ctx context.Context, origin domain.SessionID, clientMessageID string, mentions []Mention) (Plan, error) {
	if s.mode(ctx).WithDefault() != domain.OrchestratorModeV2 {
		return Plan{}, apierr.Invalid("BOT_MENTIONS_V2_ONLY", "Mentioning another orchestrator needs Orchestrator V2.", nil)
	}
	if clientMessageID == "" {
		return Plan{}, apierr.Invalid("BOT_MENTION_NEEDS_MESSAGE_ID", "clientMessageId is required to mention an orchestrator", nil)
	}
	session, found, err := s.store.GetSession(ctx, origin)
	if err != nil {
		return Plan{}, errors.Errorf("read mentioning session: %w", err)
	}
	if !found || session.Kind != domain.KindOrchestrator {
		return Plan{}, apierr.Invalid("BOT_MENTIONS_ORCHESTRATOR_ONLY", "Only an orchestrator chat can mention another orchestrator.", nil)
	}
	projects, err := s.store.ListProjects(ctx)
	if err != nil {
		return Plan{}, errors.Errorf("list projects: %w", err)
	}
	shown := domain.OrchestratorNames(projects)
	type mentionKey struct {
		project domain.ProjectID
		host    string
	}
	seen := map[mentionKey]bool{}
	mentions = slices.DeleteFunc(slices.Clone(mentions), func(m Mention) bool {
		key := mentionKey{m.ProjectID, m.Host}
		again := seen[key]
		seen[key] = true
		return again
	})
	if len(mentions) > MaxMentions {
		return Plan{}, apierr.Invalid("TOO_MANY_BOT_MENTIONS", fmt.Sprintf("Mention up to %d orchestrators in one message.", MaxMentions), nil)
	}
	plan := Plan{}
	names := make([]string, 0, len(mentions))
	var followed, remote []string
	for _, mention := range mentions {
		if mention.Host != "" {
			name := senderName(orElse(mention.Name, string(mention.ProjectID))) + " on " + senderName(mention.Host)
			names = append(names, name)
			remote = append(remote, name)
			continue
		}
		if mention.CloudOrgID != "" {
			name := senderName(orElse(mention.Name, string(mention.ProjectID)))
			names = append(names, name)
			followed = append(followed, name)
			plan.mentions = append(plan.mentions, domain.BotMention{
				OriginSessionID: origin, OriginProjectID: session.ProjectID, ClientMessageID: clientMessageID,
				OriginName: senderName(shown[string(session.ProjectID)]), TargetProjectID: mention.ProjectID,
				TargetSessionID: mention.CloudSessionID, TargetName: name, CloudOrgID: mention.CloudOrgID,
			})
			continue
		}
		if mention.ProjectID == session.ProjectID {
			return Plan{}, apierr.Invalid("BOT_MENTION_SELF", "This chat already is the orchestrator you mentioned. Remove the mention and send again.", nil)
		}
		name := shown[string(mention.ProjectID)]
		target, err := s.available(ctx, mention, name)
		if err != nil {
			return Plan{}, err
		}
		names = append(names, name)
		followed = append(followed, name)
		plan.mentions = append(plan.mentions, domain.BotMention{
			OriginSessionID: origin, OriginProjectID: session.ProjectID, ClientMessageID: clientMessageID,
			OriginName: senderName(shown[string(session.ProjectID)]), TargetProjectID: mention.ProjectID,
			TargetSessionID: target.ID, TargetName: name,
		})
	}
	replies := "Their replies, or a notice that it did not reach them, will appear in this chat and be given to you with the user's next message. "
	if len(remote) > 0 {
		replies = "An answer from " + strings.Join(remote, ", ") + " arrives in this chat as a message sent from that machine. "
		if len(followed) > 0 {
			replies = "Replies from " + strings.Join(followed, ", ") + ", or a notice that it did not reach them, will appear in this chat and be given to you with the user's next message. " + replies
		}
	}
	plan.OriginNote = "The user mentioned " + strings.Join(names, ", ") + " (their other orchestrators), so AO is also sending this message there. " +
		replies +
		"Do not do the same work unless the user also asked you to; if the message was only for them, just say you are passing it on."
	return plan, nil
}

func (s *Service) available(ctx context.Context, mention Mention, name string) (domain.SessionRecord, error) {
	project, found, err := s.store.GetProject(ctx, string(mention.ProjectID))
	if err != nil {
		return domain.SessionRecord{}, errors.Errorf("read mentioned project: %w", err)
	}
	if !found || !project.ArchivedAt.IsZero() {
		return domain.SessionRecord{}, apierr.NotFound("BOT_REMOVED", fmt.Sprintf("%s was removed. Remove the mention and send again.", orElse(mention.Name, "That orchestrator")))
	}
	if project.Config.Paused {
		return domain.SessionRecord{}, apierr.Conflict("BOT_PAUSED", name+" is paused. Unpause it, or remove the mention and send again.", nil)
	}
	session, running, err := s.orchestrator(ctx, mention.ProjectID)
	if err != nil {
		return domain.SessionRecord{}, err
	}
	if !running || session.ProvisionState == domain.SessionProvisionFailed || domain.NormalizeSessionMode(session.Mode) != domain.SessionModeChat {
		return domain.SessionRecord{}, apierr.Conflict("BOT_UNAVAILABLE", name+" is not available. Open its chat to start it, or remove the mention and send again.", nil)
	}
	return session, nil
}

func (s *Service) orchestrator(ctx context.Context, project domain.ProjectID) (domain.SessionRecord, bool, error) {
	sessions, err := s.store.ListSessions(ctx, project)
	if err != nil {
		return domain.SessionRecord{}, false, errors.Errorf("list sessions of %s: %w", project, err)
	}
	var newest domain.SessionRecord
	found := false
	for _, session := range sessions {
		if session.Kind == domain.KindOrchestrator && !session.IsTerminated && (!found || session.CreatedAt.After(newest.CreatedAt)) {
			newest, found = session, true
		}
	}
	return newest, found, nil
}

// Deliver sends an accepted message to each mentioned orchestrator once, all at
// the same time. A delivery that fails is reported in the chat that mentioned it.
func (s *Service) Deliver(ctx context.Context, plan Plan, text string) {
	var relays sync.WaitGroup
	for _, mention := range plan.mentions {
		mention.CreatedAt = s.now().UTC()
		recorded, err := s.store.InsertBotMention(ctx, mention)
		if err != nil {
			s.log.Warn("bot mention not recorded", "session", mention.TargetSessionID, "error", err)
			// There is no pending row to settle, so report it directly.
			if err := s.tell(ctx, mention, domain.BotReply{Status: domain.BotReplyFailed, Reason: domain.BotReplyNotDelivered, Text: notDelivered(mention)}); err != nil {
				s.log.Warn("bot mention failure not reported", "session", mention.OriginSessionID, "error", err)
			}
			continue
		}
		if !recorded || mention.CloudOrgID != "" {
			continue
		}
		relays.Go(func() { s.deliver(ctx, mention, sharedText(mention, plan.mentions, text)) })
	}
	relays.Wait()
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func (s *Service) deliver(ctx context.Context, mention domain.BotMention, text string) {
	relay, cancel := context.WithTimeout(ctx, s.deliveryTimeout)
	defer cancel()
	err := s.relay(relay, mention, text)
	if err == nil {
		if err := s.tell(ctx, mention, domain.BotReply{Status: domain.BotReplyWorking, Text: working(mention)}); err != nil {
			s.log.Warn("bot mention progress not shown", "session", mention.OriginSessionID, "error", err)
		}
		return
	}
	if errors.Is(relay.Err(), context.DeadlineExceeded) {
		// The relay may still land, so check() settles it from the target's chat.
		s.log.Warn("bot mention not confirmed", "session", mention.TargetSessionID, "error", err)
		return
	}
	// The chat saves a message before it reaches the provider, so it may still be queued or have failed there.
	if _, saved, lookupErr := s.store.BotMentionTurn(ctx, mention.TargetSessionID, deliveryID(mention)); saved || lookupErr != nil {
		s.log.Warn("bot mention delivery error after the message was saved", "session", mention.TargetSessionID, "error", errors.Join(err, lookupErr))
		return
	}
	s.log.Warn("bot mention not delivered", "session", mention.TargetSessionID, "error", err)
	reply := domain.BotReply{Status: domain.BotReplyFailed, Reason: domain.BotReplyNotDelivered, Text: notDelivered(mention)}
	if err := s.settle(ctx, mention, domain.BotMentionFailed, reply); err != nil {
		s.log.Warn("bot mention failure not reported", "session", mention.OriginSessionID, "error", err)
	}
}

func notDelivered(m domain.BotMention) string {
	return "Your message did not reach " + m.TargetName + ". Send it again."
}

func working(m domain.BotMention) string {
	return m.TargetName + " is working on it."
}

func needsInput(m domain.BotMention) string {
	return m.TargetName + " needs an answer from you in its chat before it can reply."
}

func noWrittenReply(m domain.BotMention) string {
	return m.TargetName + " finished without a written reply. Open its chat to see what it did."
}

func unconfirmed(m domain.BotMention) domain.BotReply {
	text := "Your message is not in " + m.TargetName + "'s chat, so it will not answer. Check its chat before sending it again."
	if m.CloudOrgID != "" {
		text = "Orchestrator could not confirm that your message reached " + m.TargetName + ". Check its chat before sending it again."
	}
	return domain.BotReply{Status: domain.BotReplyFailed, Reason: domain.BotReplyUnconfirmed, Text: text}
}

func gaveUp(m domain.BotMention) string {
	return m.TargetName + " has not answered in a week, so this chat stopped waiting. Open its chat to see where it is."
}

// relay returns at the deadline even while the chat's send lock, which ignores ctx, is held.
func (s *Service) relay(ctx context.Context, mention domain.BotMention, text string) error {
	done := make(chan error, 1)
	go func() {
		done <- s.chat.RelaySharedChatTurn(ctx, mention.TargetSessionID, text, deliveryID(mention), mention.OriginName)
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// deliveryID includes the origin, since two chats may send with the same client message id.
func deliveryID(m domain.BotMention) string {
	return deliveryIDPrefix + string(m.OriginSessionID) + ":" + m.ClientMessageID
}

func sharedText(mention domain.BotMention, all []domain.BotMention, text string) string {
	note := "The user wrote this in their chat with " + mention.OriginName + ", another of their orchestrators, and mentioned you. " +
		"Your final reply to it is copied back into that chat, so make it stand on its own. File paths and links in it may belong to that orchestrator's repository. " +
		"Do not pass it on to another orchestrator unless the user asked."
	var others []string
	for _, other := range all {
		if other.TargetProjectID != mention.TargetProjectID {
			others = append(others, other.TargetName)
		}
	}
	if len(others) > 0 {
		note += " It was also sent to " + strings.Join(others, ", ") + "."
	}
	return reportsvc.AppendNoteToUserMessage("[via "+mention.OriginName+"] "+text, note)
}

// Start follows pending mentions until ctx ends.
func (s *Service) Start(ctx context.Context) <-chan struct{} {
	s.startedAt = s.now()
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			wait := idle
			if s.RunPending(ctx) > 0 {
				wait = recheck
			}
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-s.wake:
				timer.Stop()
			case <-timer.C:
			}
		}
	}()
	return done
}

// RunPending looks at every unanswered mention and returns how many are recent
// enough to look at again soon.
func (s *Service) RunPending(ctx context.Context) int {
	pending, err := s.store.PendingBotMentions(ctx)
	if err != nil {
		if ctx.Err() == nil {
			s.log.Warn("bot mentions: list pending", "error", err)
		}
		return 1
	}
	recent := 0
	for _, mention := range pending {
		if s.now().Sub(mention.CreatedAt) < quickRecheckFor {
			recent++
		}
		if err := s.check(ctx, mention); err != nil && ctx.Err() == nil {
			s.log.Warn("bot mentions: check", "session", mention.TargetSessionID, "error", err)
		}
	}
	return recent
}

func (s *Service) check(ctx context.Context, m domain.BotMention) error {
	if m.CloudOrgID != "" {
		return s.checkCloud(ctx, m)
	}
	project, found, err := s.store.GetProject(ctx, string(m.TargetProjectID))
	if err != nil {
		return err
	}
	if !found || !project.ArchivedAt.IsZero() {
		return s.fail(ctx, m, m.TargetName+" was removed before it answered.")
	}
	session, running, err := s.orchestrator(ctx, m.TargetProjectID)
	if err != nil {
		return err
	}
	if !running {
		session.ID = m.TargetSessionID
	}
	turnID, found, err := s.store.BotMentionTurn(ctx, session.ID, deliveryID(m))
	if err != nil {
		return err
	}
	if !found {
		if s.now().Sub(m.CreatedAt) < deliveryGrace {
			return nil
		}
		return s.settle(ctx, m, domain.BotMentionFailed, unconfirmed(m))
	}
	state, text, err := s.store.WakeTurnReply(ctx, turnID)
	if err != nil {
		return err
	}
	switch state {
	case domain.TurnStateCompleted:
		return s.settle(ctx, m, domain.BotMentionReplied, domain.BotReply{Status: domain.BotReplyAnswered,
			Text: orElse(text, noWrittenReply(m))})
	case domain.TurnStateRecovered:
		if text, err = s.store.TurnFinalText(ctx, turnID); err != nil {
			return err
		}
		if strings.TrimSpace(text) == "" {
			return s.fail(ctx, m, m.TargetName+"'s turn was cut short before it answered. Open its chat to see what it did.")
		}
		return s.settle(ctx, m, domain.BotMentionReplied, domain.BotReply{Status: domain.BotReplyAnswered, Text: text})
	case domain.TurnStateFailed:
		turn, err := s.store.TurnByID(ctx, turnID)
		if err != nil {
			return err
		}
		return s.fail(ctx, m, strings.TrimSpace(m.TargetName+" could not answer: its turn failed. "+turn.ErrorMessage))
	case domain.TurnStateInterrupted, domain.TurnStateCancelled:
		return s.fail(ctx, m, m.TargetName+" was stopped before it answered.")
	}
	// A dead agent process leaves its turn running until someone restores it.
	exitedSince := session.Activity.LastActivityAt
	if s.startedAt.After(exitedSince) {
		exitedSince = s.startedAt
	}
	exited := session.Activity.State == domain.ActivityExited && s.now().Sub(exitedSince) >= deliveryGrace
	if !running || exited {
		return s.fail(ctx, m, m.TargetName+" stopped running before it answered.")
	}
	if s.now().Sub(m.CreatedAt) >= maxPending {
		return s.fail(ctx, m, gaveUp(m))
	}
	return s.tellProgress(ctx, m, session.Activity.State.NeedsInput())
}

func (s *Service) tellProgress(ctx context.Context, m domain.BotMention, waiting bool) error {
	if waiting == m.NeedsInputTold {
		return nil
	}
	reply := domain.BotReply{Status: domain.BotReplyWorking, Text: working(m)}
	if waiting {
		reply = domain.BotReply{Status: domain.BotReplyNeedsInput, Text: needsInput(m)}
	}
	if err := s.tell(ctx, m, reply); err != nil {
		return err
	}
	return s.store.SetBotMentionNeedsInputTold(ctx, m, waiting)
}

func (s *Service) fail(ctx context.Context, m domain.BotMention, text string) error {
	return s.settle(ctx, m, domain.BotMentionFailed, domain.BotReply{Status: domain.BotReplyFailed, Text: text})
}

func (s *Service) settle(ctx context.Context, m domain.BotMention, state domain.BotMentionState, reply domain.BotReply) error {
	s.settling.Lock()
	defer s.settling.Unlock()
	pending, err := s.store.PendingBotMentions(ctx)
	if err != nil {
		return err
	}
	if !slices.ContainsFunc(pending, func(p domain.BotMention) bool {
		return p.OriginSessionID == m.OriginSessionID && p.ClientMessageID == m.ClientMessageID && p.TargetProjectID == m.TargetProjectID && p.CloudSequence == m.CloudSequence
	}) {
		return nil
	}
	if err := s.tell(ctx, m, reply); err != nil {
		return err
	}
	return s.store.SettleBotMention(ctx, m, state, reply.Text)
}

func (s *Service) tell(ctx context.Context, m domain.BotMention, reply domain.BotReply) error {
	origin := m.OriginSessionID
	current, running, err := s.orchestrator(ctx, m.OriginProjectID)
	if err != nil {
		return err
	}
	if running {
		origin = current.ID
	}
	reply.Name, reply.ProjectID, reply.SessionID, reply.CloudOrgID = m.TargetName, m.TargetProjectID, m.TargetSessionID, m.CloudOrgID
	reply.Mention = strings.Join([]string{string(m.OriginSessionID), m.ClientMessageID, string(m.TargetProjectID)}, ":")
	// One key for every final outcome, so a retry after a failed settle replaces its notice.
	// Waiting on the user gets its own, so it arrives as a new message.
	notice := "final"
	switch {
	case reply.Status == domain.BotReplyNeedsInput || (reply.Status == domain.BotReplyWorking && m.NeedsInputTold):
		notice = "needs_input"
	case reply.Status == domain.BotReplyWorking:
		notice = "working"
	}
	turnID, _, err := s.store.BotMentionTurn(ctx, m.OriginSessionID, m.ClientMessageID)
	if err != nil {
		return err
	}
	return s.chat.RecordBotReply(ctx, origin, turnID, reply.Mention+":"+notice, reply)
}

// UserMessage gives an orchestrator, with the user's next message, the replies
// its chat has shown since. accepted marks them given.
func (s *Service) UserMessage(ctx context.Context, orchestrator domain.SessionRecord) (string, func(noteSent bool)) {
	replies, err := s.store.UnsharedBotReplies(ctx, orchestrator.ProjectID)
	if err != nil {
		s.log.Warn("bot mentions: list replies", "projectID", orchestrator.ProjectID, "error", err)
	}
	if len(replies) == 0 {
		return "", func(bool) {}
	}
	note := "Replies from orchestrators the user mentioned, which this chat has shown since your last message:"
	for _, reply := range replies {
		name := reply.TargetName
		if reply.State == domain.BotMentionFailed {
			name += " (did not answer)"
		}
		note += "\n\n" + name + ": " + clip(reply.Reply, maxReplyInPrompt)
	}
	return note, func(noteSent bool) {
		if !noteSent {
			return
		}
		for _, reply := range replies {
			if err := s.store.MarkBotReplyShared(context.WithoutCancel(ctx), reply); err != nil {
				s.log.Warn("bot mentions: mark reply shared", "projectID", orchestrator.ProjectID, "error", err)
			}
		}
	}
}

func clip(text string, limit int) string {
	if utf8.RuneCountInString(text) <= limit {
		return text
	}
	return string([]rune(text)[:limit]) + " [cut]"
}

func orElse(value, fallback string) string {
	if strings.TrimSpace(value) == "" {
		return fallback
	}
	return value
}

func senderName(name string) string {
	name = strings.Map(func(r rune) rune {
		if r == ']' || r == '#' || r == '\n' {
			return -1
		}
		return r
	}, name)
	if runes := []rune(name); len(runes) > 60 {
		name = string(runes[:60])
	}
	return name
}
