//go:build !windows

package persistenthost

import (
	"context"
	"fmt"
	"net"
	"os"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
)

// runRealHost starts a real chat host in this process for provider argv and
// returns its descriptor and a channel that closes when it ends.
func runRealHost(t *testing.T, protocol Protocol, argv []string) (Config, Descriptor, <-chan error) {
	t.Helper()
	cfg := Config{SessionID: "s1", DataDir: t.TempDir(), Workdir: t.TempDir(), Protocol: protocol,
		OwnershipFingerprint: "fp", Env: os.Environ(), Argv: argv}
	done := make(chan error, 1)
	go func() { done <- Run(context.Background(), cfg) }()
	return cfg, awaitDescriptor(t, cfg.DataDir, cfg.SessionID), done
}

// Each way attaching to a live host fails is named by its own fact, from the
// host's real answers.
func TestAttachFailureCauseFromRealHosts(t *testing.T) {
	ctx := context.Background()

	t.Run("another controller attached", func(t *testing.T) {
		_, d, _ := runRealHost(t, ProtocolRaw, []string{"sh", "-c", "sleep 5"})
		first, err := attach(ctx, d, false)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = first.Stdin.Close() }()
		_, err = attach(ctx, d, true)
		if got := attachFailureCause(err); got != errid.ChatdriverPersistenthostCauseHostAttachedElsewhere {
			t.Fatalf("attachFailureCause(%v) = %d, want HostAttachedElsewhere", err, got)
		}
	})

	t.Run("token refused", func(t *testing.T) {
		cfg, d, _ := runRealHost(t, ProtocolACP, []string{"sh", "-c", "sleep 5"})
		d.Token = "not-the-token"
		if err := writeDescriptor(cfg.DataDir, d); err != nil {
			t.Fatal(err)
		}
		_, err := ConnectOrStart(ctx, cfg)
		requireID(t, "token refused", err, errid.ChatdriverPersistenthostExistingHostAttachHostAuthRejected)
	})

	t.Run("live host not answering", func(t *testing.T) {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		closed := listener.Addr().String()
		_ = listener.Close()
		cfg := Config{SessionID: "s1", DataDir: t.TempDir(), Workdir: t.TempDir(), Protocol: ProtocolACP,
			OwnershipFingerprint: "fp", Argv: []string{"x"}}
		// This process is the live pid; nothing listens at the address.
		if err := writeDescriptor(cfg.DataDir, Descriptor{SessionID: "s1", Address: closed, Token: "t",
			PID: os.Getpid(), Version: ProtocolVersion, Protocol: ProtocolACP, OwnershipFingerprint: "fp"}); err != nil {
			t.Fatal(err)
		}
		_, err = ConnectOrStart(ctx, cfg)
		requireID(t, "not answering", err, errid.ChatdriverPersistenthostExistingHostAttachHostUnresponsive)
	})
}

// An agent that ends after AO connected but before its conversation opened is
// recorded by how it ended, for the driver to adopt.
func TestRunRecordsHowTheAgentEndedDuringTheHandshake(t *testing.T) {
	for name, tc := range map[string]struct {
		script string
		want   errid.ID
	}{
		"failure status": {"read line; exit 3", errid.ChatdriverPersistenthostProviderHandshakeExitExitedNonZero},
		"killed":         {"read line; kill -KILL $$", errid.ChatdriverPersistenthostProviderHandshakeExitKilled},
		"success status": {"read line; exit 0", errid.ChatdriverPersistenthostProviderHandshakeExitAgentExited},
	} {
		t.Run(name, func(t *testing.T) {
			cfg, d, done := runRealHost(t, ProtocolACP, []string{"sh", "-c", tc.script})
			conn, err := attach(context.Background(), d, false)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = conn.Stdin.Close() }()
			if _, err := fmt.Fprintln(conn.Stdin, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1}}`); err != nil {
				t.Fatal(err)
			}
			select {
			case <-done:
			case <-time.After(10 * time.Second):
				t.Fatal("host did not end after its agent did")
			}
			if id, ok := TakeHandshakeExit(cfg.DataDir, cfg.SessionID); !ok || id != tc.want {
				t.Fatalf("recorded = %q %v, want %s", id, ok, tc.want)
			}
		})
	}
}

// A start wait never adopts a handshake record, and the driver's reader never
// adopts a start record.
func TestRecordedIDsStayWithTheirReader(t *testing.T) {
	dataDir := t.TempDir()
	recordStartFailureID(dataDir, "s1", errid.ChatdriverPersistenthostProviderHandshakeExitExitedNonZero)
	if _, ok := takeStartFailure(dataDir, "s1"); ok {
		t.Fatal("the start wait adopted a handshake record")
	}
	recordStartFailureID(dataDir, "s1", errid.ChatdriverPersistenthostProviderStartupExitExitedNonZero)
	if _, ok := TakeHandshakeExit(dataDir, "s1"); ok {
		t.Fatal("the driver adopted a start record")
	}
}
