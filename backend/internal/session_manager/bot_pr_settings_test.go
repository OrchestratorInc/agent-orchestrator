package sessionmanager

import (
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// A bot's worker starts with its bot's PR settings, as a project worker
// starts with its project's.
func TestBotWorkerTakesTheBotsPRSettings(t *testing.T) {
	off, on := false, true
	for _, tc := range []struct {
		name                                string
		settings                            domain.BotSettings
		autoReview, injectCI, injectReview  bool
		terminateOnMerge, requestsReviewNow bool
	}{
		{name: "defaults", injectCI: true, injectReview: true},
		{
			name:       "all set",
			settings:   domain.BotSettings{AutoReview: true, AutoInjectCI: &off, AutoInjectReview: &off, TerminateOnPRMerge: &on, WorkersRequestReview: true},
			autoReview: true, terminateOnMerge: true, requestsReviewNow: true,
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
				"## Worker Role", "## Task Source and PR/MR Behavior", "## Session Lifecycle",
				"- For implementation work, if CI fails, fix the failures and push again.",
				"- For implementation work, if review comments arrive, address each one, push fixes, and report progress.",
				"## Review, CI, and Task Planning", "mark every thread you fixed as resolved",
				"## Background Work and Monitoring", "always send your final report (`ao report --done`)",
				"## Worker Reports", "progress for the bot.", "`--pr-created`",
				"## Git and PR/MR Rules", "configured bot rules require it",
				"## Native Review", "`ao review trigger`",
				"`ao session claim-pr \"$AO_SESSION_ID\" <pr-url> --no-takeover`",
			} {
				if !strings.Contains(prompt, want) {
					t.Errorf("worker prompt missing %q", want)
				}
			}
			// Reports go to the bot. No project session links: they do not
			// open for a bot's sessions yet.
			for _, unwanted := range []string{"active project orchestrator", "## In-App Session Links", "ao://sessions", "## Local Git Rules", "ask the orchestrator to spawn"} {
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
	for _, unwanted := range []string{"## Worker Role", "## Git and PR/MR Rules", "## Native Review", "claim-pr"} {
		if strings.Contains(prompt, unwanted) {
			t.Errorf("scratch worker prompt has %q", unwanted)
		}
	}
}
