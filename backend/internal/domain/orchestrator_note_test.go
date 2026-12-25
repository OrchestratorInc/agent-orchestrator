package domain

import (
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

func TestIsOrchestratorNoteReadsOnlyWhatOrchestratorWrote(t *testing.T) {
	for _, text := range []string{
		orchestratorv2.Greeting(orchestratorv2.GreetingInput{Name: "Checkout"}),
		"Why you woke: \"Add a license\" (in Cloud) finished.\nWake key: wk_cd34dd66eafa4553\n\nWhat's new:\n\nWorker reported done.",
		// AO Cloud's own wake has no key.
		"Why you woke: api is blocked.\n\nWhat's new:\n\napi: which database?\n\nStatus:\n- No workers running.",
		"Worker checkout-2 moved to the cloud as session 9a4f8e1d and continues there. Do not respawn it.",
		"Reports since your previous turn:\n[done] checkout-2: added it",
		// As a session in the terminal gets it.
		WrapSessionDelivery("d1", "Worker checkout-2 moved to the cloud as session 9a4f8e1d and continues there. Do not respawn it."),
	} {
		if !IsOrchestratorNote(text) {
			t.Errorf("read as the person's message: %q", text)
		}
	}
	for text, want := range map[string]bool{
		"[from checkout-2] Which port?":                                 true,
		"[from worker 9a4f8e1d \"Add a license\"] Done.":                true,
		WrapSessionDelivery("d1", "[from checkout-2] Which port?"):      true,
		"[from orchestrator 257867c8 on \"build-server\"] Use port 80.": true,
		"[from] what?": false, "I got this [from checkout-2] today": false, "[from here]": false,
	} {
		if IsSessionMessage(text) != want {
			t.Errorf("%q: another session's message = %v, want %v", text, !want, want)
		}
	}
	for _, text := range []string{
		"Why you woke: I would like to know.",
		"What's new:\n\nnothing from me",
		"Worker checkout-2 moved to the cloud, right?",
		"Is it true? Worker checkout-2 moved to the cloud as session 9a4f8e1d and continues there. Do not respawn it.",
		"The user just made you in a hurry",
		"",
	} {
		if IsOrchestratorNote(text) {
			t.Errorf("read as Orchestrator's own message: %q", text)
		}
	}
}
