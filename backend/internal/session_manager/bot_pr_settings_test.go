package sessionmanager

import (
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// A bot's worker starts with its bot's PR settings, as a project worker
// starts with its project's.
func TestBotWorkerTakesTheBotsPRSettings(t *testing.T) {
	off := false
	for _, tc := range []struct {
		name                                string
		settings                            domain.BotSettings
		autoReview, injectCI, injectReview  bool
		terminateOnMerge, requestsReviewNow bool
	}{
		{name: "defaults", injectCI: true, injectReview: true, terminateOnMerge: true},
		{
			name:       "all set",
			settings:   domain.BotSettings{AutoReview: true, AutoInjectCI: &off, AutoInjectReview: &off, TerminateOnPRMerge: &off, WorkersRequestReview: true},
			autoReview: true, requestsReviewNow: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newBotFixture(t)
			bot := f.st.bots["bot-1"]
			settings := tc.settings
			settings.Version, settings.Orchestrator = bot.Settings.Version, bot.Settings.Orchestrator
			bot.Settings = settings
			f.st.bots["bot-1"] = bot

			home := f.spawnHome(t)
			if rec := f.st.sessions[home.ID]; rec.AutoReviewEnabled {
				t.Fatal("the home session opens no PRs and is never auto-reviewed")
			}
			worker := f.spawnWorker(t, home)
			rec := f.st.sessions[worker.ID]
			if rec.AutoReviewEnabled != tc.autoReview || rec.AutoInjectCI != tc.injectCI || rec.AutoInjectReview != tc.injectReview || rec.TerminateOnPRMerge != tc.terminateOnMerge {
				t.Fatalf("worker switches = review %v ci %v comments %v merge %v", rec.AutoReviewEnabled, rec.AutoInjectCI, rec.AutoInjectReview, rec.TerminateOnPRMerge)
			}
			prompt := f.chat.started[len(f.chat.started)-1].SystemPrompt
			// The project worker's sections, from the same text.
			for _, want := range []string{
				"## Worker Role", "## Task Source",
				"if CI fails, fix it and push again, or retry a flaky check with no code fix (below); address all pending review comments, push once, and resolve each fixed thread",
				"## Background Work and Monitoring", "always end your turn with the result for the bot",
				"## Git and PRs/MRs", "configured bot rules require it",
				"## Native Review", "`ao review trigger`",
				"`ao session claim-pr \"$AO_SESSION_ID\" <pr-url> --no-takeover`",
			} {
				if !strings.Contains(prompt, want) {
					t.Errorf("worker prompt missing %q", want)
				}
			}
			// No project reports or project session links: neither reaches a bot yet.
			for _, unwanted := range []string{"## Worker Reports", "ao report --done", "## In-App Session Links", "ao://sessions", "No remote repository is configured", "ask the orchestrator to spawn"} {
				if strings.Contains(prompt, unwanted) {
					t.Errorf("worker prompt has %q", unwanted)
				}
			}
			requests := strings.Contains(prompt, "This bot asks workers to request it")
			if requests != tc.requestsReviewNow || strings.Contains(prompt, "This project") {
				t.Errorf("worker review policy: bot asks = %v, want %v:\n%s", requests, tc.requestsReviewNow, prompt)
			}
		})
	}
}

// A scratch worker has no git, so no PR or review sections.
func TestBotScratchWorkerPromptHasNoPRSections(t *testing.T) {
	prompt := buildBotSystemPromptText(domain.KindWorker, botPromptContext{Bot: domain.Bot{Name: "Ship"}, Scratch: true}, "", nil)
	for _, unwanted := range []string{"## Worker Role", "## Git and PRs/MRs", "## Native Review", "claim-pr"} {
		if strings.Contains(prompt, unwanted) {
			t.Errorf("scratch worker prompt has %q", unwanted)
		}
	}
}

func TestBotHomeNeverTerminatesOnPRMerge(t *testing.T) {
	on := true
	if (&Manager{}).botTerminateOnPRMerge(ports.SpawnConfig{Kind: domain.KindBot, TerminateOnPRMerge: &on}, domain.BotSettings{TerminateOnPRMerge: &on}) {
		t.Fatal("a bot's home session must not terminate on PR merge")
	}
}
