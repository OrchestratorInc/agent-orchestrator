package perplexity

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

const deviceRow = "   ● This device · /tmp/wt · Light · ⎇ wt1"

func TestTerminalActivity(t *testing.T) {
	const sessionLine = "\n   Session: Run a Delayed Shell Command · 19cdaf87\n"
	card := " ╭──────╮\n │ Question  A colour question │\n │ Answer: Type an answer │\n │ ↑↓ Enter sends · Esc later │\n ╰──────╯\n"
	for name, tc := range map[string]struct {
		output string
		want   domain.ActivityState
		empty  bool
	}{
		"fresh":                  {"  Ask anything, type / for commands, or /help to…\n\n  Ask anything · / for commands · ! for shell\n\n" + deviceRow + "\n", domain.ActivityIdle, true},
		"starting":               {"   Ask anything · / for commands · ! for shell\n   ●  · /tmp/wt\n", domain.ActivityIdle, true},
		"working":                {"   ∙ Running sleep 9 · 3s\n   ∙ working · 5s · Esc twice stops\n   Follow up · / for commands · ! for shell\n" + deviceRow + "   Esc twice stops · Ctrl-C to leave" + sessionLine, domain.ActivityActive, true},
		"working narrow":         {"  ◊ running a command · 1 step (1 running) · 1m 5s\n  Follow up · / for commands · ! for shell\n" + deviceRow + sessionLine, domain.ActivityActive, true},
		"working after a turn":   {"   ✓ completed · 2s\n   ◦ working · 1s\n   Follow up · / for commands · ! for shell\n" + deviceRow + sessionLine, domain.ActivityActive, true},
		"draft while working":    {"   ∙ working · 14s · Esc twice stops\n   half draft\n" + deviceRow + "   Enter sends now · Tab queues · Esc twice stops" + sessionLine, domain.ActivityActive, false},
		"completed":              {"   ∙ Running it · 3s\n   ✓ completed · 1 step (1 ok) · 6s\n   Follow up · / for commands · ! for shell\n" + deviceRow + sessionLine, domain.ActivityIdle, true},
		"completed, suggestion":  {"   ✓ completed · 6s\n   Run it again · Tab to use\n" + deviceRow + "   ← for sessions" + sessionLine, domain.ActivityIdle, true},
		"completed, draft":       {"   ✓ completed · 6s\n   for i in $(seq 1 30); do\n   sleep 1; done\n" + deviceRow + "   Enter to send · Alt-Enter for a line" + sessionLine, domain.ActivityIdle, false},
		"placeholder cut short":  {"  Ask anything · / for commands · ! …\n" + deviceRow + "\n", domain.ActivityIdle, true},
		"draft like the prompt":  {"   Ask anything · / for commands about deployment\n" + deviceRow + "\n", "", false},
		"draft like the hint":    {"   explain what this means · Tab to use\n" + deviceRow + "\n", "", false},
		"stopped":                {"   ■ stopped · 1 step (1 failed) · 9s\n   Follow up · / for commands · ! for shell\n" + deviceRow + sessionLine, domain.ActivityIdle, true},
		"question":               {"   Finished 5s\n" + card + deviceRow + "   Esc back to the prompt\n", domain.ActivityBlocked, false},
		"question narrow":        {"   Finished 5s\n" + card + deviceRow + "\n", domain.ActivityBlocked, false},
		"draft in a new session": {"   half draft\n" + deviceRow + "\n", "", false},
		"shell after exit":       {"   ✓ completed · 6s\n$ \n", "", false},
	} {
		t.Run(name, func(t *testing.T) {
			got, ok := New().DetectTerminalActivity(tc.output)
			if got != tc.want || ok != (tc.want != "") {
				t.Errorf("activity = %q, %v; want %q", got, ok, tc.want)
			}
			if empty := New().ComposerIsEmpty(tc.output); empty != tc.empty {
				t.Errorf("composer empty = %v, want %v", empty, tc.empty)
			}
		})
	}
}
