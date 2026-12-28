package chatflow

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Desktop chat values retain their existing identities.
var (
	// ErrSteerUnsupported reports a driver whose provider cannot take guidance into
	// a running turn. Permanent for that harness — a client should stop offering the
	// control rather than retry.
	ErrSteerUnsupported = errors.New("chat driver cannot steer a running turn")
	// ErrTurnNotSteerable reports a turn that is running but cannot absorb guidance.
	// Codex refuses a compaction or review turn this way. Retryable once that turn
	// finishes, which is what separates it from ErrSteerUnsupported.
	ErrTurnNotSteerable = errors.New("the running turn cannot take guidance")
	// ErrSteerTextRequired refuses an empty steer. There is no keystroke concept in
	// Chat mode: an empty body is a caller bug, not a way to nudge the agent.
	ErrSteerTextRequired = errors.New("steer text is required")
	// ErrTurnNotQueued reports a selected source that has already dispatched,
	// settled, or been claimed by another promotion.
	ErrTurnNotQueued = errors.New("turn is not queued")
	// ErrTurnNotNextQueued refuses to send a queued turn now while an earlier one
	// still waits: starting the queue sends the earliest first.
	ErrTurnNotNextQueued = errors.New("an earlier queued turn goes first")
	// ErrPromotionUncertain prevents automatic redelivery after the provider may
	// have accepted guidance but AO could not durably record the result.
	ErrPromotionUncertain = errors.New("queued turn promotion delivery is uncertain")
	// ErrSteerDeliveryUncertain means AO reserved an idempotency handle but cannot
	// prove whether the provider accepted it. Reusing the handle is safe and must
	// never contact the provider again; inventing a fresh handle is not.
	ErrSteerDeliveryUncertain = errors.New("steer delivery is uncertain")
	// ErrMessageNotReceived answers a recovery that found neither a message nor a
	// steer under its handle. It is checked under the send lock, so nothing under
	// that handle is in progress either: sending it again cannot deliver it twice.
	ErrMessageNotReceived = errors.New("no message was received under this delivery handle")
	// ErrSteerIdempotencyConflict refuses reuse of one handle for different
	// guidance. Dispatching either request would make the handle lie about identity.
	ErrSteerIdempotencyConflict = errors.New("steer idempotency handle belongs to different guidance")
	// ErrSteerContentUnsupported means the provider cannot accept every structured
	// block. The whole queued message stays undelivered.
	ErrSteerContentUnsupported = errors.New("steer content is unsupported")
)

// SteerResult is what a steer did, for a client that has to attribute it.
type SteerResult struct {
	// ProviderTurnID is the turn that absorbed the guidance. Reported rather than
	// assumed to be the one asked for: the provider names it in its own response,
	// and a client matches it against the snapshot's turns.
	ProviderTurnID string
	// ActivityID is the timeline row recording the guidance, so a client can
	// reconcile an optimistic bubble with the durable one instead of showing both.
	ActivityID string
	// Replayed is a retry of an already accepted client message id answered
	// from its stored receipt, without contacting the provider again.
	Replayed bool
}

// SteerOrSendResult identifies whether one atomic request joined an active turn
// or opened a normal turn while the conversation was idle.
type SteerOrSendResult struct {
	Steered   bool
	Duplicate bool
	Steer     SteerResult
	Turn      domain.ConversationTurn
}

type steerDeliveryRequest struct {
	Text            string                       `json:"text"`
	Content         []ports.ChatContent          `json:"content,omitempty"`
	Excerpts        []ports.ChatExcerptReference `json:"excerpts,omitempty"`
	Origin          domain.MessageOrigin         `json:"origin"`
	SenderSessionID string                       `json:"senderSessionId,omitempty"`
	Settings        deliveryRequestSettings      `json:"settings"`
}

type storedSteerRejection struct {
	message string
	cause   error
}

// SteerProviderInput retains the desktop chat contract.
type SteerProviderInput struct {
	Text          string
	Content       []ports.ChatContent
	SourceTurnIDs []string
	StoredOnTurn  bool
	// SentAt is when it went to the provider, which may answer before the steer is recorded.
	SentAt       time.Time
	Taken        bool
	AnswerEdited bool
}

// Error retains the desktop refusal identity.
func (e storedSteerRejection) Error() string { return e.message }

// Unwrap retains the desktop chat contract.
func (e storedSteerRejection) Unwrap() error { return e.cause }

// maxSteerSummaryRunes bounds the one-line label a steer lands on the timeline
// with. The full text is always kept in the activity's detail payload; this is only
// what a collapsed row shows.
const maxSteerSummaryRunes = 120

// EncodeSteerDeliveryRequest retains the desktop chat contract.
func EncodeSteerDeliveryRequest(msg ports.ChatUserMessage) (string, error) {
	encoded, err := json.Marshal(steerDeliveryRequest{
		Text: msg.Text, Content: msg.Content, Excerpts: msg.Excerpts, Origin: NormalizeOrigin(msg.Origin),
		SenderSessionID: msg.SenderSessionID,
		Settings: deliveryRequestSettings{
			Model: msg.Settings.Model, Effort: msg.Settings.Effort, Approval: msg.Settings.Approval,
		},
	})
	if err != nil {
		return "", errors.Errorf("encode steer delivery request: %w", err)
	}
	if msg.UploadedFiles {
		// Reservation is not acceptance. Store only the replay identity so
		// the draft trigger doesn't commit files before provider dispatch.
		// The steer activity itself retains the message and its previews.
		return fmt.Sprintf(`{"uploadSHA256":"%x"}`, sha256.Sum256(encoded)), nil
	}
	return string(encoded), nil
}

// ReplaySteerDelivery retains the desktop chat contract.
func ReplaySteerDelivery(
	delivery domain.ConversationSteerDelivery,
	requestJSON string,
) (SteerResult, error) {
	if delivery.RequestJSON != requestJSON {
		return SteerResult{}, ErrSteerIdempotencyConflict
	}
	switch delivery.State {
	case domain.ConversationSteerAccepted:
		return SteerResult{
			ProviderTurnID: delivery.ProviderTurnID,
			ActivityID:     delivery.ActivityID,
			Replayed:       true,
		}, nil
	case domain.ConversationSteerRejected:
		return SteerResult{}, replaySteerRejection(delivery)
	case domain.ConversationSteerReserved:
		return SteerResult{}, ErrSteerDeliveryUncertain
	default:
		return SteerResult{}, errors.Errorf("%w: invalid durable state %q",
			ErrSteerDeliveryUncertain, delivery.State)
	}
}

func replaySteerRejection(delivery domain.ConversationSteerDelivery) error {
	var cause error
	switch delivery.RejectionKind {
	case domain.ConversationSteerRejectedNoActiveTurn:
		cause = ErrNoActiveTurn
	case domain.ConversationSteerRejectedUnsupported:
		cause = ErrSteerUnsupported
	case domain.ConversationSteerRejectedTurnNotSteerable:
		cause = ErrTurnNotSteerable
	case domain.ConversationSteerRejectedContentUnsupported:
		cause = ErrSteerContentUnsupported
	case domain.ConversationSteerRejectedByProvider:
		cause = ErrProviderRefused
	case domain.ConversationSteerRejectedInterfaceTransition:
		cause = ErrControllerHandoff
	default:
		return errors.Errorf("%w: invalid durable rejection %q",
			ErrSteerDeliveryUncertain, delivery.RejectionKind)
	}
	return storedSteerRejection{message: delivery.RejectionMessage, cause: cause}
}

// ClassifySteerRejection retains the desktop chat contract.
func ClassifySteerRejection(
	err error,
) (domain.ConversationSteerRejectionKind, bool, error) {
	switch {
	case errors.Is(err, ports.ErrChatNoSteerableTurn):
		// The turn ended, or was replaced, between AO's check and the provider's.
		// The provider is the authority on that, and losing the race is ordinary.
		return domain.ConversationSteerRejectedNoActiveTurn, true, ErrNoActiveTurn
	case errors.Is(err, ports.ErrChatTurnNotSteerable):
		return domain.ConversationSteerRejectedTurnNotSteerable, true,
			errors.Errorf("%w: %w", ErrTurnNotSteerable, err)
	case errors.Is(err, ports.ErrChatSteerContentUnsupported):
		return domain.ConversationSteerRejectedContentUnsupported, true,
			errors.Errorf("%w: %w", ErrSteerContentUnsupported, err)
	}
	classified := Classify(err)
	if errors.Is(classified, ErrProviderRefused) {
		return domain.ConversationSteerRejectedByProvider, true, classified
	}
	return "", false, classified
}

// MakeSteerActivity retains the desktop chat contract.
func MakeSteerActivity(
	id string,
	msg ports.ChatUserMessage,
	sourceTurnID string,
	providerInputs ...SteerProviderInput,
) (domain.ConversationActivity, error) {
	detail := map[string]any{
		"event":  "steer",
		"text":   msg.Text,
		"origin": string(NormalizeOrigin(msg.Origin)),
	}
	if msg.AuthoredByUser {
		detail["authoredByUser"] = true
	}
	if msg.SenderSessionID != "" {
		detail["senderSessionId"] = msg.SenderSessionID
		if msg.SenderProjectID != "" {
			detail["senderProjectId"] = msg.SenderProjectID
		}
	}
	if msg.SenderDisplayName != "" {
		detail["senderDisplayName"] = msg.SenderDisplayName
	}
	if msg.SenderHost.HostID != "" {
		detail["senderHost"] = msg.SenderHost
	}
	if msg.ClientMessageID != "" {
		detail["clientMessageId"] = msg.ClientMessageID
	}
	if sourceTurnID != "" {
		detail["sourceTurnId"] = sourceTurnID
	}
	if len(providerInputs) > 0 {
		detail["providerInputCaptured"] = true
		detail["providerInputText"] = providerInputs[0].Text
		detail["providerInputContent"] = providerInputs[0].Content
		detail["providerInputSourceTurnIds"] = providerInputs[0].SourceTurnIDs
		detail["providerInputStoredOnTurn"] = providerInputs[0].StoredOnTurn
		if !providerInputs[0].SentAt.IsZero() {
			detail["sentAt"] = providerInputs[0].SentAt.UTC().Format(time.RFC3339Nano)
		}
		if providerInputs[0].Taken {
			detail["taken"] = true
		}
		if providerInputs[0].AnswerEdited {
			detail["answerEdited"] = true
		}
	}
	if len(msg.Content) > 0 {
		detail["content"] = msg.Content
	}
	encoded, err := json.Marshal(detail)
	if err != nil {
		return domain.ConversationActivity{}, errors.Errorf("encode steer detail: %w", err)
	}
	return domain.ConversationActivity{
		ID:     id,
		Kind:   domain.ActivityKindSystem,
		Status: domain.ActivityStatusCompleted,
		// Delivered, not pending: the provider accepted it before this ran.
		Summary: SteerSummary(msg.Text),
		Detail:  encoded,
		// A synthetic item key, so a client retrying with the same idempotency
		// handle updates this row instead of adding a second one. Prefixed because
		// this id is AO's, not the provider's, and the two share a column.
		ProviderItemID: SteerItemID(msg.ClientMessageID),
	}, nil
}

// SteerItemID retains the desktop chat contract.
//
// steerItemID is the dedupe key for a recorded steer, or empty when the caller
// supplied no idempotency handle and every request is a distinct piece of guidance.
func SteerItemID(clientMessageID string) string {
	if clientMessageID == "" {
		return ""
	}
	return "steer:" + clientMessageID
}

// SteerSummary retains the desktop chat contract.
//
// steerSummary reduces guidance to a one-line label. The full text stays in the
// detail payload, so this only decides what a collapsed row reads like.
func SteerSummary(text string) string {
	collapsed := strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(collapsed) <= maxSteerSummaryRunes {
		return collapsed
	}
	runes := []rune(collapsed)
	return strings.TrimRight(string(runes[:maxSteerSummaryRunes]), " ") + "…"
}

// providerRefusal is satisfied by driver errors that mean "the provider said no"
// rather than "the call did not get through".
//
// Declared here and satisfied structurally, so this package needs no import of any
// adapter and no adapter needs to know this package's vocabulary. Without the
// distinction every ordinary refusal would surface as a 500.
type providerRefusal interface {
	ChatRefusal() bool
}

// Classify retains the desktop chat contract.
//
// classify folds a driver error into the typed vocabulary above.
func Classify(err error) error {
	if err == nil {
		return nil
	}
	var refusal providerRefusal
	if errors.As(err, &refusal) && refusal.ChatRefusal() {
		return errors.Errorf("%w: %w", ErrProviderRefused, err)
	}
	return err
}

// Explicit JSON names freeze the durable request identity independently of the
// provider port's Go field names. A later refactor must not turn a safe retry into
// an idempotency conflict after an app upgrade.
type deliveryRequestSettings struct {
	Model    string               `json:"model,omitempty"`
	Effort   string               `json:"effort,omitempty"`
	Approval ports.PermissionMode `json:"approval,omitempty"`
}

// ErrControllerHandoff reports a send attempted after a controller handoff has
// closed source intake. The client should retain the draft and retry after the
// session_updated event announces the target mode.
var ErrControllerHandoff = ports.ErrChatControllerHandoff

// ErrNoActiveTurn reports an interrupt with nothing to cancel.
var ErrNoActiveTurn = errors.New("no active turn")

// ErrProviderRefused retains the desktop refusal identity.
var ErrProviderRefused = errors.New("the agent refused the request")

// ProviderRefusal is the existing desktop chat type.
type ProviderRefusal = providerRefusal
