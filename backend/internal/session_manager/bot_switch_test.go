package sessionmanager

import (
	"context"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/sessionenv"
)

// botWorkerInTerminal marks a bot worker as switched to Terminal UI, as a
// committed interface transition leaves it.
func (f *botFixture) botWorkerInTerminal(t *testing.T, id domain.SessionID) domain.SessionRecord {
	t.Helper()
	rec := f.st.sessions[id]
	rec.Mode = domain.SessionModeTUI
	rec.Metadata.ProviderConversationID = ""
	f.st.sessions[id] = rec
	return rec
}

func TestBotHomeStaysInChatButItsWorkersMaySwitch(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)

	status, err := f.m.InterfaceTransitionStatus(context.Background(), home.ID)
	if err != nil {
		t.Fatal(err)
	}
	if status.Supported || status.ReasonCode != "BOT_CHAT_ONLY" {
		t.Fatalf("home status = %+v, want BOT_CHAT_ONLY", status)
	}
	status, err = f.m.InterfaceTransitionStatus(context.Background(), worker.ID)
	if err != nil {
		t.Fatal(err)
	}
	if status.ReasonCode == "BOT_CHAT_ONLY" || status.TargetMode != domain.SessionModeTUI {
		t.Fatalf("worker status = %+v, want a Terminal UI target", status)
	}
	if _, err := f.m.StartInterfaceTransition(context.Background(), worker.ID, domain.SessionModeTUI,
		domain.SessionInterfaceTransitionDrain, domain.SessionInterfaceTransitionHistoryStrict); errors.Is(err, ErrBotChatOnly) || errors.Is(err, ErrBotSessionUnsupported) {
		t.Fatalf("worker switch to a terminal refused as a bot session: %v", err)
	}
}

func TestBotWorkerInTerminalLaunchesWithTheBotsEnvAndPrompt(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	f.botWorkerInTerminal(t, worker.ID)
	folder := f.folder(worker.ID)

	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	chats := len(f.chat.started)
	if _, err := f.m.RestoreWithMode(context.Background(), worker.ID); err != nil {
		t.Fatalf("restore worker in Terminal UI: %v", err)
	}
	if len(f.chat.started) != chats {
		t.Fatal("restoring a worker in Terminal UI started a chat")
	}
	if f.rt.created != 1 {
		t.Fatalf("restore created %d terminals, want 1", f.rt.created)
	}
	cfg := f.rt.lastCfg
	if cfg.WorkspacePath != folder {
		t.Fatalf("terminal runs in %q, want the worker folder %q", cfg.WorkspacePath, folder)
	}
	// The repo's env applies, but cannot spoof the bot.
	if cfg.Env[sessionenv.EnvBotID] != "bot-1" || cfg.Env["FROM_REPO"] != "1" {
		t.Fatalf("terminal env = %v", cfg.Env)
	}
	restored := f.st.sessions[worker.ID]
	if restored.IsTerminated || restored.Metadata.RuntimeHandleID == "" {
		t.Fatalf("restored worker = %+v", restored)
	}

	// A kill stops the terminal it launched.
	if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
		t.Fatalf("kill worker: %v", err)
	}
	if f.rt.destroyed != 1 {
		t.Fatalf("kill destroyed %d terminals, want 1", f.rt.destroyed)
	}
}

func TestBotWorkerTerminalPreflightUsesTheBotsPrompt(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)
	rec := f.st.sessions[worker.ID]
	launch, err := f.m.launchSourceFor(context.Background(), rec, domain.ProjectRecord{})
	if err != nil {
		t.Fatal(err)
	}
	prompt, err := f.m.launchSystemPrompt(context.Background(), rec, launch, false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(prompt, "## How You Talk") {
		t.Fatalf("terminal prompt is not the bot's:\n%s", prompt)
	}
}

// Every bot session, its home session included, can switch agents. A cold
// switch (the old agent cannot start) launches the target with the bot's env
// and prompt, as the session's own resume would.
func TestBotSessionsColdAgentSwitchCarriesTheBot(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	worker := f.spawnWorker(t, home)

	for _, id := range []domain.SessionID{home.ID, worker.ID} {
		var got ChatStart
		err := f.m.LaunchColdChatSwitch(context.Background(), id, domain.HarnessCodex, func(_ context.Context, start ChatStart) error {
			got = start
			return nil
		})
		if err != nil {
			t.Fatalf("cold switch of bot session %s: %v", id, err)
		}
		if got.Harness != domain.HarnessCodex || got.WorkspacePath != f.folder(id) {
			t.Fatalf("cold switch of %s start = %+v", id, got)
		}
		if got.Env[sessionenv.EnvBotID] != "bot-1" || got.Env["FROM_REPO"] != "1" {
			t.Fatalf("cold switch of %s env = %v", id, got.Env)
		}
		if !strings.Contains(got.SystemPrompt, "## How You Talk") {
			t.Fatalf("cold switch of %s prompt is not the bot's:\n%s", id, got.SystemPrompt)
		}
	}
}

// A bot session's ao tool server knows its bot, so session_spawn starts the
// bot's worker as `ao spawn` does in the same session.
func TestBotSessionToolServerKnowsItsBot(t *testing.T) {
	f := newBotFixture(t)
	home := f.spawnHome(t)
	f.spawnWorker(t, home)
	for _, started := range f.chat.started {
		if len(started.MCPServers) == 0 {
			t.Fatalf("bot session %s started without the ao tool server", started.SessionID)
		}
		if got := started.MCPServers[0].Env[sessionenv.EnvBotID]; got != "bot-1" {
			t.Fatalf("bot session %s tool server %s = %q, want bot-1", started.SessionID, sessionenv.EnvBotID, got)
		}
	}
}

// A worker whose bot was deleted has no bot to take its repos, env and
// instructions from: it refuses to start again, in either interface, with a
// reason that says so.
func TestDeletedBotsWorkerRefusesToStartAgainInEitherInterface(t *testing.T) {
	for _, mode := range []domain.SessionMode{domain.SessionModeChat, domain.SessionModeTUI} {
		t.Run(string(mode), func(t *testing.T) {
			f := newBotFixture(t)
			home := f.spawnHome(t)
			worker := f.spawnWorker(t, home)
			if mode == domain.SessionModeTUI {
				f.botWorkerInTerminal(t, worker.ID)
			}
			if _, err := f.m.Kill(context.Background(), worker.ID); err != nil {
				t.Fatalf("kill worker: %v", err)
			}
			delete(f.st.bots, "bot-1")
			_, err := f.m.RestoreWithMode(context.Background(), worker.ID)
			if !errors.Is(err, ErrBotSessionBotDeleted) || !errors.Is(err, domain.ErrBotNotFound) {
				t.Fatalf("restore of a deleted bot's worker: err = %v, want ErrBotSessionBotDeleted", err)
			}
			if f.rt.created != 0 {
				t.Fatalf("restore of a deleted bot's worker created %d terminals", f.rt.created)
			}
		})
	}
}
