package chat_test

import (
	"context"
	"database/sql"
	"log/slog"
	"path/filepath"
	"testing"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// Each new chat start cause, raised the way a start meets it.
func TestStartCausesNameTheFact(t *testing.T) {
	ctx := context.Background()
	start := func(t *testing.T, opts chatsvc.Options, cfg chatsvc.StartConfig) error {
		t.Helper()
		if opts.Store == nil {
			opts.Store = openStore(t)
		}
		opts.Log, opts.NewID = slog.New(slog.DiscardHandler), uuid.NewString
		cfg.SessionID, cfg.WorkspacePath = testSession, t.TempDir()
		if cfg.Harness == "" {
			cfg.Harness = domain.HarnessCodex
		}
		_, err := chatsvc.New(opts).Start(ctx, cfg)
		return err
	}

	t.Run("agent lacks a production capability", func(t *testing.T) {
		driver := fakeDriver{caps: ports.ChatCapabilities{ports.ChatCapabilityStreaming: true}}
		err := start(t, chatsvc.Options{Drivers: fakeRegistry{driver: driver}}, chatsvc.StartConfig{})
		requireStartID(t, "capability missing", err, errid.ServiceChatAdmissionCheckCapabilityMissing)
	})

	t.Run("project's OpenCode config is not an object", func(t *testing.T) {
		err := start(t, chatsvc.Options{Drivers: fakeRegistry{driver: fakeDriver{conv: newFakeConversation()}}}, chatsvc.StartConfig{
			Harness: domain.HarnessOpenCode, AutoCompactWindow: domain.AutoCompactOff,
			Env: map[string]string{"OPENCODE_CONFIG_CONTENT": "[1, 2]"},
		})
		requireStartID(t, "config content", err, errid.ServiceChatCompactionConfigConfigContentInvalid)
	})

	t.Run("agent resumed another conversation", func(t *testing.T) {
		// The agent answers the resume with its own thread-1.
		err := start(t, chatsvc.Options{Drivers: fakeRegistry{driver: fakeDriver{conv: newFakeConversation()}}}, chatsvc.StartConfig{
			ProviderConversationID: "thread-requested",
		})
		requireStartID(t, "handle mismatch", err, errid.ServiceChatResumedHandleCheckHandleMismatch)
	})

	t.Run("database busy", func(t *testing.T) {
		st := openStore(t)
		project, _, err := st.GetProject(ctx, string(testProject))
		if err != nil {
			t.Fatal(err)
		}
		// Another writer holds the database past the store's busy wait.
		holder, err := sql.Open("sqlite", filepath.Join(project.Path, "ao.db")+"?_pragma=busy_timeout(0)")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = holder.Close() }()
		holder.SetMaxOpenConns(1)
		conn, err := holder.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = conn.Close() }()
		if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
			t.Fatal(err)
		}
		defer func() { _, _ = conn.ExecContext(ctx, "ROLLBACK") }()
		err = start(t, chatsvc.Options{Store: st, Drivers: fakeRegistry{driver: fakeDriver{conv: newFakeConversation()}}}, chatsvc.StartConfig{})
		requireStartID(t, "busy", err, errid.ServiceChatConversationOpenLocked)
	})
}
