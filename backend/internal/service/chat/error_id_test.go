package chat_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/errid"
)

type missingDriverRegistry struct{}

func (missingDriverRegistry) Driver(h domain.AgentHarness) (ports.ChatDriver, error) {
	return nil, fmt.Errorf("%w: %s", ports.ErrChatUnsupported, h)
}
func (missingDriverRegistry) SupportsChat(domain.AgentHarness) bool { return false }

func requireStartID(t *testing.T, name string, err error, want errid.ID) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: Start succeeded, want %s", name, want)
	}
	if got, ok := errid.Of(err); !ok || got != want {
		t.Fatalf("%s: error %q has ID %q, want %s", name, err, got, want)
	}
}

// The chat controller start places attach their own IDs; an ID the driver
// attached deeper wins over DriverStart. The HTTP hop is proven for every ID
// in service/session.
func TestStartPlacesAttachTheirErrorID(t *testing.T) {
	ctx := context.Background()
	start := func(t *testing.T, ctx context.Context, opts chatsvc.Options, cfg chatsvc.StartConfig) error {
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

	t.Run("ControllerGateWait", func(t *testing.T) {
		// A first start holds the session's gate inside its driver; a second
		// start for the same session times out waiting for it.
		release, started := make(chan struct{}), make(chan struct{})
		driver := fakeDriver{start: func(ports.ChatStartConfig) (ports.ChatConversation, error) {
			close(started)
			<-release
			return nil, errors.New("released")
		}}
		svc := chatsvc.New(chatsvc.Options{Store: openStore(t), Drivers: fakeRegistry{driver: driver},
			Log: slog.New(slog.DiscardHandler), NewID: uuid.NewString})
		cfg := chatsvc.StartConfig{SessionID: testSession, WorkspacePath: t.TempDir(), Harness: domain.HarnessCodex}
		done := make(chan struct{})
		go func() { defer close(done); _, _ = svc.Start(ctx, cfg) }()
		<-started
		waitCtx, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
		defer cancel()
		_, err := svc.Start(waitCtx, cfg)
		close(release)
		<-done
		requireStartID(t, "gate held", err, errid.ServiceChatControllerGateWaitTimeout)
	})

	t.Run("DriverLookup", func(t *testing.T) {
		err := start(t, ctx, chatsvc.Options{Drivers: missingDriverRegistry{}}, chatsvc.StartConfig{})
		requireStartID(t, "no chat mode", err, errid.ServiceChatDriverLookupNotSupported)
	})

	t.Run("CapabilitiesProbe", func(t *testing.T) {
		driver := fakeDriver{probe: func() error { return fmt.Errorf("%w: run codex login", ports.ErrChatAuthRequired) }}
		err := start(t, ctx, chatsvc.Options{Drivers: fakeRegistry{driver: driver}}, chatsvc.StartConfig{})
		requireStartID(t, "signed out", err, errid.ServiceChatCapabilitiesProbeNotSignedIn)
	})

	t.Run("AdmissionCheck", func(t *testing.T) {
		driver := fakeDriver{supports: func(mode ports.PermissionMode) bool { return mode == ports.PermissionModeDefault }}
		err := start(t, ctx, chatsvc.Options{Drivers: fakeRegistry{driver: driver}}, chatsvc.StartConfig{Permissions: ports.PermissionModeAuto})
		requireStartID(t, "mode refused", err, errid.ServiceChatAdmissionCheckPermissionModeUnsupported)
	})

	t.Run("ConversationOpen", func(t *testing.T) {
		st := openStore(t)
		if err := st.Close(); err != nil {
			t.Fatal(err)
		}
		err := start(t, ctx, chatsvc.Options{Store: st, Drivers: fakeRegistry{driver: fakeDriver{}}}, chatsvc.StartConfig{})
		requireStartID(t, "store closed", err, errid.ServiceChatConversationOpen)
	})

	t.Run("EnvPrepare", func(t *testing.T) {
		err := start(t, ctx, chatsvc.Options{Drivers: fakeRegistry{driver: fakeDriver{conv: newFakeConversation()}}}, chatsvc.StartConfig{
			PrepareControllerEnv: func(context.Context, domain.SessionControllerOwner) (map[string]string, error) {
				return nil, errors.New("mint browser capability")
			},
		})
		requireStartID(t, "env refused", err, errid.ServiceChatEnvPrepare)
	})

	t.Run("DriverStart", func(t *testing.T) {
		driver := fakeDriver{start: func(ports.ChatStartConfig) (ports.ChatConversation, error) {
			return nil, fmt.Errorf("%w: codex app-server protocol 1", ports.ErrChatDriverIncompatible)
		}}
		err := start(t, ctx, chatsvc.Options{Drivers: fakeRegistry{driver: driver}}, chatsvc.StartConfig{})
		requireStartID(t, "incompatible", err, errid.ServiceChatDriverStartIncompatible)

		deeper := errid.ForCause(errid.ChatdriverAcpInitializeCauses, errid.ChatdriverAcpCauseAgentExited)
		driver = fakeDriver{start: func(ports.ChatStartConfig) (ports.ChatConversation, error) {
			return nil, errid.Wrap(deeper, errors.New("peer disconnected"))
		}}
		err = start(t, ctx, chatsvc.Options{Drivers: fakeRegistry{driver: driver}}, chatsvc.StartConfig{})
		requireStartID(t, "driver's own ID", err, deeper)
	})
}
