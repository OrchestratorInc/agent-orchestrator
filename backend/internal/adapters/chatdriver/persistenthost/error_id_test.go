package persistenthost

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

func requireID(t *testing.T, name string, err error, want errid.ID) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s: no error, want %s", name, want)
	}
	if got, ok := errid.Of(err); !ok || got != want {
		t.Fatalf("%s: error %q has ID %q, want %s", name, err, got, want)
	}
}

// Every place on the chat host's start path attaches its own ID. The HTTP hop
// is proven for every ID in service/session.
func TestConnectOrStartPlacesAttachTheirErrorID(t *testing.T) {
	ctx := context.Background()
	base := func(t *testing.T) Config {
		return Config{SessionID: "s1", DataDir: t.TempDir(), Workdir: t.TempDir(), Protocol: ProtocolACP,
			OwnershipFingerprint: "fp", Argv: []string{filepath.Join(t.TempDir(), "no-such-provider")}}
	}

	t.Run("ExistingHostAttach", func(t *testing.T) {
		cfg := base(t)
		// A live host (this process) launched with another configuration.
		if err := writeDescriptor(cfg.DataDir, Descriptor{SessionID: "s1", Address: "127.0.0.1:1", Token: "t",
			PID: os.Getpid(), Version: ProtocolVersion, Protocol: ProtocolACP, OwnershipFingerprint: "other"}); err != nil {
			t.Fatal(err)
		}
		_, err := ConnectOrStart(ctx, cfg)
		requireID(t, "incompatible host", err, errid.ChatdriverPersistenthostExistingHostAttachLaunchConfigChanged)

		cfg = base(t)
		path, _ := descriptorPath(cfg.DataDir, "s1")
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("{not json"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err = ConnectOrStart(ctx, cfg)
		if !errors.Is(err, ErrOwnershipInconclusive) {
			t.Fatalf("err = %v, want ErrOwnershipInconclusive", err)
		}
		requireID(t, "unreadable descriptor", err, errid.ChatdriverPersistenthostExistingHostAttachDescriptorUnreadable)

		cfg = base(t)
		// A live host (this process) of the other chat protocol.
		if err := writeDescriptor(cfg.DataDir, Descriptor{SessionID: "s1", Address: "127.0.0.1:1", Token: "t",
			PID: os.Getpid(), Version: ProtocolVersion, Protocol: ProtocolRaw}); err != nil {
			t.Fatal(err)
		}
		_, err = ConnectOrStart(ctx, cfg)
		requireID(t, "other protocol", err, errid.ChatdriverPersistenthostExistingHostAttachHostProtocolMismatch)
	})

	t.Run("StartRequestCheck", func(t *testing.T) {
		cfg := base(t)
		cfg.Workdir = "relative"
		_, err := ConnectOrStart(ctx, cfg)
		requireID(t, "relative workdir", err, errid.ChatdriverPersistenthostStartRequestCheckInvalidRequest)
	})

	t.Run("HostSpawn", func(t *testing.T) {
		cfg := base(t)
		cfg.Workdir = filepath.Join(t.TempDir(), "gone")
		_, err := ConnectOrStart(ctx, cfg)
		var started interface{ FailureCause() string }
		if !errors.As(err, &started) || started.FailureCause() != "host_failed" {
			t.Fatalf("err = %v, want a host_failed start error", err)
		}
		requireID(t, "missing workdir", err, errid.ChatdriverPersistenthostHostSpawnNotFound)
	})

	t.Run("HostStartWait", func(t *testing.T) {
		cfg := base(t)
		waitCtx, cancel := context.WithTimeout(ctx, 750*time.Millisecond)
		defer cancel()
		_, err := ConnectOrStart(waitCtx, cfg)
		requireID(t, "never reachable", err, errid.ChatdriverPersistenthostHostStartWaitTimeout)
	})
}

// A live host of another protocol version is incompatible, not inconclusive.
func TestAttachToHostOfAnotherVersionIsIncompatible(t *testing.T) {
	dataDir := t.TempDir()
	if err := writeDescriptor(dataDir, Descriptor{SessionID: "s1", Address: "127.0.0.1:1", Token: "t",
		PID: os.Getpid(), Version: ProtocolVersion + 1, Protocol: ProtocolACP, OwnershipFingerprint: "fp"}); err != nil {
		t.Fatal(err)
	}
	_, err := ConnectOrStart(context.Background(), Config{SessionID: "s1", DataDir: dataDir, Workdir: t.TempDir(),
		Protocol: ProtocolACP, OwnershipFingerprint: "fp", Argv: []string{"x"}})
	if !errors.Is(err, ErrOwnershipInconclusive) {
		t.Fatalf("err = %v, want the host preserved as inconclusive", err)
	}
	requireID(t, "other version", err, errid.ChatdriverPersistenthostExistingHostAttachHostVersionMismatch)
}

// When the start window closes, a stopped caller or attempt names the cause.
func TestStartWindowEndCausePrefersStopped(t *testing.T) {
	expired, cancel := context.WithTimeout(context.Background(), 0)
	defer cancel()
	for name, tc := range map[string]struct {
		ctx     context.Context
		lastErr error
		want    errid.Cause
	}{
		"caller deadline":     {expired, errors.New("dial refused"), errid.CauseTimeout},
		"attempt timed out":   {context.Background(), context.DeadlineExceeded, errid.CauseTimeout},
		"attempt cancelled":   {context.Background(), context.Canceled, errid.CauseCancelled},
		"neither was stopped": {context.Background(), os.ErrNotExist, 0},
	} {
		if got := stoppedCause(tc.ctx, tc.lastErr); got != tc.want {
			t.Errorf("%s: stoppedCause = %d, want %d", name, got, tc.want)
		}
	}
	if firstCause(0, errid.ChatdriverPersistenthostCauseHostStillStarting) != errid.ChatdriverPersistenthostCauseHostStillStarting {
		t.Error("firstCause dropped the fallback")
	}
}
