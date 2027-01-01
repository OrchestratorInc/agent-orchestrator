package domain

import (
	"regexp"
	"strings"
)

// SlackToOwner is where a message for the user's own direct messages goes.
const SlackToOwner = "me"

// SlackSent is a message an orchestrator sent in Slack because its user asked.
type SlackSent struct {
	ID string `json:"-"`
	// To is a channel such as #dev, or SlackToOwner.
	To   string `json:"to"`
	Text string `json:"text"`
}

// Summary is how the chat names it.
func (s SlackSent) Summary() string {
	if s.To == SlackToOwner {
		return "Sent to you in Slack"
	}
	return "Sent to " + s.To
}

// slackMessagePrefix starts the client message id of a message AO Cloud
// delivers from Slack: slack-message:<bot>:<channel>:<thread>:<ts>.
const slackMessagePrefix = "slack-message:"

// SlackMessageNote tells an orchestrator that a user's message came from
// Slack. It is empty for any other message.
func SlackMessageNote(clientMessageID string) string {
	if !strings.HasPrefix(clientMessageID, slackMessagePrefix) {
		return ""
	}
	place := slackDirectMessage
	if FromSlackChannel(clientMessageID) {
		place = slackChannel
	}
	return slackSentNote + place + slackReplyPosted
}

// FromSlackChannel reports whether a message came from a Slack channel, whose
// members see the reply.
func FromSlackChannel(clientMessageID string) bool {
	key, ok := strings.CutPrefix(clientMessageID, slackMessagePrefix)
	parts := strings.Split(key, ":")
	return ok && len(parts) > 1 && !strings.HasPrefix(parts[1], "D")
}

const (
	slackDirectMessage = "a Slack direct message"
	slackChannel       = "a Slack channel"
	slackSentNote      = "The user sent this message to you in "
	slackReplyPosted   = ". Your reply to it is posted there."
)

// slackNotes finds notes, up to the next edge of a hidden block: its end when
// the note is generated, its start when a user's message quotes one. Several
// messages sent as one are JSON-encoded, once or more.
var slackNotes = regexp.MustCompile(`(?s)((?:\n|\\+n)` + slackSentNote + `(?:` + slackDirectMessage + `|` + slackChannel + `))` +
	regexp.QuoteMeta(slackReplyPosted) + `(.*?(?:<|\\+u003c))(/?)ao-worker-reports`)

// WithoutSlackReply is the text of messages sent again, whose reply no longer
// goes to Slack: their notes from SlackMessageNote say only where they came from.
func WithoutSlackReply(text string) string {
	return slackNotes.ReplaceAllStringFunc(text, func(match string) string {
		note := slackNotes.FindStringSubmatch(match)
		if note[3] == "" {
			return match
		}
		return note[1] + "." + note[2] + "/ao-worker-reports"
	})
}
