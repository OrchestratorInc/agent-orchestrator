package domain

import (
	"regexp"
	"strings"
)

// orchestratorNotes match what Orchestrator writes to an orchestrator on its
// own, on a computer and in AO Cloud: the note it starts with, why it woke, its
// workers' reports, and where one of them went. An orchestrator that moves here brings them
// back in its agent's transcript, which records no sender.
var orchestratorNotes = []*regexp.Regexp{
	regexp.MustCompile(`\AThe user just made you in Orchestrator and opened your chat\. This note is hidden from them`),
	regexp.MustCompile(`(?s)\AWhy you woke: .+?\n\nWhat's new:`),
	regexp.MustCompile(`\AReports since your previous turn:\n`),
	regexp.MustCompile(`(?s)\AWorker \S+ moved (?:to|here from) .+ Do not respawn (?:it|its work)\.\z`),
}

// restartNotice is what AO Cloud tells an agent before a turn that a new agent
// had to run.
var restartNotice = regexp.MustCompile(`\A\[AO\] Your agent was restarted for this turn \([^)\n]+\)\. [^\n]+\n\n`)

// WithoutRestartNotice is a prompt from an agent's transcript as it was sent.
func WithoutRestartNotice(text string) string {
	return text[len(restartNotice.FindString(text)):]
}

// fromSession is how Orchestrator marks a message another session sent.
var fromSession = regexp.MustCompile(`\A\[from [^\]\n]{1,300}\] `)

// IsSessionMessage reports whether text is another session's message, not the
// person's.
func IsSessionMessage(text string) bool {
	return fromSession.MatchString(withoutSessionDelivery(strings.TrimSpace(text)))
}

// withoutSessionDelivery opens the envelope a terminal session's message came in.
func withoutSessionDelivery(text string) string {
	if _, ok := CoordinationDeliveryID(text); !ok {
		return text
	}
	if _, inner, ok := strings.Cut(text, "\n"); ok {
		return strings.TrimSuffix(inner, "\n</ao-session-delivery>")
	}
	return text
}

// IsOrchestratorNote reports whether text is a message Orchestrator wrote to an
// orchestrator, not the person.
func IsOrchestratorNote(text string) bool {
	text = withoutSessionDelivery(strings.TrimSpace(text))
	for _, note := range orchestratorNotes {
		if note.MatchString(text) {
			return true
		}
	}
	return false
}
