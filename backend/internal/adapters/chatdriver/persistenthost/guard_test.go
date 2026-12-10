package persistenthost

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/processalive"
)

func TestRunStopsWhenItLosesItsOwner(t *testing.T) {
	for _, tc := range []struct {
		name    string
		idleTTL time.Duration
		lose    func(t *testing.T, cfg Config)
	}{
		{"descriptor deleted", time.Hour, func(t *testing.T, cfg Config) {
			path, _ := descriptorPath(cfg.DataDir, cfg.SessionID)
			if err := os.Remove(path); err != nil {
				t.Fatal(err)
			}
		}},
		{"data dir deleted", time.Hour, func(t *testing.T, cfg Config) {
			if err := os.RemoveAll(cfg.DataDir); err != nil {
				t.Fatal(err)
			}
		}},
		{"descriptor replaced", time.Hour, func(t *testing.T, cfg Config) {
			replacement := Descriptor{Version: ProtocolVersion, SessionID: cfg.SessionID, Address: "127.0.0.1:1", Token: "new-owner"}
			if err := writeDescriptor(cfg.DataDir, replacement); err != nil {
				t.Fatal(err)
			}
			lock, _ := lockPath(cfg.DataDir, cfg.SessionID)
			if err := os.WriteFile(lock, []byte("2147483647\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() {
				if d, err := readDescriptor(cfg.DataDir, cfg.SessionID); err != nil || d.Token != "new-owner" {
					t.Errorf("new owner's descriptor = %+v, %v", d, err)
				}
				if _, err := os.Stat(lock); err != nil {
					t.Errorf("new owner's lock: %v", err)
				}
			})
		}},
		{"detached past the idle TTL", 2 * time.Second, func(*testing.T, Config) {}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if tc.name == "data dir deleted" && runtime.GOOS == "windows" {
				t.Skip("the host's open log blocks deleting its directory")
			}
			interval, ttl := guardInterval, detachedIdleTTL
			guardInterval, detachedIdleTTL = 50*time.Millisecond, tc.idleTTL
			t.Cleanup(func() { guardInterval, detachedIdleTTL = interval, ttl })

			cfg := Config{
				SessionID: "guarded", DataDir: filepath.Join(t.TempDir(), "data"), Workdir: t.TempDir(),
				Env:  append(os.Environ(), "AO_CHAT_HOST_PROVIDER_HELPER=1"),
				Argv: []string{os.Args[0], "-test.run=TestProviderHelper"},
			}
			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			var runErr error
			go func() {
				defer close(done)
				runErr = Run(ctx, cfg)
			}()
			t.Cleanup(func() {
				cancel()
				<-done
			})
			d := awaitDescriptor(t, cfg.DataDir, cfg.SessionID)
			transport := awaitAttach(t, d)
			pid := requestProviderPID(t, transport, 1, "pid")
			_ = transport.Stdin.Close()
			tc.lose(t, cfg)
			select {
			case <-done:
				if runErr != nil {
					t.Fatalf("host exit: %v", runErr)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("host kept running")
			}
			if processalive.Alive(pid) {
				t.Fatalf("provider %d outlived its host", pid)
			}
		})
	}
}

func TestDetachedIdleTTL(t *testing.T) {
	t.Run("reattaching restarts the countdown", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := newGuardedHost(t, ProtocolRaw)
			time.Sleep(detachedIdleTTL - time.Minute)
			conn := g.attach(t)
			time.Sleep(time.Hour)
			g.wantRunning(t)
			_ = conn.Close()
			g.wantStopsAfterTTL(t)
		})
	})
	t.Run("an attachment between checks restarts the countdown", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := newGuardedHost(t, ProtocolRaw)
			time.Sleep(detachedIdleTTL - time.Minute)
			_ = g.attach(t).Close()
			g.wantStopsAfterTTL(t)
		})
	})
	t.Run("an ACP prompt defers it", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			g := newGuardedHost(t, ProtocolACP)
			conn := g.attach(t)
			_, _ = io.WriteString(conn, `{"jsonrpc":"2.0","id":7,"method":"session/prompt","params":{"sessionId":"s","prompt":[]}}`+"\n")
			synctest.Wait()
			_ = conn.Close()
			time.Sleep(time.Hour)
			g.wantRunning(t)
			g.provide(`{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}`)
			g.wantStopsAfterTTL(t)
		})
	})
	for name, frames := range map[string][2]string{
		"a Codex turn defers it": {
			`{"method":"turn/started","params":{"threadId":"t","turn":{"id":"turn-1"}}}`,
			`{"method":"turn/completed","params":{"threadId":"t","turn":{"id":"turn-1"}}}`,
		},
		"an Unreal turn defers it": {
			`{"version":1,"type":"event","event":{"kind":"turn.started","providerTurnId":"turn-1"}}`,
			`{"version":1,"type":"event","event":{"kind":"turn.completed","providerTurnId":"turn-1"}}`,
		},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				g := newGuardedHost(t, ProtocolRaw)
				g.provide(frames[0])
				time.Sleep(time.Hour)
				g.wantRunning(t)
				g.provide(frames[1])
				g.wantStopsAfterTTL(t)
			})
		})
	}
}

type guardedHost struct {
	*host
	provider *io.PipeWriter
}

func newGuardedHost(t *testing.T, protocol Protocol) guardedHost {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "host.json")
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	published, err := statDescriptor(path)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	stdinReader, stdin := io.Pipe()
	stdout, provider := io.Pipe()
	h := &host{
		ctx: ctx, stdin: stdin, token: "token", pendingRequests: make(map[string]*pendingRequest),
		activeTurns: make(map[string]struct{}), shutdown: make(chan struct{}),
	}
	h.cond = sync.NewCond(&h.mu)
	if protocol == ProtocolACP {
		if h.acp, err = newACPRelay(ctx, filepath.Join(dir, "acp-prompt.journal")); err != nil {
			t.Fatal(err)
		}
	}
	go func() { _, _ = io.Copy(io.Discard, stdinReader) }()
	go func() { _ = h.forwardProvider(stdout) }()
	go h.watchOwnership(ctx, path, published, guardInterval, detachedIdleTTL)
	t.Cleanup(func() {
		cancel()
		_ = provider.Close()
		_ = stdin.Close()
		if h.acp != nil {
			_ = h.acp.close(context.Background())
		}
	})
	return guardedHost{host: h, provider: provider}
}

func (g guardedHost) attach(t *testing.T) net.Conn {
	t.Helper()
	client, server := net.Pipe()
	go g.handle(server)
	if err := json.NewEncoder(client).Encode(hello{Version: ProtocolVersion, Token: g.token, Action: "attach"}); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(client).ReadBytes('\n'); err != nil {
		t.Fatal(err)
	}
	return client
}

func (g guardedHost) provide(frame string) {
	_, _ = fmt.Fprintln(g.provider, frame)
	synctest.Wait()
}

func (g guardedHost) wantRunning(t *testing.T) {
	t.Helper()
	select {
	case <-g.shutdown:
		t.Fatal("host stopped early")
	default:
	}
}

func (g guardedHost) wantStopsAfterTTL(t *testing.T) {
	t.Helper()
	time.Sleep(detachedIdleTTL - time.Minute)
	g.wantRunning(t)
	time.Sleep(2 * time.Minute)
	select {
	case <-g.shutdown:
	default:
		t.Fatal("host kept running past the idle TTL")
	}
}
