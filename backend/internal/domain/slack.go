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
	place := "a Slack direct message"
	if parts := strings.Split(key, ":"); len(parts) > 1 && !strings.HasPrefix(parts[1], "D") {
		place = "a Slack channel"
	}
	return "The user sent this message to you in " + place + ". Your reply to it is posted there."
}
