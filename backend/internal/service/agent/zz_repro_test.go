package agent

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type reproSink struct {
	mu  sync.Mutex
	got map[string][]string
}

func (s *reproSink) Emit(_ context.Context, e ports.TelemetryEvent) {
	s.mu.Lock()
	defer s.mu.Unlock()
	k := fmt.Sprint(e.Payload["error_code"])
	s.got[k] = append(s.got[k], fmt.Sprint(e.Payload["harness"]))
}
func (s *reproSink) Close(context.Context) error { return nil }

func TestZZRepro(t *testing.T) {
	if os.Getenv("REPRO") == "" {
		t.Skip()
	}
	sink := &reproSink{got: map[string][]string{}}
	defer failuretelemetry.Install(sink, nil)()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c := newReadinessCoordinator(readinessCoordinatorConfig{Agents: agentregistry.Harnessed(), Factory: agentregistry.Harnessed, Context: ctx})
	start := time.Now()
	if os.Getenv("REPRO") == "find" {
		w, stop := context.WithTimeout(ctx, startupBinaryProbeTimeout)
		_, p := c.FindInstalled(w, domain.AgentReadinessPurposeLaunch)
		stop()
		fmt.Printf("RESULT startup presence=%d (1 found 2 missing 3 unconfirmed) after %v\n", p, time.Since(start).Round(time.Millisecond))
		time.Sleep(4 * time.Second)
	} else {
		_, _ = c.ensureMode(ctx, nil, domain.AgentReadinessPurposeDisplay, readinessInvalidateInstallation, true)
	}
	fmt.Printf("RESULT pass took %v\n", time.Since(start).Round(time.Millisecond))
	states := map[string]int{}
	for _, s := range c.Snapshot() {
		states[string(s.Installation.State)+"/"+s.Installation.ReasonCode]++
		if s.ID == "claude-code" || s.ID == "codewhale" || s.ID == "vibe" {
			fmt.Printf("RESULT %s %s %s\n", s.ID, s.Installation.State, s.Installation.ReasonCode)
		}
	}
	fmt.Println("RESULT states", states)
	sink.mu.Lock()
	defer sink.mu.Unlock()
	for k, v := range sink.got {
		sort.Strings(v)
		fmt.Printf("RESULT telemetry %s n=%d %s\n", k, len(v), strings.Join(v, ","))
	}
}
