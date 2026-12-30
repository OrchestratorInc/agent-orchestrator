package notify

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/needsyou"
)

// maxAsk and maxAskLines are the longest request a phone's notification shows whole.
const (
	maxAsk      = 600
	maxAskLines = 8
)

// AskOf is how a phone's notification shows a request. It offers an answer only when it shows all that the answer decides.
// workspace is the session's own folder, and plain is a question's text without Markdown.
func AskOf(pending domain.PendingInteraction, session domain.SessionID, workspace string, plain func(string) string) domain.NotificationAsk {
	ask := domain.NotificationAsk{ID: pending.ID, SessionID: session}
	var whole bool
	if pending.Kind == domain.ActivityKindUserInput {
		var form struct {
			Schema json.RawMessage `json:"schema"`
		}
		_ = json.Unmarshal(pending.Detail, &form)
		if ask.Text, whole = needsyou.QuestionChoices(form.Schema, pending.Summary, plain); whole {
			ask.Answer = domain.NotificationAnswerReply
		}
	} else if ask.Title, ask.Text, ask.OneLine, whole = approvalText(pending, workspace); whole && strings.Count(ask.Text, "\n") < maxAskLines {
		ask.Answer = domain.NotificationAnswerApproval
	}
	if text := []rune(ask.Text); len(text) > maxAsk {
		ask.Text, ask.Answer = strings.TrimSpace(string(text[:maxAsk]))+"…", ""
	}
	if ask.Answer == domain.NotificationAnswerApproval && strings.ContainsFunc(ask.Text, hidden) {
		ask.Answer = ""
	}
	return ask
}

// hidden reports a character that can make a command read as another one, or that looks like a space.
func hidden(r rune) bool {
	switch r {
	case ' ', '\n', '\t':
		return false
	case '\u2800':
		return true
	}
	return unicode.In(r, unicode.Cf, unicode.Cc, unicode.Z, unicode.Other_Default_Ignorable_Code_Point, unicode.Variation_Selector)
}

// approvalText is what a request asks to allow. oneLine reports that its first line says all of it.
func approvalText(pending domain.PendingInteraction, workspace string) (title, text string, oneLine, whole bool) {
	var detail struct {
		Command     string `json:"command"`
		Cwd         string `json:"cwd"`
		Reason      string `json:"reason"`
		SubjectKind string `json:"subjectKind"`
		Input       any    `json:"input"`
		Decisions   []struct {
			Kind ports.ChatDecisionKind `json:"kind"`
		} `json:"decisions"`
	}
	_ = json.Unmarshal(pending.Detail, &detail)
	allow, deny := false, false
	for _, decision := range detail.Decisions {
		allow = allow || decision.Kind == ports.ChatDecisionAllowOnce
		deny = deny || decision.Kind == ports.ChatDecisionRejectOnce
	}
	summary := strings.TrimSpace(pending.Summary)
	input, _ := detail.Input.(map[string]any)
	whole = allow && deny && (detail.Input == nil || input != nil)
	command := detail.Command
	if detail.SubjectKind == string(domain.ActivityKindCommand) {
		for _, key := range []string{"command", "cmd", "CommandLine"} {
			if line, ok := input[key].(string); ok && command == "" {
				command = line
				delete(input, key)
			}
		}
		delete(input, "description")
		delete(input, "timeout")
	}
	title = "Allow this?"
	lines := []string{summary}
	switch {
	case strings.TrimSpace(command) != "":
		title, lines = "Allow this command?", []string{strings.TrimSpace(command)}
	case summary == "" || summary == "Permission required" || summary == "Approval required" || summary == "Apply file changes":
		return "", strings.TrimSpace(detail.Reason), false, false
	case detail.SubjectKind == string(domain.ActivityKindFileChange):
		title, input, whole = "Allow this change?", nil, false
	default:
		whole = whole && input != nil
	}
	if detail.Cwd != "" && detail.Cwd != workspace {
		lines = append(lines, "Folder: "+detail.Cwd)
	}
	for _, name := range slices.Sorted(maps.Keys(input)) {
		value, ok := input[name].(string)
		if !ok {
			encoded, _ := json.Marshal(input[name])
			value = string(encoded)
		}
		lines = append(lines, name+": "+value)
	}
	oneLine = whole && len(lines) == 1 && !strings.ContainsAny(lines[0], "\n\t")
	if reason := strings.TrimSpace(detail.Reason); reason != "" && reason != summary {
		lines = append(lines, fmt.Sprintf("Reason: %s", reason))
	}
	return title, strings.Join(lines, "\n"), oneLine, whole
}
