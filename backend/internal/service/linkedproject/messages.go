package linkedproject

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	// PlaceHere names this computer in a request.
	PlaceHere       = "here"
	cloudName       = "Cloud"
	deliveryTimeout = 45 * time.Second
	messageIDPrefix = "place-message:"
)

// Why a Deliver gave the session nothing. After any other error the message may
// have arrived.
var (
	// ErrSessionEnded found no running session.
	ErrSessionEnded = errors.New("session ended")
	// ErrAgentExited found a session whose agent does not run.
	ErrAgentExited = errors.New("agent exited")
	// ErrNotYet found a session that cannot take a message now.
	ErrNotYet = errors.New("session cannot take a message now")
)

// messageWait is a message that a session could not take yet.
type messageWait struct {
	tries int
	until time.Time
}

// receive delivers the messages of an answer, each at most once, and queues
// what to tell AO Cloud about them. retry is when to look again at those that
// have to wait here, zero without any; later ones for the same session wait
// behind them.
func (s *Service) receive(ctx context.Context, answer SyncAnswer) (retry time.Duration) {
	waits := map[string]messageWait{}
	hold := func(id string, wait messageWait) {
		waits[id] = wait
		if left := wait.until.Sub(s.d.Now()); retry == 0 || left < retry {
			retry = max(left, time.Second)
		}
	}
	for _, p := range answer.Projects {
		if p.Status != linkOK {
			continue
		}
		held := map[string]bool{}
		for _, m := range p.Messages {
			if held[m.To] {
				continue
			}
			wait := s.waits[m.ID]
			if s.d.Now().Before(wait.until) {
				held[m.To] = true
				hold(m.ID, wait)
				continue
			}
			result, reason, err := s.receiveOne(ctx, p, m)
			if err != nil {
				s.d.Logger.Warn("linked projects: deliver message", "message", m.ID, "session", m.To, "err", err)
				held[m.To] = true
				hold(m.ID, messageWait{tries: wait.tries + 1, until: s.d.Now().Add(min(messageRetry<<min(wait.tries, 10), maxMessageRetry))})
				continue
			}
			done := HandledMessage{ID: m.ID, Result: result, Reason: clip(reason, 200)}
			if !slices.Contains(s.handled, done) {
				s.handled = append(s.handled, done)
			}
		}
	}
	s.waits = waits
	return retry
}

func (s *Service) receiveOne(ctx context.Context, p ProjectAnswer, m Message) (domain.ProjectMessageResult, string, error) {
	taken, result, reason, err := s.d.Store.TakeProjectMessage(ctx, m.ID, s.d.Now().UTC())
	if err != nil {
		return "", "", err
	}
	switch {
	case !taken && result != domain.ProjectMessageDelivering:
		return result, reason, nil
	case !taken:
		result, reason = domain.ProjectMessageRefused, "That computer stopped while it delivered the message, so it may not have arrived."
	default:
		if reason, err = s.refusal(ctx, p.LocalProjectID, m); err == nil && reason == "" {
			reason, err = s.deliver(ctx, p, m)
		}
		if err != nil {
			return "", "", errors.Join(err, s.d.Store.ReleaseProjectMessage(context.WithoutCancel(ctx), m.ID))
		}
		result = domain.ProjectMessageDelivered
		if reason != "" {
			result = domain.ProjectMessageRefused
		}
	}
	return result, reason, s.d.Store.SettleProjectMessage(context.WithoutCancel(ctx), m.ID, result, reason)
}

// refusal says why a session cannot take a message, or "".
func (s *Service) refusal(ctx context.Context, project domain.ProjectID, m Message) (string, error) {
	rec, found, err := s.d.Store.GetSession(ctx, domain.SessionID(m.To))
	if err != nil {
		return "", err
	}
	if !found || rec.ProjectID != project || !shown(rec) {
		return "This project has no session " + m.To + " on that computer.", nil
	}
	at, err := s.whereNow(ctx, rec)
	if err != nil {
		return "", err
	}
	if at.Place != s.d.HostID {
		return fmt.Sprintf("Session %s moved. It continues as session %s in another place.", m.To, at.SessionID), nil
	}
	if rec.IsTerminated {
		return "Session " + m.To + " ended.", nil
	}
	if origin := rec.CloudOrigin; m.OnlyIfWalled &&
		(origin == nil || !origin.Walled || m.From.Place != domain.PlaceCloud || origin.SessionID != m.From.SessionID) {
		return "That computer lets a Cloud session message only the sandboxed sessions it started, and session " + m.To + " is not one of them.", nil
	}
	return "", nil
}

// shown reports whether a session is one the other places see.
func shown(rec domain.SessionRecord) bool {
	return rec.Kind != domain.KindSubagent && !rec.IsTaskPreparation && rec.RequestedOutput != domain.RequestedOutputRoutine
}

// deliver gives the session the message, or says why it did not. An error means
// that the session got nothing and can be tried again.
func (s *Service) deliver(ctx context.Context, p ProjectAnswer, m Message) (refused string, err error) {
	ctx, cancel := context.WithTimeout(ctx, deliveryTimeout)
	defer cancel()
	cards, cardsErr := s.d.Store.RemoteSessionCards(ctx, p.LocalProjectID)
	fromOrchestrator := cardsErr == nil && slices.ContainsFunc(cards, func(card domain.SessionCard) bool {
		return card.Kind == domain.KindOrchestrator && card.Place == m.From.Place && card.ID == m.From.SessionID
	})
	sender := placeName(m.From.Place, p.Computers)
	name := cmp.Or(m.From.Title, sender)
	if m.From.SessionID != "" {
		sender = m.From.SessionID + " on " + sender
		if m.From.Title != "" {
			sender += fmt.Sprintf(", %q", m.From.Title)
		}
	}
	if fromOrchestrator {
		sender = "orchestrator " + sender
	}
	text := "[from " + strings.NewReplacer("[", "(", "]", ")").Replace(received(sender, 300)) + "] " + domain.SanitizeControlChars(m.Text)
	now := s.d.Now()
	switch err := s.d.Deliver(ctx, domain.SessionID(m.To), received(name, maxName), text, messageIDPrefix+m.ID); {
	case err == nil, errors.Is(err, ports.ErrDeliveryUnconfirmed):
	case errors.Is(err, ErrNotYet):
		return "", err
	case errors.Is(err, ErrSessionEnded):
		return "Session " + m.To + " ended.", nil
	case errors.Is(err, ErrAgentExited):
		return "The agent of session " + m.To + " is not running.", nil
	default:
		s.d.Logger.Warn("linked projects: deliver message", "message", m.ID, "session", m.To, "err", err)
		return "Delivery did not finish, so the message may not have arrived.", nil
	}
	err = cardsErr
	if fromOrchestrator {
		// New work, as from an orchestrator here.
		err = s.d.Store.RecordSessionInteraction(ctx, domain.SessionID(m.To), "", now)
	}
	if err != nil {
		s.d.Logger.Warn("linked projects: record new work", "message", m.ID, "session", m.To, "err", err)
	}
	return "", nil
}

// Outgoing is a message for a session named by an id, wherever it runs.
type Outgoing struct {
	To string
	// Place is where the session runs: "cloud", a computer's name or id,
	// PlaceHere, or empty when only one place has it.
	Place string
	// Sender is the session here that sends it, of any project, empty when a
	// person does.
	Sender domain.SessionID
	Text   string
}

// Sent says what became of a message to another place.
type Sent struct {
	Place     string
	PlaceName string
	State     string
}

// Send passes a message on when its session runs in another place. It returns
// nil when the session is one of this computer's.
func (s *Service) Send(ctx context.Context, out Outgoing) (*Sent, error) {
	target, err := s.resolve(ctx, out.To, out.Place)
	if err != nil || target == nil {
		return nil, err
	}
	in := MessageInput{
		LocalProjectID: target.link.ProjectID,
		To:             domain.SessionRef{Place: target.card.Place, SessionID: target.card.ID},
		Text:           out.Text, IdempotencyKey: uuid.NewString(),
	}
	if out.Sender != "" {
		// Without From it would count as the person's own.
		in.From, in.Text = out.Sender, strings.TrimPrefix(out.Text, "[from "+string(out.Sender)+"] ")
	}
	receipt, err := s.d.Cloud.Send(ctx, in)
	if err != nil && !errors.As(err, new(*apierr.Error)) {
		receipt, err = s.d.Cloud.Send(ctx, in)
	}
	if err != nil {
		if errors.As(err, new(*apierr.Error)) {
			return nil, err
		}
		s.d.Logger.Warn("linked projects: send message", "err", err)
		return nil, apierr.Unavailable("CLOUD_UNREACHABLE", "AO Cloud did not answer, so the message may not have been sent. Sessions on this computer are not affected.")
	}
	return &Sent{Place: target.card.Place, PlaceName: placeName(target.card.Place, target.link.Computers), State: receipt.State}, nil
}

type remoteSession struct {
	link domain.ProjectLink
	card domain.SessionCard
}

// resolve finds the session in another place that an id and a place name, or
// nil when they name one of this computer's.
func (s *Service) resolve(ctx context.Context, id, place string) (*remoteSession, error) {
	place = strings.TrimSpace(place)
	if strings.EqualFold(place, PlaceHere) || place == s.d.HostID {
		return nil, nil
	}
	found, known, err := s.remoteNamed(ctx, id, place)
	if err != nil {
		return nil, err
	}
	if !known {
		return nil, apierr.NotFound("PLACE_NOT_FOUND", fmt.Sprintf("No linked project has a place called %q. `ao session ls --everywhere` shows the places.", place))
	}
	if place != "" && len(found) == 0 {
		return nil, apierr.NotFound("SESSION_NOT_FOUND", fmt.Sprintf("There is no session %s in %s.", id, place))
	}
	if place != "" {
		return choose(id, found, false)
	}
	here, isHere, err := s.d.Store.GetSession(ctx, domain.SessionID(id))
	if err != nil {
		return nil, err
	}
	if !isHere {
		return choose(id, found, false)
	}
	if here.IsTerminated {
		at, err := s.whereNow(ctx, here)
		if err != nil || at.Place == s.d.HostID {
			return nil, err
		}
		// It has a new id there.
		moved, _, err := s.remoteNamed(ctx, at.SessionID, at.Place)
		if moved = live(moved); err != nil || len(moved) > 0 {
			return first(moved), err
		}
		if here.Kind != domain.KindOrchestrator || here.MovedTo == nil {
			return nil, nil
		}
		// It moved on from there. A project has one orchestrator, whatever its id.
		now, err := s.OrchestratorNow(ctx, here.ProjectID, *here.MovedTo)
		if err != nil || now == nil {
			return nil, err
		}
		moved, _, err = s.remoteNamed(ctx, now.SessionID, now.Place)
		return first(live(moved)), err
	}
	// Every computer numbers its sessions, so another project's says nothing.
	found = slices.DeleteFunc(live(found), func(r remoteSession) bool { return r.link.ProjectID != here.ProjectID })
	if len(found) == 0 {
		return nil, nil
	}
	return choose(id, found, true)
}

func first(found []remoteSession) *remoteSession {
	if len(found) == 0 {
		return nil
	}
	return &found[0]
}

// Suggest adds to the refusal of a send to an ended session here where else a
// session with its id runs.
func (s *Service) Suggest(ctx context.Context, id string, err error) error {
	refusal := (*apierr.Error)(nil)
	if !errors.As(err, &refusal) {
		return err
	}
	here, isHere, readErr := s.d.Store.GetSession(ctx, domain.SessionID(id))
	if readErr != nil || !isHere || !here.IsTerminated {
		return err
	}
	if at, readErr := s.whereNow(ctx, here); readErr == nil && at.Place != s.d.HostID {
		message := "That session moved and has a new id now. Find it with `ao session ls --everywhere`, then use that id."
		if here.Kind == domain.KindOrchestrator {
			if latest, found, readErr := s.d.Store.LatestOrchestrator(ctx, here.ProjectID); readErr == nil && found && !latest.IsTerminated {
				message = fmt.Sprintf("The orchestrator moved and runs as session %s now. Use that id.", latest.ID)
			}
		}
		return apierr.New(refusal.Kind, refusal.Code, message, refusal.Details)
	}
	found, _, readErr := s.remoteNamed(ctx, id, "")
	if readErr != nil {
		return err
	}
	if found = live(found); len(found) == 0 {
		return err
	}
	places, flags := placeFlags(found, false)
	return apierr.New(refusal.Kind, refusal.Code,
		fmt.Sprintf("%s. A session %s also runs elsewhere; reach it with %s.", strings.TrimSuffix(refusal.Message, "."), id, strings.Join(flags, " or ")),
		map[string]any{"places": places})
}

// remoteNamed lists the sessions in other places with an id, in every place or
// the one named. known is false when no linked project has that place.
func (s *Service) remoteNamed(ctx context.Context, id, place string) (found []remoteSession, known bool, err error) {
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return nil, false, err
	}
	known = place == ""
	for _, link := range links {
		cards, err := s.d.Store.RemoteSessionCards(ctx, link.ProjectID)
		if err != nil {
			return nil, false, err
		}
		known = known || strings.EqualFold(place, domain.PlaceCloud) ||
			slices.ContainsFunc(link.Computers, func(c domain.ProjectComputer) bool { return names(place, c.HostID, c.Label) })
		for _, card := range cards {
			if card.ID == id && (place == "" || names(place, card.Place, placeName(card.Place, link.Computers))) {
				found = append(found, remoteSession{link: link, card: card})
			}
		}
	}
	return found, known, nil
}

func live(found []remoteSession) []remoteSession {
	return slices.DeleteFunc(slices.Clone(found), func(r remoteSession) bool { return r.card.Ended })
}

// choose picks the one session among those with an id, a live one before any
// that ended. here says that one of this computer's is meant as much.
func choose(id string, found []remoteSession, here bool) (*remoteSession, error) {
	if len(found) == 0 {
		return nil, nil
	}
	if running := live(found); len(running) > 0 {
		found = running
	}
	if len(found) == 1 && !here {
		return &found[0], nil
	}
	places, flags := placeFlags(found, here)
	return nil, apierr.Conflict("SESSION_IN_SEVERAL_PLACES",
		fmt.Sprintf("Session %s runs in more than one place. Say which one: %s.", id, strings.Join(flags, " or ")),
		map[string]any{"places": places})
}

// placeFlags names the places of the sessions, and how to write each for the CLI.
func placeFlags(found []remoteSession, here bool) (places, flags []string) {
	if here {
		places, flags = append(places, PlaceHere), append(flags, "--place "+PlaceHere)
	}
	for _, r := range found {
		place := flagValue(r)
		places, flags = append(places, place), append(flags, "--place "+shellQuote(place))
	}
	return places, flags
}

// flagValue names a place so that --place finds it again.
func flagValue(r remoteSession) string {
	name := placeName(r.card.Place, r.link.Computers)
	same := 0
	for _, computer := range r.link.Computers {
		if names(name, computer.HostID, computer.Label) {
			same++
		}
	}
	if r.card.Place == domain.PlaceCloud || same > 1 || strings.EqualFold(name, PlaceHere) || strings.EqualFold(name, domain.PlaceCloud) {
		return r.card.Place
	}
	return name
}

func shellQuote(word string) string {
	if strings.ContainsFunc(word, func(r rune) bool {
		return !strings.ContainsRune("-_.", r) && !unicode.IsLetter(r) && !unicode.IsDigit(r)
	}) {
		return "'" + strings.ReplaceAll(word, "'", `'\''`) + "'"
	}
	return word
}

func names(want, id, label string) bool { return want == id || strings.EqualFold(want, label) }

func placeName(place string, computers []domain.ProjectComputer) string {
	if place == domain.PlaceCloud {
		return cloudName
	}
	for _, computer := range computers {
		if computer.HostID == place {
			return cmp.Or(computer.Label, place)
		}
	}
	return place
}
