package domain

import (
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// Wake outcome defaults.
const (
	DefaultDigestMaxItems   = 8
	DefaultDigestMaxAge     = 4 * time.Hour
	DefaultDigestDoneMaxAge = time.Hour
	DefaultTellMaxPerHour   = 3
	DefaultReportsDays      = 60
	MinReportsDays          = 30
	MaxReportsDays          = 90
	// TellQuietWindow holds a tell while the user has just sent a message.
	TellQuietWindow = 60 * time.Second
	// MaxTellCharacters is the longest tell: one notification-sized line.
	MaxTellCharacters = 240
	// MaxWakeMessageCharacters bounds the message of ao wake done.
	MaxWakeMessageCharacters = 4000
)

// DigestConfig tunes the V2 digest; durations are like "60m" or "4h".
type DigestConfig struct {
	// Enabled shows the user a "While you were away" message in the chat; off (the default) keeps nothing for it.
	Enabled    bool   `json:"enabled,omitempty"`
	MaxItems   int    `json:"maxItems,omitempty"`
	MaxAge     string `json:"maxAge,omitempty"`
	DoneMaxAge string `json:"doneMaxAge,omitempty"`
}

// TellConfig tunes how often a V2 orchestrator may message the user.
type TellConfig struct {
	MaxPerHour int `json:"maxPerHour,omitempty"`
}

// RetentionConfig is how long delivered V2 reports are kept.
type RetentionConfig struct {
	ReportsDays int `json:"reportsDays,omitempty"`
}

// MaxItemsOrDefault is the queue length that sends the digest.
func (c DigestConfig) MaxItemsOrDefault() int {
	if c.MaxItems > 0 {
		return c.MaxItems
	}
	return DefaultDigestMaxItems
}

// MaxAgeOrDefault is how old the oldest item may get before the digest goes out.
func (c DigestConfig) MaxAgeOrDefault() time.Duration {
	return durationOr(c.MaxAge, DefaultDigestMaxAge)
}

// DoneMaxAgeOrDefault is how long a ride-along done report waits for a wake before it goes to the digest.
func (c DigestConfig) DoneMaxAgeOrDefault() time.Duration {
	return durationOr(c.DoneMaxAge, DefaultDigestDoneMaxAge)
}

// MaxPerHourOrDefault is the tell ping cap.
func (c TellConfig) MaxPerHourOrDefault() int {
	if c.MaxPerHour > 0 {
		return c.MaxPerHour
	}
	return DefaultTellMaxPerHour
}

// ReportsDaysOrDefault is the retention window, clamped to its allowed range.
func (c RetentionConfig) ReportsDaysOrDefault() int {
	if c.ReportsDays == 0 {
		return DefaultReportsDays
	}
	return min(max(c.ReportsDays, MinReportsDays), MaxReportsDays)
}

func durationOr(text string, fallback time.Duration) time.Duration {
	d, err := time.ParseDuration(strings.TrimSpace(text))
	if err != nil || d <= 0 {
		return fallback
	}
	return d
}

func (c ProjectConfig) validateWakeOutcomes() error {
	for name, text := range map[string]string{"digest.maxAge": c.Digest.MaxAge, "digest.doneMaxAge": c.Digest.DoneMaxAge} {
		if text == "" {
			continue
		}
		if d, err := time.ParseDuration(text); err != nil || d < time.Minute || d > 7*24*time.Hour {
			return errors.Errorf("%s: must be a duration from 1m to 168h, such as 60m or 4h, not %q", name, text)
		}
	}
	if c.Digest.MaxItems < 0 || c.Digest.MaxItems > 100 {
		return errors.Errorf("digest.maxItems: must be from 1 to 100, not %d", c.Digest.MaxItems)
	}
	if c.Tell.MaxPerHour < 0 || c.Tell.MaxPerHour > 60 {
		return errors.Errorf("tell.maxPerHour: must be from 1 to 60, not %d", c.Tell.MaxPerHour)
	}
	if d := c.Retention.ReportsDays; d != 0 && (d < MinReportsDays || d > MaxReportsDays) {
		return errors.Errorf("retention.reportsDays: must be from %d to %d, not %d", MinReportsDays, MaxReportsDays, d)
	}
	return nil
}

// WakeOutcome is how a V2 orchestrator finished a wake.
type WakeOutcome string

// Wake outcomes. WakeOutcomeNone and WakeOutcomeReply are recorded by Orchestrator, never chosen.
const (
	WakeOutcomeSilent WakeOutcome = "silent"
	WakeOutcomeDigest WakeOutcome = "digest"
	WakeOutcomeTell   WakeOutcome = "tell"
	WakeOutcomeAct    WakeOutcome = "act"
	WakeOutcomeNone   WakeOutcome = "none"
	// WakeOutcomeReply is a user's own turn that carried reports; the orchestrator answers the user directly.
	WakeOutcomeReply WakeOutcome = "reply"
)

// WakeTriggerKind is what opened a wake.
type WakeTriggerKind string

// Wake trigger kinds.
const (
	WakeTriggerWorkerReport  WakeTriggerKind = "worker_report"
	WakeTriggerFollowUp      WakeTriggerKind = "follow_up"
	WakeTriggerRoutine       WakeTriggerKind = "routine"
	WakeTriggerHealth        WakeTriggerKind = "health"
	WakeTriggerUnpause       WakeTriggerKind = "unpause"
	WakeTriggerUserPiggyback WakeTriggerKind = "user_piggyback"
)

// WakeDowngrade is the guardrail that changed a tell.
type WakeDowngrade string

// Guardrails.
const (
	WakeDowngradeNone        WakeDowngrade = "none"
	WakeDowngradePingCap     WakeDowngrade = "ping_cap"
	WakeDowngradeQuietWindow WakeDowngrade = "quiet_window"
	WakeDowngradePaused      WakeDowngrade = "paused"
)

// ErrInvalidWakeOutcome reports an ao wake done call that breaks its outcome's rules.
var ErrInvalidWakeOutcome = errors.New("invalid wake outcome")

// WakeDoneInput is what the orchestrator sends with ao wake done.
type WakeDoneInput struct {
	Outcome WakeOutcome
	Reason  string
	Message string
	WakeKey string
}

// Validate checks an ao wake done call.
func (in WakeDoneInput) Validate() error {
	message := strings.TrimSpace(in.Message)
	if strings.TrimSpace(in.Reason) == "" || utf8.RuneCountInString(in.Reason) > MaxReportTextCharacters ||
		utf8.RuneCountInString(in.Message) > MaxWakeMessageCharacters {
		return ErrInvalidWakeOutcome
	}
	switch in.Outcome {
	case WakeOutcomeSilent:
		return nil
	case WakeOutcomeDigest, WakeOutcomeTell:
		if message == "" {
			return ErrInvalidWakeOutcome
		}
	case WakeOutcomeAct:
		if message == "" || strings.Contains(message, "\n") {
			return ErrInvalidWakeOutcome
		}
	default:
		return ErrInvalidWakeOutcome
	}
	return nil
}

// OrchestratorDigestItem is one line waiting for the user's next "While you were away" message.
type OrchestratorDigestItem struct {
	ID         string
	ProjectID  ProjectID
	WakeKey    string
	ReportID   string
	FollowUpID string
	Text       string
	// Detail is shown under a held tell when it is sent: the routine results it carried. The digest shows only Text.
	Detail      string
	CreatedAt   time.Time
	DeliveredAt time.Time
	DeliveredIn string
}

// OrchestratorMessageKind is what an orchestrator_message carries.
type OrchestratorMessageKind string

// Orchestrator message kinds.
const (
	OrchestratorMessageTell   OrchestratorMessageKind = "tell"
	OrchestratorMessageDigest OrchestratorMessageKind = "digest"
)

// OrchestratorMessage is a V2 orchestrator's message to the user, shown in its chat and as a notification.
type OrchestratorMessage struct {
	// ID names the message in its chat, such as a digest batch; empty uses WakeKey or NotificationID.
	ID             string                  `json:"id,omitempty"`
	Kind           OrchestratorMessageKind `json:"kind"`
	Text           string                  `json:"text"`
	Detail         string                  `json:"detail,omitempty"`
	Items          []string                `json:"items,omitempty"`
	WakeKey        string                  `json:"wakeKey,omitempty"`
	NotificationID string                  `json:"notificationId,omitempty"`
}

// TellTooLong reports a tell longer than two sentences or MaxTellCharacters of visible text; link targets do not count.
func TellTooLong(message string) bool {
	_, rest := SplitTell(markdownLinkTarget.ReplaceAllString(message, "]"))
	return rest != ""
}

var markdownLinkTarget = regexp.MustCompile(`\]\([^)\s]*\)`)

// SplitTell keeps the first two sentences, up to MaxTellCharacters, as the tell and returns the rest as detail.
func SplitTell(message string) (string, string) {
	message = strings.TrimSpace(message)
	cut := len(message)
	sentences := 0
	for i, r := range message {
		if r == '\n' && i > 0 {
			cut = i
			break
		}
		if r == '.' || r == '!' || r == '?' {
			next := i + utf8.RuneLen(r)
			if next >= len(message) || message[next] == ' ' || message[next] == '\n' {
				sentences++
				if sentences == 2 {
					cut = next
					break
				}
			}
		}
	}
	truncated := utf8.RuneCountInString(message[:cut]) > MaxTellCharacters
	if truncated {
		runes := []rune(message[:cut])
		head := string(runes[:MaxTellCharacters])
		if i := strings.LastIndex(head, " "); i > MaxTellCharacters/2 {
			head = head[:i]
		}
		cut = len(head)
	}
	tell := strings.TrimSpace(message[:cut])
	rest := strings.TrimSpace(message[cut:])
	if truncated {
		tell += "…"
	}
	return tell, rest
}
