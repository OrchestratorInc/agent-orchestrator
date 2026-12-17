package chat_test

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
)

func TestStartSavesANewConversationsFastModeAndAutoCompaction(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	created, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessClaudeCode,
		Mode: domain.SessionModeChat, CreatedAt: time.Now(), UpdatedAt: time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}
	id := created.ID
	newService := func(started *ports.ChatStartConfig, resumed *ports.ChatResumeConfig) *chatsvc.Service {
		conv := newFakeConversation()
		conv.providerConversationID = "claude-thread"
		return chatsvc.New(chatsvc.Options{
			Store: st, Reader: fullSnapshotReader(st), Sessions: st,
			Drivers: fakeRegistry{driver: fakeDriver{conv: conv, startCfg: started, resumeCfg: resumed}},
			Log:     slog.New(slog.DiscardHandler), NewID: uuid.NewString,
		})
	}

	var started ports.ChatStartConfig
	svc := newService(&started, nil)
	controller, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: id, ProjectID: testProject, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), FastMode: true, AutoCompactWindow: "1m",
	})
	if err != nil {
		t.Fatal(err)
	}
	// Fast mode is a setting of the running agent; the window is saved.
	if !controller.Settings().FastMode {
		t.Fatalf("live settings = %+v, want Fast mode on", controller.Settings())
	}
	if got := started.Env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]; got != "1000000" {
		t.Fatalf("compaction window = %q, want the picked 1m", got)
	}
	stored, err := st.ConversationForSession(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Settings.AutoCompactWindow != "1m" {
		t.Fatalf("saved settings = %+v, want a 1m window", stored.Settings)
	}
	if err := svc.Stop(ctx, id); err != nil {
		t.Fatal(err)
	}

	// A resume carries no starting choice and keeps the saved one.
	var resumed ports.ChatResumeConfig
	svc = newService(nil, &resumed)
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: id, ProjectID: testProject, Harness: domain.HarnessClaudeCode,
		WorkspacePath: t.TempDir(), ProviderConversationID: "claude-thread",
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Stop(ctx, id) })
	if got := resumed.Env["CLAUDE_CODE_AUTO_COMPACT_WINDOW"]; got != "1000000" {
		t.Fatalf("resumed compaction window = %q, want the saved 1m", got)
	}
	stored, err = st.ConversationForSession(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if stored.Settings.AutoCompactWindow != "1m" {
		t.Fatalf("settings after resume = %+v, want the window kept", stored.Settings)
	}
}

// permissionModeConversation records the approval modes the service pushes to
// a running provider.
type permissionModeConversation struct {
	*fakeConversation
	mu        sync.Mutex
	modes     []ports.PermissionMode
	revisions []uint64
}

func (c *permissionModeConversation) SetPermissionMode(mode ports.PermissionMode, revision uint64) {
	c.mu.Lock()
	c.modes = append(c.modes, mode)
	c.revisions = append(c.revisions, revision)
	c.mu.Unlock()
}

func (c *permissionModeConversation) permissionModes() ([]ports.PermissionMode, []uint64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]ports.PermissionMode(nil), c.modes...), append([]uint64(nil), c.revisions...)
}

// A picker change must reach the live conversation before the next turn, or a
// running turn keeps answering permission requests under the launch mode.
func TestApprovalChangeReachesTheLiveConversation(t *testing.T) {
	ctx := context.Background()
	conv := &permissionModeConversation{fakeConversation: newFakeConversation()}
	h := newHarnessWithConversation(t, conv)
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		ApprovalMode: domain.PermissionModeAuto,
	}); err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}
	modes, revisions := conv.permissionModes()
	if len(modes) != 1 || modes[0] != ports.PermissionModeAuto || len(revisions) != 1 || revisions[0] == 0 {
		t.Fatalf("live permission modes = %v at %v, want [auto] at one revision", modes, revisions)
	}
	// The next dispatch carries that revision, so a turn already in flight
	// cannot write its older approval over the pick.
	if _, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "hello"}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	if sent := conv.sentMessages(); len(sent) != 1 || sent[0].Settings.ApprovalRevision != revisions[0] {
		t.Fatalf("dispatched approval revision = %+v, want %d", sent, revisions[0])
	}
	if _, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{
		ApprovalMode: domain.PermissionModeAuto, Model: "another-model",
	}); err != nil {
		t.Fatalf("SetTurnSettings model: %v", err)
	}
	if modes, _ := conv.permissionModes(); len(modes) != 1 {
		t.Fatalf("live permission modes after an unchanged approval = %v, want one", modes)
	}
}

// A pick cannot land between the turn's captured settings and the provider
// apply step: the send holds the same gate a settings write takes.
func TestSettingsWaitForTheTurnBeingDispatched(t *testing.T) {
	ctx := context.Background()
	conv := newBlockingDispatchConversation()
	h := newHarnessWithConversation(t, conv)

	sent := make(chan error, 1)
	go func() {
		_, err := h.svc.Send(ctx, testSession, ports.ChatUserMessage{Text: "turn"})
		sent <- err
	}()
	<-conv.sendStarted
	saved := make(chan error, 1)
	go func() {
		_, err := h.svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{ApprovalMode: domain.PermissionModeAuto})
		saved <- err
	}()
	select {
	case err := <-saved:
		t.Fatalf("settings finished while the turn was applying them: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(conv.releaseSend)
	if err := <-sent; err != nil {
		t.Fatalf("Send: %v", err)
	}
	if err := <-saved; err != nil {
		t.Fatalf("SetTurnSettings: %v", err)
	}
}

func TestSetTurnSettingsRefusesAChoiceTheAgentCannotTake(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		harness  domain.AgentHarness
		settings domain.ConversationSettings
		code     string
	}{
		{domain.HarnessCodex, domain.ConversationSettings{AutoCompactWindow: "1m"}, "AUTO_COMPACT_WINDOW_UNSUPPORTED"},
		{domain.HarnessCodex, domain.ConversationSettings{AutoCompactWindow: "off"}, "AUTO_COMPACT_WINDOW_UNSUPPORTED"},
		{domain.HarnessClaudeCode, domain.ConversationSettings{AutoCompactWindow: "off"}, "AUTO_COMPACT_WINDOW_UNSUPPORTED"},
		{domain.HarnessClaudeCode, domain.ConversationSettings{FastMode: true}, "FAST_MODE_UNSUPPORTED"},
		{domain.HarnessClaudeCode, domain.ConversationSettings{AutoCompactWindow: "500k"}, ""},
		{domain.HarnessCodex, domain.ConversationSettings{FastMode: true}, ""},
	} {
		st := openStore(t)
		svc := chatsvc.New(chatsvc.Options{
			Store: st, Sessions: st,
			Drivers: fakeRegistry{driver: fakeDriver{conv: newFakeConversation()}},
			Log:     slog.New(slog.DiscardHandler), NewID: uuid.NewString,
		})
		if _, err := svc.Start(ctx, chatsvc.StartConfig{
			SessionID: testSession, ProjectID: testProject, Harness: tc.harness, WorkspacePath: t.TempDir(),
		}); err != nil {
			t.Fatal(err)
		}
		got, err := svc.SetTurnSettings(ctx, testSession, tc.settings)
		var apiErr *apierr.Error
		switch {
		case tc.code == "" && err != nil:
			t.Errorf("%s %+v: %v, want it saved", tc.harness, tc.settings, err)
		case tc.code == "" && (got.AutoCompactWindow != tc.settings.AutoCompactWindow || got.FastMode != tc.settings.FastMode):
			t.Errorf("%s %+v: saved %+v", tc.harness, tc.settings, got)
		case tc.code != "" && (!errors.As(err, &apiErr) || apiErr.Kind != apierr.KindInvalid || apiErr.Code != tc.code):
			t.Errorf("%s %+v: %v, want a %s refusal", tc.harness, tc.settings, err, tc.code)
		}
		_ = svc.Stop(ctx, testSession)
	}
}

// Changing auto-compaction restarts the agent: the chat stops, and the session
// manager starts it again with an environment built afresh from the project.
// Auto after Off must then start OpenCode with the project's own config, and a
// restart that keeps Off must turn compaction off again.
func TestOpenCodeRestartAfterOffFollowsTheSavedChoice(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	created, err := st.CreateSession(ctx, domain.SessionRecord{
		ProjectID: testProject, Kind: domain.KindWorker, Harness: domain.HarnessOpenCode,
		Mode: domain.SessionModeChat, CreatedAt: time.Now(), UpdatedAt: time.Now(),
	})
	if err != nil {
		t.Fatal(err)
	}
	id := created.ID
	const projectConfig = `{"model":"a/b"}`
	newService := func(started *ports.ChatStartConfig, resumed *ports.ChatResumeConfig) *chatsvc.Service {
		conv := newFakeConversation()
		conv.providerConversationID = "opencode-thread"
		return chatsvc.New(chatsvc.Options{
			Store: st, Reader: fullSnapshotReader(st), Sessions: st,
			Drivers: fakeRegistry{driver: fakeDriver{conv: conv, startCfg: started, resumeCfg: resumed}},
			Log:     slog.New(slog.DiscardHandler), NewID: uuid.NewString,
		})
	}
	// restart stops svc and starts the chat again in a new service, as a resume
	// does, returning it.
	restart := func(svc *chatsvc.Service, want string) *chatsvc.Service {
		t.Helper()
		if err := svc.Stop(ctx, id); err != nil {
			t.Fatal(err)
		}
		var resumed ports.ChatResumeConfig
		next := newService(nil, &resumed)
		if _, err := next.Start(ctx, chatsvc.StartConfig{
			SessionID: id, ProjectID: testProject, Harness: domain.HarnessOpenCode, WorkspacePath: t.TempDir(),
			ProviderConversationID: "opencode-thread", Env: map[string]string{"OPENCODE_CONFIG_CONTENT": projectConfig},
		}); err != nil {
			t.Fatal(err)
		}
		if got := resumed.Env["OPENCODE_CONFIG_CONTENT"]; got != want {
			t.Fatalf("restarted OpenCode config = %s, want %s", got, want)
		}
		return next
	}

	var started ports.ChatStartConfig
	svc := newService(&started, nil)
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: id, ProjectID: testProject, Harness: domain.HarnessOpenCode, WorkspacePath: t.TempDir(),
		AutoCompactWindow: "off", Env: map[string]string{"OPENCODE_CONFIG_CONTENT": projectConfig},
	}); err != nil {
		t.Fatal(err)
	}
	const off = `{"compaction":{"auto":false},"model":"a/b"}`
	if got := started.Env["OPENCODE_CONFIG_CONTENT"]; got != off {
		t.Fatalf("started OpenCode config = %s, want compaction off over the project's", got)
	}
	// A restart with Off still chosen turns it off again.
	svc = restart(svc, off)
	// Auto is saved, then the restart starts OpenCode with the project's config alone.
	if _, err := svc.SetTurnSettings(ctx, id, domain.ConversationSettings{}); err != nil {
		t.Fatal(err)
	}
	svc = restart(svc, projectConfig)
	if err := svc.Stop(ctx, id); err != nil {
		t.Fatal(err)
	}
}

func TestNativeOrchestratorSettingsSaveKeepsRuntimeModelFallback(t *testing.T) {
	ctx := context.Background()
	st := openStore(t)
	record, found, err := st.GetSession(ctx, testSession)
	if err != nil || !found {
		t.Fatalf("read session: found=%v err=%v", found, err)
	}
	provider := newFakeConversation()
	record.Metadata.Model = "session-picked-model"
	record.Metadata.ProviderConversationID = provider.ProviderConversationID()
	if err := st.UpdateSession(ctx, record); err != nil {
		t.Fatal(err)
	}
	project, _, err := st.GetProject(ctx, string(testProject))
	if err != nil {
		t.Fatal(err)
	}
	project.Config.AgentConfig.Model = "shared-worker-model"
	project.Config.Orchestrator = domain.RoleOverride{Harness: record.Harness, AgentConfig: domain.AgentConfig{Model: record.Metadata.Model}}
	if err := st.UpsertProject(ctx, project); err != nil {
		t.Fatal(err)
	}
	var resumed ports.ChatResumeConfig
	svc := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st, Reader: fullSnapshotReader(st),
		Drivers: fakeRegistry{driver: fakeDriver{conv: provider, resumeCfg: &resumed}},
		Log:     slog.New(slog.DiscardHandler), NewID: uuid.NewString,
	})
	t.Cleanup(func() { _ = svc.Stop(ctx, testSession) })
	if _, err := svc.Start(ctx, chatsvc.StartConfig{
		SessionID: testSession, ProjectID: testProject, Kind: domain.KindOrchestrator,
		Harness: record.Harness, WorkspacePath: t.TempDir(),
		ProviderConversationID: record.Metadata.ProviderConversationID, Model: record.Metadata.Model,
	}); err != nil {
		t.Fatal(err)
	}
	conversation, err := st.ConversationForSession(ctx, testSession)
	if err != nil || conversation.Settings.Model != "" || resumed.Model != "session-picked-model" {
		t.Fatalf("native fallback: settings=%+v resumed=%q err=%v", conversation.Settings, resumed.Model, err)
	}
	if ok, err := st.UpdateProjectSettings(ctx, string(testProject), "Renamed", project.Config); err != nil || !ok {
		t.Fatalf("save: ok=%v err=%v", ok, err)
	}
	got, _, err := st.GetProject(ctx, string(testProject))
	if err != nil || got.Config.Orchestrator.AgentConfig.Model != resumed.Model || got.Config.Orchestrator.AgentConfig.DefaultModel {
		t.Fatalf("Settings lost native model: %+v err=%v", got.Config.Orchestrator, err)
	}
	// An explicit clear also clears the session fallback; it must still remain
	// the provider default, even if a stale Settings snapshot has the old model.
	if _, err := svc.SetTurnSettings(ctx, testSession, domain.ConversationSettings{}); err != nil {
		t.Fatal(err)
	}
	if ok, err := st.UpdateProjectSettings(ctx, string(testProject), "Renamed", project.Config); err != nil || !ok {
		t.Fatalf("save after clear: ok=%v err=%v", ok, err)
	}
	got, _, err = st.GetProject(ctx, string(testProject))
	if err != nil || got.Config.Orchestrator.AgentConfig.Model != "" || !got.Config.Orchestrator.AgentConfig.DefaultModel {
		t.Fatalf("Settings lost explicit provider default: %+v err=%v", got.Config.Orchestrator, err)
	}
	if got.Config.AgentConfig.Model != "shared-worker-model" {
		t.Fatalf("shared worker model changed: %+v", got.Config.AgentConfig)
	}
}
