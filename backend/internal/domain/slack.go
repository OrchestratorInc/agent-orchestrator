package domain

import "strings"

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
	key, ok := strings.CutPrefix(clientMessageID, slackMessagePrefix)
	if !ok {
		return ""
	}
	place := slackDirectMessage
	if parts := strings.Split(key, ":"); len(parts) > 1 && !strings.HasPrefix(parts[1], "D") {
		place = slackChannel
	}
	return slackSentNote + place + slackReplyPosted
}

const (
	slackDirectMessage = "a Slack direct message"
	slackChannel       = "a Slack channel"
	slackSentNote      = "The user sent this message to you in "
	slackReplyPosted   = ". Your reply to it is posted there."
)

// WithoutSlackReply is the text of a message sent again, whose reply no longer
// goes to Slack: its note from SlackMessageNote says only where it came from.
func WithoutSlackReply(text string) string {
	for _, place := range []string{slackDirectMessage, slackChannel} {
		text = strings.Replace(text, slackSentNote+place+slackReplyPosted, slackSentNote+place+".", 1)
	}
	return text
}
