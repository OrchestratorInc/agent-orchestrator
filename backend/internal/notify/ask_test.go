package notify

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
)

func TestAskOffersAnAnswerOnlyWhenItShowsWhatIsDecided(t *testing.T) {
	question := func(questions ...askuser.Question) domain.PendingInteraction {
		message, schema := askuser.Form(questions)
		detail, _ := json.Marshal(map[string]any{"schema": schema})
		return domain.PendingInteraction{Kind: domain.ActivityKindUserInput, Summary: message, Detail: detail}
	}
	approval := func(summary string, detail map[string]any, kinds ...string) domain.PendingInteraction {
		decisions := []map[string]string{}
		for _, kind := range kinds {
			decisions = append(decisions, map[string]string{"id": kind, "kind": kind})
		}
		detail["decisions"] = decisions
		encoded, _ := json.Marshal(detail)
		return domain.PendingInteraction{Kind: domain.ActivityKindApproval, Summary: summary, Detail: encoded}
	}
	claude := func(command string) map[string]any {
		return map[string]any{"subjectKind": "command", "input": map[string]any{"command": command, "description": "Cleans up"}}
	}
	const reply, approve = domain.NotificationAnswerReply, domain.NotificationAnswerApproval
	styles := []askuser.Option{{Label: "Rounded (Recommended)"}, {Label: "Flat"}}
	for name, tc := range map[string]struct {
		pending domain.PendingInteraction
		text    string
		answer  domain.NotificationAnswer
	}{
		"choices":           {question(askuser.Question{Question: "Which icon style?\n\nPick one.", Header: "Icon style", Options: styles}), "Which icon style? Pick one.\n1. Rounded (Recommended)\n2. Flat", reply},
		"several picks":     {question(askuser.Question{Question: "Which?", MultiSelect: true, Options: styles}), "Which?\n1. Rounded (Recommended)\n2. Flat", reply},
		"choices of digits": {question(askuser.Question{Question: "Retries?", Options: []askuser.Option{{Label: "3"}, {Label: "5"}}}), "Retries?\n• 3\n• 5", reply},
		"no choices":        {question(askuser.Question{Question: "What name?"}), "What name?", reply},
		"two questions":     {question(askuser.Question{Question: "Which?", Options: styles}, askuser.Question{Question: "When?"}), "Which? +1 more", ""},
		"a link":            {domain.PendingInteraction{Kind: domain.ActivityKindUserInput, Summary: "Sign in", Detail: json.RawMessage(`{"inputMode":"url"}`)}, "Sign in", ""},
		"Claude command":    {approval("Cleans up", claude("rm -rf dist"), "allow_always", "allow_once", "reject_once"), "Allow this command?|rm -rf dist", approve},
		"Codex command":     {approval("Run npm", map[string]any{"command": "npm test", "reason": "Needs network"}, "allow_once", "reject_once"), "Allow this command?|npm test\nReason: Needs network", approve},
		"hidden characters": {approval("x", claude("echo \u202etxt.sh"), "allow_once", "reject_once"), "Allow this command?|echo \u202etxt.sh", ""},
		"a tool":            {approval("github: create_issue", map[string]any{"subjectKind": "mcp_tool", "input": map[string]any{"title": "Bug", "labels": []string{"ui"}}}, "allow_once", "reject_once"), "Allow this?|github: create_issue\nlabels: [\"ui\"]\ntitle: Bug", approve},
		"an unread input":   {approval("github: create_issue", map[string]any{"subjectKind": "mcp_tool", "input": "{\"title\": \"B…"}, "allow_once", "reject_once"), "Allow this?|github: create_issue", ""},
		"unnamed changes":   {approval("Apply file changes", map[string]any{}, "allow_once", "reject_once"), "", ""},
		"only for good":     {approval("x", claude("ls"), "allow_always", "reject_once"), "Allow this command?|ls", ""},
		"no plain meaning":  {approval("Approve Cursor plan: x", map[string]any{}), "Allow this?|Approve Cursor plan: x", ""},
	} {
		got := AskOf(tc.pending, "s-1", domain.PlainText)
		shown := strings.TrimPrefix(got.Title+"|"+got.Text, "|")
		if shown != tc.text || got.Answer != tc.answer {
			t.Errorf("%s: %q answered by %q, want %q by %q", name, shown, got.Answer, tc.text, tc.answer)
		}
	}
	if got := AskOf(approval("x", claude("echo "+strings.Repeat("a", maxAsk)), "allow_once", "reject_once"), "s-1", domain.PlainText); got.Answer != "" || !strings.HasSuffix(got.Text, "…") {
		t.Errorf("a command cut short: %q answered by %q", got.Text, got.Answer)
	}
}
