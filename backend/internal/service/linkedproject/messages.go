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

// ErrSessionEnded is a Deliver that found no running session.
var ErrSessionEnded = errors.New("session ended")

// receive delivers the messages of an answer, each at most once, and queues
// what to tell AO Cloud about them. again is true when one has to wait here;
// later ones for the same session wait behind it.
func (s *Service) receive(ctx context.Context, answer SyncAnswer) (again bool) {
	for _, p := range answer.Projects {
		if p.Status != linkOK {
			continue
		}
		held := map[string]bool{}
		for _, m := range p.Messages {
			if held[m.To] {
				continue
			}
			result, reason, err := s.receiveOne(ctx, p, m)
			if err != nil {
				s.d.Logger.Warn("linked projects: deliver message", "message", m.ID, "session", m.To, "err", err)
				held[m.To], again = true, true
				continue
			}
			done := HandledMessage{ID: m.ID, Result: result, Reason: clip(reason, 200)}
			if !slices.Contains(s.handled, done) {
				s.handled = append(s.handled, done)
			}
		}
	}
	return again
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
			err = s.deliver(ctx, p, m)
		}
		switch {
		case errors.Is(err, ErrSessionEnded):
			reason, err = "Session "+m.To+" ended.", nil
		case errors.Is(err, context.DeadlineExceeded):
			reason, err = "Delivery took too long, so the message may not have arrived.", nil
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

func (s *Service) deliver(ctx context.Context, p ProjectAnswer, m Message) error {
	ctx, cancel := context.WithTimeout(ctx, deliveryTimeout)
	defer cancel()
	sender := placeName(m.From.Place, p.Computers)
	if m.From.SessionID != "" {
		sender = m.From.SessionID + " on " + sender
		if m.From.Title != "" {
			sender += fmt.Sprintf(", %q", m.From.Title)
		}
	}
	text := "[from " + strings.NewReplacer("[", "(", "]", ")").Replace(received(sender, 300)) + "] " + domain.SanitizeControlChars(m.Text)
	now := s.d.Now()
	if err := s.d.Deliver(ctx, domain.SessionID(m.To), text, messageIDPrefix+m.ID); err != nil && !errors.Is(err, ports.ErrDeliveryUnconfirmed) {
		return err
	}
	cards, err := s.d.Store.RemoteSessionCards(ctx, p.LocalProjectID)
	if err == nil && slices.ContainsFunc(cards, func(card domain.SessionCard) bool {
		return card.Kind == domain.KindOrchestrator && card.Place == m.From.Place && card.ID == m.From.SessionID
	}) {
		// New work, as from an orchestrator here.
		err = s.d.Store.RecordSessionInteraction(ctx, domain.SessionID(m.To), "", now)
	}
	if err != nil {
		s.d.Logger.Warn("linked projects: record new work", "message", m.ID, "session", m.To, "err", err)
	}
	return nil
}

// Outgoing is a message for a session named by an id, wherever it runs.
type Outgoing struct {
	To string
	// Place is where the session runs: "cloud", a computer's name or id,
	// PlaceHere, or empty when only one place has it.
	Place string
	// Sender is the session here that sends it, empty when none does.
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
		rec, found, err := s.d.Store.GetSession(ctx, out.Sender)
		if err != nil {
			return nil, err
		}
		if found && rec.ProjectID == target.link.ProjectID && shown(rec) {
			in.From, in.Text = out.Sender, strings.TrimPrefix(out.Text, "[from "+string(out.Sender)+"] ")
		}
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
	links, err := s.d.Store.ProjectLinks(ctx)
	if err != nil {
		return nil, err
	}
	var found []remoteSession
	known := place == ""
	for _, link := range links {
		cards, err := s.d.Store.RemoteSessionCards(ctx, link.ProjectID)
		if err != nil {
			return nil, err
		}
		known = known || strings.EqualFold(place, domain.PlaceCloud) ||
			slices.ContainsFunc(link.Computers, func(c domain.ProjectComputer) bool { return names(place, c.HostID, c.Label) })
		for _, card := range cards {
			if card.ID == id && (place == "" || names(place, card.Place, placeName(card.Place, link.Computers))) {
				found = append(found, remoteSession{link: link, card: card})
			}
		}
	}
	if !known {
		return nil, apierr.NotFound("PLACE_NOT_FOUND", fmt.Sprintf("No linked project has a place called %q. `ao session ls --everywhere` shows the places.", place))
	}
	if place != "" && len(found) == 0 {
		return nil, apierr.NotFound("SESSION_NOT_FOUND", fmt.Sprintf("There is no session %s in %s.", id, place))
	}
	here, isHere, err := s.d.Store.GetSession(ctx, domain.SessionID(id))
	if err != nil {
		return nil, err
	}
	return choose(id, found, place == "" && isHere, here.IsTerminated)
}

// choose picks the one live session among those with an id. An ended one stands
// back for a live one, and this computer's goes first when all have ended.
func choose(id string, found []remoteSession, here, hereEnded bool) (*remoteSession, error) {
	live := slices.DeleteFunc(slices.Clone(found), func(r remoteSession) bool { return r.card.Ended })
	liveHere := here && !hereEnded
	switch {
	case len(live) == 0 && here, len(found) == 0:
		return nil, nil
	case len(live) == 1 && !liveHere:
		return &live[0], nil
	case len(live) == 0 && len(found) == 1:
		return &found[0], nil
	case len(live) == 0:
		live = found
	}
	places, flags := []string{}, []string{}
	if liveHere {
		places, flags = append(places, PlaceHere), append(flags, "--place "+PlaceHere)
	}
	for _, r := range live {
		place := flagValue(r)
		places, flags = append(places, place), append(flags, "--place "+shellQuote(place))
	}
	return nil, apierr.Conflict("SESSION_IN_SEVERAL_PLACES",
		fmt.Sprintf("Session %s runs in more than one place. Say which one: %s.", id, strings.Join(flags, " or ")),
		map[string]any{"places": places})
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
