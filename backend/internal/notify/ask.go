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

// maxAsk is the longest request a phone's notification shows whole.
const maxAsk = 600

// AskOf is how a phone's notification shows a request. It offers an answer only when it shows all that the answer decides.
// plain is a question's text without Markdown.
func AskOf(pending domain.PendingInteraction, session domain.SessionID, plain func(string) string) domain.NotificationAsk {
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
	} else if ask.Title, ask.Text, whole = approvalText(pending); whole {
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

// hidden reports a character that can make a command read as another one.
func hidden(r rune) bool {
	return unicode.Is(unicode.Cf, r) || unicode.IsControl(r) && r != '\n' && r != '\t'
}

func approvalText(pending domain.PendingInteraction) (title, text string, whole bool) {
	var detail struct {
		Command     string `json:"command"`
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
	whole = allow && deny
	summary := strings.TrimSpace(pending.Summary)
	input, _ := detail.Input.(map[string]any)
	command := detail.Command
	for _, key := range []string{"command", "cmd", "CommandLine"} {
		if line, ok := input[key].(string); ok && command == "" && detail.SubjectKind == string(domain.ActivityKindCommand) {
			command = line
		}
	}
	title = "Allow this?"
	lines := []string{summary}
	switch {
	case strings.TrimSpace(command) != "":
		title, lines = "Allow this command?", []string{strings.TrimSpace(command)}
	case summary == "" || summary == "Permission required" || summary == "Approval required" || summary == "Apply file changes":
		return "", strings.TrimSpace(detail.Reason), false
	case detail.SubjectKind == string(domain.ActivityKindFileChange):
		title = "Allow this change?"
	default:
		if detail.Input != nil && input == nil {
			whole = false
		}
		for _, name := range slices.Sorted(maps.Keys(input)) {
			value, ok := input[name].(string)
			if !ok {
				encoded, _ := json.Marshal(input[name])
				value = string(encoded)
			}
			lines = append(lines, name+": "+value)
		}
	}
	if reason := strings.TrimSpace(detail.Reason); reason != "" && reason != summary {
		lines = append(lines, fmt.Sprintf("Reason: %s", reason))
	}
	return title, strings.Join(lines, "\n"), whole
}
