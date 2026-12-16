package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ExternalDelivery is how a connector heard about a change: by polling, or from a pushed stream.
type ExternalDelivery string

// Delivery modes.
const (
	ExternalDeliveryPoll ExternalDelivery = "poll"
	ExternalDeliveryPush ExternalDelivery = "push"
)

// SubscriptionTargetKind is what a subscription covers: a set of items, or one item.
type SubscriptionTargetKind string

// Subscription targets.
const (
	SubscriptionTargetQuery SubscriptionTargetKind = "query"
	SubscriptionTargetItem  SubscriptionTargetKind = "item"
)

// SubscriptionStatus is where a subscription is in its life.
type SubscriptionStatus string

// Subscription statuses.
const (
	SubscriptionActive   SubscriptionStatus = "active"
	SubscriptionPaused   SubscriptionStatus = "paused"
	SubscriptionError    SubscriptionStatus = "error"
	SubscriptionCanceled SubscriptionStatus = "canceled"
)

// SubscriptionCreator is who made a subscription.
type SubscriptionCreator string

// Subscription creators.
const (
	SubscriptionByOrchestrator SubscriptionCreator = "orchestrator"
	SubscriptionByUser         SubscriptionCreator = "user"
)

// OrchestratorSubscription is something in an outside tool a V2 orchestrator asked to keep track of.
type OrchestratorSubscription struct {
	ID        string
	ProjectID ProjectID
	// Connector is the registered connector, such as github.
	Connector  string
	Delivery   ExternalDelivery
	TargetKind SubscriptionTargetKind
	// Target is the connector's query, as the connector normalized it.
	Target string
	// Changes lists the event kinds asked for, without the connector prefix; empty means all.
	Changes            []string
	PollInterval       time.Duration
	Status             SubscriptionStatus
	LastPolledAt       time.Time
	LastError          string
	BaselineDone       bool
	CreatedBy          SubscriptionCreator
	CreatedBySessionID SessionID
	ObjectiveID        string
	CreatedAt          time.Time
	ClosedAt           time.Time
	// ItemCount is filled by listings: the items currently in the subscription.
	ItemCount int
}

// Wants reports whether the subscription asked for a kind, named without its connector prefix.
func (s OrchestratorSubscription) Wants(kind string) bool {
	return len(s.Changes) == 0 || slices.Contains(s.Changes, kind)
}

// Open reports a subscription that is still kept up to date.
func (s OrchestratorSubscription) Open() bool {
	return s.Status != SubscriptionCanceled
}

// Membership kinds every connector with query subscriptions emits.
const (
	ExternalItemAdded   = "item_added"
	ExternalItemRemoved = "item_removed"
)

// ExternalMatchAny makes an external watch match every kind.
const ExternalMatchAny = "any"

// ErrSubscriptionExists reports a subscription to a target the project already subscribes to.
var ErrSubscriptionExists = errors.New("subscription for this target already exists")

// ErrUnknownExternalKind reports an event kind a connector does not emit.
var ErrUnknownExternalKind = errors.New("unknown event kind")

// ExternalEventKind is the namespaced event kind of a connector's change, such as github.commits_pushed.
func ExternalEventKind(connector, kind string) string {
	return connector + "." + kind
}

// ExternalChangeOf is the kind of an event kind without its connector prefix.
func ExternalChangeOf(eventKind string) string {
	if i := strings.IndexByte(eventKind, '.'); i >= 0 {
		return eventKind[i+1:]
	}
	return eventKind
}

// ExternalSubject names one item of a connector, such as github:owner/repo#412.
func ExternalSubject(connector, ref string) string {
	return connector + ":" + ref
}

// SplitExternalSubject returns a subject's connector and reference.
func SplitExternalSubject(subject string) (string, string, bool) {
	connector, ref, ok := strings.Cut(strings.TrimSpace(subject), ":")
	if !ok || connector == "" || ref == "" {
		return "", "", false
	}
	return connector, ref, true
}

// SubscriptionItem is one item a subscription or an external watch tracks, with the state its connector last stored.
type SubscriptionItem struct {
	SubscriptionID string
	Subject        string
	// Snapshot is the connector's own record of the item; only the connector reads it.
	Snapshot    json.RawMessage
	InQuery     bool
	FirstSeenAt time.Time
	LastSeenAt  time.Time
	// Title and URL describe the item to people; they are filled when it is read, not stored.
	Title string
	URL   string
}

// SubscriptionPollWrite is everything one update of a subscription, or of an external watch, stores at once.
type SubscriptionPollWrite struct {
	// OwnerID is the subscription id, or the id of an external watch that tracks its subject itself.
	OwnerID string
	// Subscription is true when OwnerID is a subscription whose poll state is updated too.
	Subscription bool
	PolledAt     time.Time
	LastError    string
	Status       SubscriptionStatus
	BaselineDone bool
	Items        []SubscriptionItem
	// Removed lists subjects to forget.
	Removed []string
	Events  []ExternalEvent
}

// Limits of a stored external event.
const (
	MaxExternalSummaryCharacters = 300
	MaxExternalPayloadBytes      = 4096
)

// ExternalEvent is one normalized change in an outside tool.
type ExternalEvent struct {
	ID        string
	ProjectID ProjectID
	Adapter   ExternalDelivery
	Connector string
	// SubscriptionID is empty for an event an external watch heard on its own.
	SubscriptionID string
	Kind           string
	Subject        string
	AboutViewer    bool
	// SessionID is the worker the subject is attached to, when there is one.
	SessionID SessionID
	// OwnerHandles is true when that worker already gets this news from Orchestrator.
	OwnerHandles bool
	// EndsSubject says why the subject is over for its watches, such as "subject merged"; empty when it is not.
	EndsSubject string
	DedupeKey   string
	// Summary is one line in the connector's own words; text from the outside tool goes in Payload.
	Summary        string
	Payload        json.RawMessage
	OccurredAt     time.Time
	ReceivedAt     time.Time
	CatchUp        bool
	FilterDecision ReportFilterDecision
	FilterReason   string
	AvailableAt    time.Time
	DeliveredAt    time.Time
	RetiredAt      time.Time
	WakeKey        string
}

// Change is the event kind without its connector prefix.
func (e ExternalEvent) Change() string {
	return ExternalChangeOf(e.Kind)
}

// Pending reports an event still waiting to reach the orchestrator.
func (e ExternalEvent) Pending() bool {
	return e.DeliveredAt.IsZero() && e.RetiredAt.IsZero()
}

// Held reports an event held while its orchestrator is paused.
func (e ExternalEvent) Held() bool {
	return e.Pending() && e.FilterReason == ReportHeldPaused
}

// ExternalDedupeKey is equal for the same change, whichever subscription saw it and however often.
func ExternalDedupeKey(subject, kind, state string) string {
	sum := sha256.Sum256([]byte(state))
	return "external:" + subject + ":" + kind + ":" + hex.EncodeToString(sum[:8])
}

// TrimExternalSummary cuts a summary to one line of at most MaxExternalSummaryCharacters.
func TrimExternalSummary(text string) string {
	text = strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(text) <= MaxExternalSummaryCharacters {
		return text
	}
	runes := []rune(text)
	return string(runes[:MaxExternalSummaryCharacters-1]) + "…"
}

// TrimExternalPayload marshals a payload, dropping it when it exceeds MaxExternalPayloadBytes.
func TrimExternalPayload(payload map[string]any) json.RawMessage {
	if len(payload) == 0 {
		return json.RawMessage("{}")
	}
	data, err := json.Marshal(payload)
	if err != nil || len(data) > MaxExternalPayloadBytes {
		return json.RawMessage(`{"truncated":true}`)
	}
	return data
}

// ExternalEventPayload is the payload of an external event's orchestrator event.
type ExternalEventPayload struct {
	EventID        string `json:"eventId"`
	Subject        string `json:"subject"`
	SubscriptionID string `json:"subscriptionId,omitempty"`
	CatchUp        bool   `json:"catchUp,omitempty"`
}

// EventFromExternalEvent is the orchestrator event of a stored external event.
func EventFromExternalEvent(e ExternalEvent) OrchestratorEvent {
	payload, _ := json.Marshal(ExternalEventPayload{EventID: e.ID, Subject: e.Subject, SubscriptionID: e.SubscriptionID, CatchUp: e.CatchUp})
	return OrchestratorEvent{
		Source: OrchestratorEventSourceExternal, Kind: OrchestratorEventKind(e.Kind), ProjectID: e.ProjectID,
		DedupeKey: e.DedupeKey, Payload: payload, OccurredAt: e.OccurredAt,
	}
}

// Filter reasons of external events.
const (
	ExternalReasonSupersededBy  = "superseded by "
	ExternalReasonWatchFired    = ReportReasonWatchFired
	ExternalReasonWorkerHandles = "worker is handling it"
	ExternalReasonNewItem       = "new item in your subscription"
	ExternalReasonWakeKind      = "wakes after the gather window"
	ExternalReasonRideAlong     = "rides along on the next wake"
	ExternalReasonRateCap       = "rate cap"
	ExternalReasonAboutYou      = "concerns you"
)

// ExternalConfig tunes how a V2 orchestrator keeps track of outside tools.
type ExternalConfig struct {
	Enabled *bool `json:"enabled,omitempty"`
	// DisabledConnectors lists connectors this orchestrator may not use, such as github.
	DisabledConnectors []string `json:"disabledConnectors,omitempty"`
	MaxSubscriptions   int      `json:"maxSubscriptions,omitempty"`
	MinPollInterval    string   `json:"minPollInterval,omitempty"`
	DetailPollInterval string   `json:"detailPollInterval,omitempty"`
	MaxEventsPerHour   int      `json:"maxEventsPerHour,omitempty"`
	// WakeKinds lists the event kinds that wake; unset means each connector's defaults.
	WakeKinds       []string `json:"wakeKinds,omitempty"`
	CatchUpOnStart  *bool    `json:"catchUpOnStart,omitempty"`
	MaxQueryResults int      `json:"maxQueryResults,omitempty"`
}

// External defaults.
const (
	DefaultMaxSubscriptions   = 20
	DefaultMinPollInterval    = 60 * time.Second
	DefaultDetailPollInterval = 2 * time.Minute
	DefaultMaxEventsPerHour   = 30
	DefaultMaxQueryResults    = 100
	// MinAllowedPollInterval is the floor of minPollInterval itself.
	MinAllowedPollInterval = 30 * time.Second
)

// EnabledOrDefault reports whether subscriptions are on; on by default.
func (c ExternalConfig) EnabledOrDefault() bool { return c.Enabled == nil || *c.Enabled }

// ConnectorEnabled reports whether the orchestrator may use a connector.
func (c ExternalConfig) ConnectorEnabled(connector string) bool {
	return c.EnabledOrDefault() && !slices.Contains(c.DisabledConnectors, connector)
}

// CatchUpOnStartOrDefault reports whether the first update after a start catches up; on by default.
func (c ExternalConfig) CatchUpOnStartOrDefault() bool {
	return c.CatchUpOnStart == nil || *c.CatchUpOnStart
}

// MaxSubscriptionsOrDefault is the per-project cap.
func (c ExternalConfig) MaxSubscriptionsOrDefault() int {
	if c.MaxSubscriptions > 0 {
		return c.MaxSubscriptions
	}
	return DefaultMaxSubscriptions
}

// MinPollIntervalOrDefault is the shortest and the default poll interval.
func (c ExternalConfig) MinPollIntervalOrDefault() time.Duration {
	return max(durationOr(c.MinPollInterval, DefaultMinPollInterval), MinAllowedPollInterval)
}

// DetailPollIntervalOrDefault is how often a connector reads an unchanged item's slower details again.
func (c ExternalConfig) DetailPollIntervalOrDefault() time.Duration {
	return durationOr(c.DetailPollInterval, DefaultDetailPollInterval)
}

// MaxEventsPerHourOrDefault is the per-subscription rate above which events only ride along.
func (c ExternalConfig) MaxEventsPerHourOrDefault() int {
	if c.MaxEventsPerHour > 0 {
		return c.MaxEventsPerHour
	}
	return DefaultMaxEventsPerHour
}

// MaxQueryResultsOrDefault caps a query subscription's items.
func (c ExternalConfig) MaxQueryResultsOrDefault() int {
	if c.MaxQueryResults > 0 {
		return min(c.MaxQueryResults, 1000)
	}
	return DefaultMaxQueryResults
}

// WakeKindsOr is the event kinds that wake: the configured ones, or the connectors' defaults.
func (c ExternalConfig) WakeKindsOr(defaults []string) []string {
	if c.WakeKinds != nil {
		return c.WakeKinds
	}
	return defaults
}

// ClampPollInterval returns an interval no shorter than the minimum; zero means the minimum.
func (c ExternalConfig) ClampPollInterval(d time.Duration) time.Duration {
	return max(d, c.MinPollIntervalOrDefault())
}

func (c ExternalConfig) validate() error {
	for name, text := range map[string]string{"external.minPollInterval": c.MinPollInterval, "external.detailPollInterval": c.DetailPollInterval} {
		if text == "" {
			continue
		}
		if d, err := time.ParseDuration(text); err != nil || d < MinAllowedPollInterval || d > 24*time.Hour {
			return errors.Errorf("%s: must be a duration from 30s to 24h, such as 60s or 2m, not %q", name, text)
		}
	}
	if c.MaxSubscriptions < 0 || c.MaxSubscriptions > 200 {
		return errors.Errorf("external.maxSubscriptions: must be from 1 to 200, not %d", c.MaxSubscriptions)
	}
	if c.MaxEventsPerHour < 0 || c.MaxEventsPerHour > 1000 {
		return errors.Errorf("external.maxEventsPerHour: must be from 1 to 1000, not %d", c.MaxEventsPerHour)
	}
	if c.MaxQueryResults < 0 || c.MaxQueryResults > 1000 {
		return errors.Errorf("external.maxQueryResults: must be from 1 to 1000, not %d", c.MaxQueryResults)
	}
	for _, kind := range c.WakeKinds {
		connector, name, ok := strings.Cut(kind, ".")
		if !ok || connector == "" || name == "" {
			return errors.Errorf("external.wakeKinds: %q is not a kind like github.item_added", kind)
		}
	}
	return nil
}
