package session

import (
	"context"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

// OrchestratorGreetingMessagePrefix starts the client message id of the note
// that asks a new orchestrator for its first message.
const OrchestratorGreetingMessagePrefix = domain.OrchestratorGreetingMessagePrefix

// orchestratorGreetingBudget bounds the background send of the greeting note:
// it waits for the new session's agent to come up.
const orchestratorGreetingBudget = 5 * time.Minute

// orchestratorGreetingRetry is how often the greeting tries again while the new
// chat is still starting: a chat starts after its session returns, and a send
// before its agent is up finds no chat to deliver to.
const orchestratorGreetingRetry = 500 * time.Millisecond

// clientMessageSender is the manager's send with an idempotency key, so a
// retried greeting never asks twice.
type clientMessageSender interface {
	SendWithClientMessageID(ctx context.Context, id domain.SessionID, message, clientMessageID string) error
}

// wantsOrchestratorGreeting reports whether the orchestrator about to start is
// the first one of a project made in the New orchestrator pop-up: its identity
// is set up and no orchestrator ever ran in the project. Only that one greets.
// A start that failed never ran, so the Retry after it still greets.
func (s *Service) wantsOrchestratorGreeting(ctx context.Context, projectID domain.ProjectID, project domain.ProjectRecord) bool {
	identity := project.Config.Identity
	return identity != nil && identity.SetUp && s.noOrchestratorRan(ctx, projectID)
}

// noOrchestratorRan reports whether no orchestrator ever ran in the project. A start that failed never ran.
func (s *Service) noOrchestratorRan(ctx context.Context, projectID domain.ProjectID) bool {
	before, err := s.List(ctx, ListFilter{ProjectID: projectID, OrchestratorOnly: true})
	if err != nil {
		return false
	}
	for _, sess := range before {
		if sess.ProvisionState.WithDefault() != domain.SessionProvisionFailed {
			return false
		}
	}
	return true
}

// SetOrchestratorMode supplies the current interface mode for V2-only startup messages.
func (s *Service) SetOrchestratorMode(mode func(context.Context) domain.OrchestratorMode) {
	s.orchestratorMode = mode
}

// greetReturningOrchestrator covers explicit restores and resumes as well as
// EnsureChat bringing back an ended conversation.
func (s *Service) greetReturningOrchestrator(ctx context.Context, sess domain.Session) {
	if sess.Kind != domain.KindOrchestrator || sess.Mode != domain.SessionModeChat {
		return
	}
	project, ok, err := s.store.GetProject(ctx, string(sess.ProjectID))
	if err == nil && ok && s.greets(ctx, project, sess) {
		// A restore greets before the chat is ready, and the greeting belongs below the switch line.
		s.writeOrchestratorV2Marker(ctx, project, sess)
		s.greetOrchestrator(ctx, project, sess, false)
	}
}

func (s *Service) greets(ctx context.Context, project domain.ProjectRecord, sess domain.Session) bool {
	return sess.Mode == domain.SessionModeChat && project.Config.Identity != nil && project.Config.Identity.SetUp && !project.Config.Paused &&
		s.orchestratorMode != nil && s.orchestratorMode(ctx) == domain.OrchestratorModeV2
}

// leftV2 drops a greeting claimed as V2 was turned off, which would keep the next stay in V2 silent.
func (s *Service) leftV2(ctx context.Context, projectID string) bool {
	left := s.orchestratorMode(ctx) != domain.OrchestratorModeV2
	if left {
		s.greetedInV2.Delete(projectID)
	}
	return left
}

// greetMovedOrchestrator opens the chat of an orchestrator that moved from V1:
// as a new one when its chat is empty, else as one coming back to its history.
func (s *Service) greetMovedOrchestrator(ctx context.Context, project domain.ProjectRecord, sess domain.Session, empty bool) {
	if !s.greets(ctx, project, sess) {
		return
	}
	if _, greeted := s.greetedInV2.LoadOrStore(project.ID, false); greeted {
		return
	}
	if s.leftV2(ctx, project.ID) {
		return
	}
	if sess.Activity.State == domain.ActivityExited || s.userResuming(sess.ID) {
		go s.wakeMovedOrchestrator(context.WithoutCancel(ctx), project, sess)
		return
	}
	if greeted, _ := s.greetedInV2.Load(project.ID); greeted != true {
		s.greetOrchestrator(ctx, project, sess, empty)
	}
}

func (s *Service) countUserResume(id domain.SessionID, change int) {
	s.userResumesMu.Lock()
	defer s.userResumesMu.Unlock()
	if s.userResumes == nil {
		s.userResumes = map[domain.SessionID]int{}
	}
	s.userResumes[id] += change
	if s.userResumes[id] == 0 {
		delete(s.userResumes, id)
	}
}

func (s *Service) userResuming(id domain.SessionID) bool {
	s.userResumesMu.Lock()
	defer s.userResumesMu.Unlock()
	return s.userResumes[id] > 0
}

// wakeMovedOrchestrator greets once a sleeping agent, as after an app restart, is awake, whoever wakes it: the
// daemon's own relaunch does not greet, while the user's resume does.
func (s *Service) wakeMovedOrchestrator(ctx context.Context, project domain.ProjectRecord, sess domain.Session) {
	bg, cancel := context.WithTimeout(ctx, orchestratorGreetingBudget)
	defer cancel()
	_, err := s.manager.ResumeAgentWithMode(bg, sess.ID)
	for errors.Is(err, sessionmanager.ErrResumeInProgress) || errors.Is(err, sessionmanager.ErrAgentNotExited) && s.userResuming(sess.ID) {
		select {
		case <-bg.Done():
			err = bg.Err()
		case <-time.After(orchestratorGreetingRetry):
			if !errors.Is(err, sessionmanager.ErrAgentNotExited) {
				_, err = s.manager.ResumeAgentWithMode(bg, sess.ID)
			}
		}
	}
	if err != nil && !errors.Is(err, sessionmanager.ErrAgentNotExited) {
		if s.logger != nil {
			s.logger.Warn("session: wake moved orchestrator", "projectID", project.ID, "sessionID", sess.ID, "error", err)
		}
		return
	}
	if greeted, _ := s.greetedInV2.Load(project.ID); greeted != true {
		s.greetReturningOrchestrator(ctx, sess)
	}
}

// GreetSetUpOrchestrator greets once the user answered or skipped the
// first-open setup of an orchestrator that was already running by then.
func (s *Service) GreetSetUpOrchestrator(ctx context.Context, projectID domain.ProjectID) {
	marker, ok := s.store.(orchestratorV2Marker)
	if !ok {
		return
	}
	project, err := s.requireProject(ctx, projectID)
	if err != nil {
		return
	}
	existing, err := s.activeOrchestrators(ctx, projectID)
	if err != nil || len(existing) == 0 {
		return
	}
	home := newestSession(existing)
	if s.movingToChat(ctx, home.ID) != nil {
		// Its history is still coming over; the open page greets it once that is done.
		return
	}
	if asksFirstFocus(project) {
		if s.finishesMovedWork(ctx, project.ID, home) {
			return
		}
		if _, moved := s.movedWork.LoadAndDelete(project.ID); moved {
			s.greetedInV2.Delete(project.ID)
		}
	}
	conversation, err := marker.ConversationForSession(ctx, home.ID)
	if err != nil && !errors.Is(err, domain.ErrNoConversation) {
		return
	}
	if s.greets(ctx, project, home) {
		s.writeOrchestratorV2Marker(ctx, project, home)
	}
	s.greetMovedOrchestrator(ctx, project, home, conversation.LatestSequence == 0)
}

// AskPendingFirstFocus has converted orchestrators set up while this daemon was still in V1, as another computer's may be
// for a moment, ask their first question once it turns to V2.
func (s *Service) AskPendingFirstFocus(ctx context.Context) {
	lister, ok := s.store.(interface {
		ListProjects(ctx context.Context) ([]domain.ProjectRecord, error)
	})
	if !ok {
		return
	}
	projects, err := lister.ListProjects(ctx)
	if err != nil {
		if s.logger != nil {
			s.logger.Warn("orchestrator mode: list projects for their first question", "err", err)
		}
		return
	}
	for _, project := range projects {
		if asksFirstFocus(project) {
			s.GreetSetUpOrchestrator(ctx, domain.ProjectID(project.ID))
		}
	}
}

// greetOrchestrator sends one hidden note per start. Retries share its id,
// while a restored conversation must not deduplicate a later start.
func (s *Service) greetOrchestrator(ctx context.Context, project domain.ProjectRecord, sess domain.Session, first bool) {
	if !s.greets(ctx, project, sess) {
		return
	}
	s.greetedInV2.Store(project.ID, true)
	if s.leftV2(ctx, project.ID) {
		return
	}
	if asksFirstFocus(project) {
		s.askFirstFocus(ctx, project, sess.ID, !first)
		return
	}
	review := project.Config.Identity.PendingObjectiveReview()
	if review != nil && !first {
		// The note about its new objective speaks first instead of the summary.
		if ready := s.objectiveReviewReady.Load(); ready != nil {
			(*ready)()
		}
		return
	}
	text := orchestratorStartupSummary(project)
	clientMessageID := OrchestratorGreetingMessagePrefix + project.ID
	if first {
		text = orchestratorGreetingPrompt(project)
		if teller, ok := s.store.(objectiveReviewTeller); ok && review != nil {
			s.greeting.Store(project.ID, true)
			s.sendOrchestratorNote(ctx, project.ID, sess.ID, text, clientMessageID, func(ctx context.Context, sent error) {
				defer s.greeting.Delete(project.ID)
				if sent != nil {
					return
				}
				if err := teller.ObjectiveReviewTold(ctx, project.ID, project.Config.Identity.Objective, review.At); err != nil && s.logger != nil {
					s.logger.Warn("session: record the objective a greeting covers", "projectID", project.ID, "error", err)
				}
			})
			return
		}
	} else {
		clientMessageID += ":" + uuid.NewString()
	}
	s.sendOrchestratorNote(ctx, project.ID, sess.ID, text, clientMessageID, nil)
}

// objectiveReviewTeller records which objective an orchestrator was told of.
type objectiveReviewTeller interface {
	ObjectiveReviewTold(ctx context.Context, id, objective string, at time.Time) error
}

// OnObjectiveReviewReady calls fn when an orchestrator that came back has a change of objective to hear of.
func (s *Service) OnObjectiveReviewReady(fn func()) {
	s.objectiveReviewReady.Store(&fn)
}

// SendObjectiveReview sends the hidden note about a change of objective. A retry with the same key asks once, unless the
// turn of the one before failed.
func (s *Service) SendObjectiveReview(ctx context.Context, project domain.ProjectID, id domain.SessionID, text, key string) error {
	sender, ok := s.manager.(clientMessageSender)
	if !ok {
		return errors.New("this session manager cannot send a note once")
	}
	if _, greeting := s.greeting.Load(string(project)); greeting {
		return errors.New("its first greeting is on the way")
	}
	messageID := objectiveReviewMessageID(project, key)
	note, err := s.openingNote(ctx, id, messageID)
	if err != nil || note.Sent {
		return err
	}
	err = sender.SendWithClientMessageID(ctx, id, text, note.MessageID)
	if err == nil || errors.Is(err, domain.ErrClientMessageConflict) {
		return nil
	}
	if after, lookErr := s.openingNote(ctx, id, messageID); lookErr == nil && after.MessageID != note.MessageID {
		return errors.Errorf("%w: %w", domain.ErrNoteTurnFailed, err)
	}
	return err
}

// ObjectiveReviewNote tells how the note about a change of objective fared: its own one, or the first greeting that covered it.
func (s *Service) ObjectiveReviewNote(ctx context.Context, project domain.ProjectID, id domain.SessionID, key string) (domain.OpeningQuestion, error) {
	note, err := s.openingNote(ctx, id, objectiveReviewMessageID(project, key))
	if err != nil || note.Sent || note.Lost {
		return note, err
	}
	return s.openingNote(ctx, id, OrchestratorGreetingMessagePrefix+string(project))
}

func objectiveReviewMessageID(project domain.ProjectID, key string) string {
	return OrchestratorGreetingMessagePrefix + string(project) + ":objective:" + key
}

// sendOrchestratorNote sends a hidden note in the background, once the orchestrator's chat is up, and tells then, if any,
// how that went.
func (s *Service) sendOrchestratorNote(ctx context.Context, projectID string, id domain.SessionID, text, clientMessageID string, then func(context.Context, error)) {
	go func() {
		bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), orchestratorGreetingBudget)
		defer cancel()
		err := s.deliverOrchestratorNote(bg, id, text, clientMessageID)
		if then != nil {
			then(bg, err)
		}
		if err != nil && s.logger != nil {
			s.logger.Warn("session: greet new orchestrator", "projectID", projectID, "sessionID", id, "error", err)
		}
	}()
}

func (s *Service) deliverOrchestratorNote(ctx context.Context, id domain.SessionID, text, clientMessageID string) error {
	send := func() error {
		if sender, ok := s.manager.(clientMessageSender); ok {
			return sender.SendWithClientMessageID(ctx, id, text, clientMessageID)
		}
		return s.manager.Send(ctx, id, text, nil)
	}
	err := send()
	for errors.Is(err, chatsvc.ErrNoController) {
		select {
		case <-ctx.Done():
			err = ctx.Err()
		case <-time.After(orchestratorGreetingRetry):
			err = send()
		}
	}
	return err
}

// askFirstFocus has a converted orchestrator ask what to focus on.
func (s *Service) askFirstFocus(ctx context.Context, project domain.ProjectRecord, id domain.SessionID, history bool) {
	go func() {
		bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), orchestratorGreetingBudget)
		defer cancel()
		// One id until the question reached the user: a retry after a restart never asks the chat twice.
		question, err := s.firstFocusQuestion(bg, project.ID, id)
		if err == nil && !question.Sent {
			err = s.deliverOrchestratorNote(bg, id, orchestratorFirstFocusPrompt(project, history), question.MessageID)
		}
		if marker, ok := s.store.(firstFocusMarker); err == nil && ok {
			err = marker.MarkFirstFocusAsked(bg, project.ID)
		}
		if err != nil && s.logger != nil {
			s.logger.Warn("session: ask a converted orchestrator's first question", "projectID", project.ID, "sessionID", id, "error", err)
		}
	}()
}

// firstFocusMarker records that a converted orchestrator asked its first question.
type firstFocusMarker interface {
	MarkFirstFocusAsked(ctx context.Context, id string) error
}

// firstFocusTracker finds a first question that was lost before the user saw it.
type firstFocusTracker interface {
	ConversationForSession(ctx context.Context, session domain.SessionID) (domain.ConversationRecord, error)
	OpeningQuestion(ctx context.Context, conversationID, clientMessageID string) (domain.OpeningQuestion, error)
	AskFirstFocusAgain(ctx context.Context, id string) error
}

func (s *Service) firstFocusQuestion(ctx context.Context, projectID string, session domain.SessionID) (domain.OpeningQuestion, error) {
	return s.openingNote(ctx, session, OrchestratorGreetingMessagePrefix+projectID+":focus")
}

func (s *Service) openingNote(ctx context.Context, session domain.SessionID, messageID string) (domain.OpeningQuestion, error) {
	question := domain.OpeningQuestion{MessageID: messageID}
	tracker, ok := s.store.(firstFocusTracker)
	if !ok {
		return question, nil
	}
	conversation, err := tracker.ConversationForSession(ctx, session)
	if errors.Is(err, domain.ErrNoConversation) {
		return question, nil
	}
	if err != nil {
		return question, err
	}
	return tracker.OpeningQuestion(ctx, conversation.ID, question.MessageID)
}

// reopenLostFirstFocus has a converted orchestrator ask again when the app stopped before its first question was shown.
// Right after a start the turn it was lost in may still count as running, so this follows it until it asks or ends.
func (s *Service) reopenLostFirstFocus(ctx context.Context, projectID domain.ProjectID, session domain.SessionID) {
	tracker, ok := s.store.(firstFocusTracker)
	if !ok {
		return
	}
	if _, following := s.firstFocusFollowed.LoadOrStore(projectID, true); following {
		return
	}
	go func() {
		defer s.firstFocusFollowed.Delete(projectID)
		bg, cancel := context.WithTimeout(context.WithoutCancel(ctx), orchestratorGreetingBudget)
		defer cancel()
		question, err := s.firstFocusQuestion(bg, string(projectID), session)
		for err == nil && question.Running {
			select {
			case <-bg.Done():
				return
			case <-time.After(orchestratorGreetingRetry):
				question, err = s.firstFocusQuestion(bg, string(projectID), session)
			}
		}
		if err == nil && question.Lost && !question.Sent {
			if err = tracker.AskFirstFocusAgain(bg, string(projectID)); err == nil {
				s.GreetSetUpOrchestrator(bg, projectID)
			}
		}
		if err != nil && s.logger != nil {
			s.logger.Warn("session: look for a lost first question", "projectID", projectID, "sessionID", session, "error", err)
		}
	}()
}

// finishesMovedWork reports whether an orchestrator still has to finish the task, or get the answer, that its terminal
// closed on. Today's focus follows on the first open after that.
func (s *Service) finishesMovedWork(ctx context.Context, projectID string, sess domain.Session) bool {
	tracker, ok := s.store.(firstFocusTracker)
	if !ok {
		return false
	}
	held, moved := s.movedWork.Load(projectID)
	var moves []string
	if move, _ := held.(string); move != "" {
		moves = append(moves, move)
	}
	if status, err := s.InterfaceTransitionStatus(ctx, sess.ID); err == nil && status.Transition != nil && status.Transition.TargetMode == domain.SessionModeChat {
		moves = append(moves, status.Transition.ID)
	}
	if len(moves) == 0 {
		return false
	}
	conversation, err := tracker.ConversationForSession(ctx, sess.ID)
	if err != nil {
		return moved
	}
	working := sess.Activity.State == domain.ActivityActive || sess.Activity.State.NeedsInput()
	for _, move := range moves {
		for _, kind := range []domain.OrchestratorMoveNoteKind{domain.OrchestratorMoveContinues, domain.OrchestratorMoveAsksAgain} {
			note, err := tracker.OpeningQuestion(ctx, conversation.ID, domain.OrchestratorMoveNoteMessageID(kind, move))
			if err != nil || note.Running || working && (note.Sent || note.Lost) {
				return true
			}
			if note.Sent || note.Lost {
				moved = false
			}
		}
	}
	return moved
}

// asksFirstFocus reports whether the orchestrator came from a project on the
// move to V2 and still has to ask what to focus on.
func asksFirstFocus(project domain.ProjectRecord) bool {
	identity := project.Config.Identity
	return identity != nil && identity.FirstFocus == domain.FirstFocusAsk && identity.Objective == ""
}

func orchestratorFirstFocusPrompt(project domain.ProjectRecord, history bool) string {
	name := strings.TrimSpace(project.DisplayName)
	if identity := project.Config.Identity; identity != nil && strings.TrimSpace(identity.Name) != "" {
		name = strings.TrimSpace(identity.Name)
	}
	return orchestratorv2.FirstFocus(orchestratorv2.FirstFocusInput{Name: name, ID: project.ID, History: history})
}

func orchestratorGreetingPrompt(project domain.ProjectRecord) string {
	in := orchestratorv2.GreetingInput{Name: strings.TrimSpace(project.DisplayName)}
	if identity := project.Config.Identity; identity != nil {
		if n := strings.TrimSpace(identity.Name); n != "" {
			in.Name = n
		}
		in.Objective = identity.Objective
		in.NeedsRules = identity.ObjectiveRules == "" || identity.ObjectiveRulesFor != ""
		in.Ready = identity.ObjectiveTemplate != "" && identity.ObjectiveRules != ""
		in.Watching = identity.PRWatch
	}
	return orchestratorv2.Greeting(in)
}

// orchestratorStartupSummary has the orchestrator tell the user what they will get from it. It reads its schedule and
// watched PRs first so it says only what is true, but it never explains how it works: that is its own business.
func orchestratorStartupSummary(project domain.ProjectRecord) string {
	return orchestratorv2.StartupSummary(project.ID)
}
