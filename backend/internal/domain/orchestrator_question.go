package domain

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorv2"
)

// MentionsQuestion reports a reply with a question anywhere in it.
func MentionsQuestion(reply string) bool { return orchestratorv2.MentionsQuestion(reply) }

// NotificationLine is the last paragraph or list item of what an orchestrator said, where its question is, as plain
// text on one line. A list item keeps the line that introduces its list. A long one keeps its last sentences.
func NotificationLine(reply string) string { return orchestratorv2.NotificationLine(reply) }

// PlainText is Markdown as plain text on one line, as a notification shows it.
func PlainText(text string) string { return orchestratorv2.PlainText(text) }

// NameSessionLinks is text with its session links as those sessions' titles, for a plain-text copy of a message. Call it
// before the text is cut short.
func NameSessionLinks(ctx context.Context, text string, get func(context.Context, SessionID) (SessionRecord, bool, error)) string {
	return orchestratorv2.NameSessionLinks(text, SessionTitles(ctx, get))
}

// SessionTitles looks up a session's title by its ID, "" for one get does not find.
func SessionTitles(ctx context.Context, get func(context.Context, SessionID) (SessionRecord, bool, error)) func(string) string {
	return func(id string) string {
		rec, ok, err := get(ctx, SessionID(id))
		if err != nil || !ok {
			return ""
		}
		return rec.DisplayName
	}
}
