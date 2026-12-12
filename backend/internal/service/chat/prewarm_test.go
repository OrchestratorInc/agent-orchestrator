package chat_test

import (
	"context"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
)

type probeRegistry struct {
	fakeRegistry
	other ports.ChatDriver
}

func (r probeRegistry) Driver(harness domain.AgentHarness) (ports.ChatDriver, error) {
	if harness == domain.HarnessCursor {
		return r.other, nil
	}
	return r.fakeRegistry.Driver(harness)
}

func TestColdChatDispatchDoesNotWaitForAnotherHarnessProbe(t *testing.T) {
	st := openStore(t)
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(release) }) }
	defer unblock()
	conv := newFakeConversation()
	service := chatsvc.New(chatsvc.Options{
		Store: st, Sessions: st,
		NewID: uuid.NewString,
		Drivers: probeRegistry{
			fakeRegistry: fakeRegistry{driver: fakeDriver{conv: conv}},
			other: fakeDriver{probe: func() error {
				close(entered)
				<-release
				return nil
			}},
		},
	})
	t.Cleanup(func() { _ = service.Stop(context.Background(), testSession) })
	service.PrewarmChat(domain.HarnessCursor)
	<-entered
	workspace := t.TempDir()
	done := make(chan error, 1)
	go func() {
		_, err := service.Start(context.Background(), chatsvc.StartConfig{
			SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
			WorkspacePath: workspace,
		})
		if err == nil {
			_, err = service.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "fixture", Origin: domain.MessageOriginHuman})
		}
		done <- err
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		unblock()
		<-done
		t.Fatal("cold dispatch waited for another harness probe")
	}
	if got := conv.sentTexts(); len(got) != 1 || got[0] != "fixture" {
		t.Fatalf("provider messages = %q", got)
	}
}

func TestConcurrentChatPreflightsShareOneProbe(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	var probes atomic.Int32
	driver := fakeDriver{probe: func() error {
		if probes.Add(1) == 1 {
			close(entered)
		}
		<-release
		return nil
	}}
	service := chatsvc.New(chatsvc.Options{Drivers: fakeRegistry{driver: driver}})
	service.PrewarmChat(domain.HarnessCodex)
	<-entered
	var callers sync.WaitGroup
	for range 8 {
		callers.Go(func() {
			if err := service.PreflightChat(context.Background(), domain.HarnessCodex, ports.PermissionModeAuto); err != nil {
				t.Error(err)
			}
		})
	}
	close(release)
	callers.Wait()
	if got := probes.Load(); got != 1 {
		t.Fatalf("probe calls = %d, want 1", got)
	}
}

func BenchmarkColdChatProbeContention(b *testing.B) {
	for _, harness := range []domain.AgentHarness{"", domain.HarnessCursor, domain.HarnessCodex} {
		name := string(harness)
		if name == "" {
			name = "uncontended"
		}
		b.Run(name, func(b *testing.B) {
			b.StopTimer()
			var total time.Duration
			for range b.N {
				func() {
					dataDir, workspace := b.TempDir(), b.TempDir()
					st := openStoreAt(b, dataDir)
					defer func() {
						if err := st.Close(); err != nil {
							b.Error(err)
						}
						for _, dir := range []string{dataDir, workspace} {
							if err := os.RemoveAll(dir); err != nil {
								b.Error(err)
							}
						}
					}()
					conv := newFakeConversation()
					var dispatched time.Time
					conv.onSend = func(string) { dispatched = time.Now() }
					entered, release := make(chan struct{}), make(chan struct{})
					slow := fakeDriver{conv: conv, probe: func() error {
						close(entered)
						<-release
						return nil
					}}
					fast := fakeDriver{conv: conv}
					if harness == domain.HarnessCodex {
						fast = slow
					}
					service := chatsvc.New(chatsvc.Options{
						Store: st, Sessions: st,
						NewID:   uuid.NewString,
						Drivers: probeRegistry{fakeRegistry: fakeRegistry{driver: fast}, other: slow},
					})
					defer func() {
						if err := service.Stop(context.Background(), testSession); err != nil {
							b.Error(err)
						}
					}()
					cfg := chatsvc.StartConfig{
						SessionID: testSession, ProjectID: testProject, Harness: domain.HarnessCodex,
						WorkspacePath: workspace,
					}
					if harness != "" {
						service.PrewarmChat(harness)
						<-entered
					}
					b.StartTimer()
					started := time.Now()
					if harness != "" {
						time.AfterFunc(250*time.Millisecond, func() { close(release) })
					}
					_, err := service.Start(context.Background(), cfg)
					if err == nil {
						_, err = service.Send(context.Background(), testSession, ports.ChatUserMessage{Text: "fixture", Origin: domain.MessageOriginHuman})
					}
					b.StopTimer()
					if err != nil {
						b.Fatal(err)
					}
					if dispatched.IsZero() {
						b.Fatal("first message did not reach the provider")
					}
					total += dispatched.Sub(started)
					if harness != "" {
						<-release
					}
				}()
			}
			b.ReportMetric(float64(total.Microseconds())/float64(b.N)/1000, "dispatch_ms/op")
		})
	}
}

func TestPrewarmChatProbesOnceAndCachesForPreflight(t *testing.T) {
	var probes atomic.Int32
	release := make(chan struct{})
	driver := fakeDriver{probe: func() error {
		probes.Add(1)
		<-release
		return nil
	}}
	service := chatsvc.New(chatsvc.Options{Drivers: fakeRegistry{driver: driver}, NewID: func() string { return "id" }})

	// Repeated picks while a check runs start no second one.
	for range 3 {
		service.PrewarmChat(domain.HarnessCursor)
	}
	deadline := time.Now().Add(5 * time.Second)
	for probes.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	close(release)

	if err := service.PreflightChat(context.Background(), domain.HarnessCursor, ports.PermissionModeAuto); err != nil {
		t.Fatalf("PreflightChat: %v", err)
	}
	if got := probes.Load(); got != 1 {
		t.Fatalf("probes = %d, want 1", got)
	}
}
