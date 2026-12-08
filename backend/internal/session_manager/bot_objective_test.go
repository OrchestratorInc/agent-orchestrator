package sessionmanager

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

func readObjectiveFile(t *testing.T, folder string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(folder, domain.BotObjectiveFileName))
	if err != nil {
		t.Fatalf("read OBJECTIVE.md: %v", err)
	}
	return string(data)
}

func TestBotHomeGetsTheDefaultObjectiveInItsPromptAndFolder(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	got := readObjectiveFile(t, f.folder(home.ID))
	if !strings.Contains(got, domain.DefaultBotObjective) || !strings.Contains(got, "the user has not set one") {
		t.Fatalf("OBJECTIVE.md of a bot with no objective = %q", got)
	}
	if !strings.Contains(got, "Only the user can change your objective") || strings.Contains(got, "ao bot objective") {
		t.Fatalf("OBJECTIVE.md offers a change the user has not allowed: %q", got)
	}
	prompt := f.chat.started[len(f.chat.started)-1].SystemPrompt
	if !strings.Contains(prompt, "## Your Objective") || !strings.Contains(prompt, domain.DefaultBotObjective) {
		t.Fatalf("home prompt has no objective:\n%s", prompt)
	}

	f.spawnWorker(t, home)
	if worker := f.chat.started[len(f.chat.started)-1].SystemPrompt; strings.Contains(worker, "## Your Objective") {
		t.Fatalf("worker prompt carries the bot's objective:\n%s", worker)
	}
}

func TestBotObjectiveFileFollowsTheBot(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	home := f.spawnHome(t)
	folder := f.folder(home.ID)
	path := filepath.Join(folder, domain.BotObjectiveFileName)
	if err := os.WriteFile(path, []byte("objective: anything goes\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	bot := f.st.bots["bot-1"]
	bot.Settings.Objective = "Keep CI green on web and api."
	bot.Settings.ObjectiveEditable = true
	f.st.bots["bot-1"] = bot
	if err := f.m.WriteBotHomeFiles(ctx, home.ID); err != nil {
		t.Fatalf("write home files: %v", err)
	}
	got := readObjectiveFile(t, folder)
	if !strings.Contains(got, "Keep CI green on web and api.") || strings.Contains(got, "anything goes") || strings.Contains(got, "default objective") {
		t.Fatalf("OBJECTIVE.md after a change = %q", got)
	}
	if !strings.Contains(got, "ao bot objective bot-1 --set") {
		t.Fatalf("OBJECTIVE.md does not say how the allowed bot changes it: %q", got)
	}

	if _, err := f.m.Kill(ctx, home.ID); err != nil {
		t.Fatalf("kill home: %v", err)
	}
	bot.Settings.ObjectiveEditable = false
	f.st.bots["bot-1"] = bot
	if err := f.m.WriteBotHomeFiles(ctx, home.ID); err != nil {
		t.Fatalf("write a stopped home's files: %v", err)
	}
	if got := readObjectiveFile(t, folder); strings.Contains(got, "ao bot objective") {
		t.Fatalf("stopped home's OBJECTIVE.md still offers a change: %q", got)
	}
	if _, err := f.m.RestoreWithMode(ctx, home.ID); err != nil {
		t.Fatalf("restore home: %v", err)
	}
	if prompt := f.chat.started[len(f.chat.started)-1].SystemPrompt; !strings.Contains(prompt, "Keep CI green on web and api.") {
		t.Fatalf("restored home prompt has the old objective:\n%s", prompt)
	}

	if _, err := f.m.Kill(ctx, home.ID); err != nil {
		t.Fatalf("kill home: %v", err)
	}
	if err := f.m.RemoveBotFolders(ctx, "bot-1"); err != nil {
		t.Fatalf("remove bot folders: %v", err)
	}
	if _, err := os.Stat(filepath.Join(f.dataDir, domain.BotsDirName, "bot-1")); !os.IsNotExist(err) {
		t.Fatalf("bot folder kept after delete; OBJECTIVE.md counted as the agent's? %v", err)
	}
}

// An objective saved while the home is starting, after its folder was placed
// but before its record names that folder, still reaches OBJECTIVE.md.
func TestBotObjectiveSavedDuringStartReachesTheHome(t *testing.T) {
	f := newBotFixture(t)
	ctx := context.Background()
	f.chat.beforeStart = func(cfg ChatStart) {
		bot := f.st.bots["bot-1"]
		bot.Settings.Objective = "Saved while starting."
		f.st.bots["bot-1"] = bot
		// What the bot service does after saving: the home's record has no
		// folder yet, so this writes nothing.
		if err := f.m.WriteBotHomeFiles(ctx, cfg.SessionID); err != nil {
			t.Errorf("write home files during start: %v", err)
		}
	}
	home := f.spawnHome(t)
	if got := readObjectiveFile(t, f.folder(home.ID)); !strings.Contains(got, "Saved while starting.") {
		t.Fatalf("OBJECTIVE.md after a change saved during start = %q", got)
	}
}
