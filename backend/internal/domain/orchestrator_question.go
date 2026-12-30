package domain

import "github.com/OrchestratorInc/agent-orchestrator/backend/pkg/orchestratorv2"

// MentionsQuestion reports a reply with a question anywhere in it.
func MentionsQuestion(reply string) bool { return orchestratorv2.MentionsQuestion(reply) }

// NotificationLine is the last paragraph or list item of what an orchestrator said, where its question is, as plain
// text on one line. A list item keeps the line that introduces its list. A long one keeps its last sentences.
func NotificationLine(reply string) string { return orchestratorv2.NotificationLine(reply) }

// PlainText is Markdown as plain text on one line, as a notification shows it.
func PlainText(text string) string { return orchestratorv2.PlainText(text) }
