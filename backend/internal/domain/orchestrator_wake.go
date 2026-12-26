package domain

import (
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Wake outcome defaults.
const (
	// DigestMaxItems is the queue length that sends the digest.
	DigestMaxItems = 8
	// DigestMaxAge is how old the oldest item may get before the digest goes out.
	DigestMaxAge = 4 * time.Hour
	// DigestDoneMaxAge is how long a ride-along done report waits for a wake before it goes to the digest.
	DigestDoneMaxAge   = time.Hour
	DefaultReportsDays = 60
	MinReportsDays     = 30
	MaxReportsDays     = 90
	// TellQuietWindow holds a tell while the user has just sent a message.
	TellQuietWindow = 60 * time.Second
	// MaxTellCharacters is the longest tell: one notification-sized line.
	MaxTellCharacters = 240
)

// DigestConfig turns the V2 digest on or off.
type DigestConfig struct {
	// Enabled shows the user a "While you were away" message in the chat; off (the default) keeps nothing for it.
	Enabled bool `json:"enabled,omitempty"`
}

// RetentionConfig is how long delivered V2 reports are kept.
type RetentionConfig struct {
	ReportsDays int `json:"reportsDays,omitempty"`
}

// ReportsDaysOrDefault is the retention window, clamped to its allowed range.
func (c RetentionConfig) ReportsDaysOrDefault() int {
	if c.ReportsDays == 0 {
		return DefaultReportsDays
	}
	return min(max(c.ReportsDays, MinReportsDays), MaxReportsDays)
}

func (c ProjectConfig) validateWakeOutcomes() error {
	if d := c.Retention.ReportsDays; d != 0 && (d < MinReportsDays || d > MaxReportsDays) {
		return errors.Errorf("retention.reportsDays: must be from %d to %d, not %d", MinReportsDays, MaxReportsDays, d)
	}
	return nil
}

// WakeOutcome is how a V2 orchestrator finished a wake.
type WakeOutcome string

// Wake outcomes, recorded when a wake ends: tell when the orchestrator ended it with a reply to the user,
// digest when that reply was marked for the digest or a pause turned it into a digest line, and silent when
// it ended with no reply.
const (
	WakeOutcomeSilent WakeOutcome = "silent"
	WakeOutcomeDigest WakeOutcome = "digest"
	WakeOutcomeTell   WakeOutcome = "tell"
	// WakeOutcomeReply is a user's own turn that carried reports; the orchestrator answers the user directly.
	WakeOutcomeReply WakeOutcome = "reply"
)

// WakeTriggerKind is what opened a wake.
type WakeTriggerKind string

// Wake trigger kinds.
const (
	WakeTriggerWorkerReport  WakeTriggerKind = "worker_report"
	WakeTriggerSubagent      WakeTriggerKind = "subagent"
	WakeTriggerFollowUp      WakeTriggerKind = "follow_up"
	WakeTriggerRoutine       WakeTriggerKind = "routine"
	WakeTriggerHealth        WakeTriggerKind = "health"
	WakeTriggerUnpause       WakeTriggerKind = "unpause"
	WakeTriggerUserPiggyback WakeTriggerKind = "user_piggyback"
)

// WakeShow is what a V2 orchestrator chose to do with a wake.
type WakeShow string

// Wake choices: ask is a message that also sends the needs-you notification.
const (
	WakeShowNow    WakeShow = "now"
	WakeShowAsk    WakeShow = "ask"
	WakeShowDigest WakeShow = "digest"
	WakeShowSilent WakeShow = "silent"
)

// WakeDowngrade is the guardrail that changed a tell.
type WakeDowngrade string

// Guardrails.
const (
	WakeDowngradeNone        WakeDowngrade = "none"
	WakeDowngradeQuietWindow WakeDowngrade = "quiet_window"
	WakeDowngradePaused      WakeDowngrade = "paused"
)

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
	// TurnID is the orchestrator turn the message came from, so the chat shows it on that turn; empty uses the turn in flight.
	TurnID string `json:"-"`
}

// listOrHeading matches the marker that opens a Markdown heading or list line.
var listOrHeading = regexp.MustCompile(`^\s*(?:#{1,6}|[-*+]|\d+[.)])\s+`)

// splitLead separates the heading and list lines a message opens with from its first line of prose, which makes
// the better headline. A message with no prose keeps its first line, without the marker.
func splitLead(message string) (lead, body string) {
	for at := 0; at < len(message); {
		line, _, _ := strings.Cut(message[at:], "\n")
		if strings.TrimSpace(line) != "" && !listOrHeading.MatchString(line) {
			return strings.TrimSpace(message[:at]), message[at:]
		}
		at += len(line) + 1
	}
	return "", message[len(listOrHeading.FindString(message)):]
}

// SplitTell keeps the first two sentences, up to MaxTellCharacters, as the tell and returns the rest as detail.
// Headings and list items the message opens with go to the detail. A Markdown link counts as its text and is
// never cut, so it still draws as a link.
func SplitTell(message string) (string, string) {
	lead, message := splitLead(strings.TrimSpace(message))
	message = strings.TrimSpace(message)
	links := markdownLink.FindAllStringSubmatchIndex(message, -1)
	// linkOver is the link that byte at is inside, or that starts there.
	linkOver := func(at int) []int {
		for _, link := range links {
			if link[0] <= at && at < link[1] {
				return link
			}
		}
		return nil
	}
	cut := len(message)
	sentences := 0
	for i, r := range message {
		if linkOver(i) != nil {
			continue
		}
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
	truncated := false
	for at, shown := 0, 0; at < cut; {
		var size int
		width := 1
		if link := linkOver(at); link != nil {
			size, width = link[1]-at, utf8.RuneCountInString(message[link[2]:link[3]])
		} else {
			_, size = utf8.DecodeRuneInString(message[at:])
		}
		// A link too long to fit that opens the message is kept whole.
		if shown+width > MaxTellCharacters && at > 0 {
			cut, truncated = at, true
			break
		}
		at, shown = at+size, shown+width
	}
	if truncated {
		if i := strings.LastIndex(message[:cut], " "); i > MaxTellCharacters/2 {
			if link := linkOver(i); link != nil {
				i = link[0]
			}
			// A link that opens the message stays in the tell.
			if i > 0 {
				cut = i
			}
		}
	}
	tell := strings.TrimSpace(message[:cut])
	rest := strings.TrimSpace(lead + "\n\n" + strings.TrimSpace(message[cut:]))
	if truncated {
		tell += "…"
	}
	return tell, rest
}
