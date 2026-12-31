package main

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/modelcatalog"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func main() {
	t := time.Now()
	c, err := modelcatalog.Discoverer{}.Discover(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "agy", Binary: os.Args[2], WorkingDir: os.TempDir()})
	fmt.Printf("%s: %.1fs models=%d code=%s err=%v\n", os.Args[1], time.Since(t).Seconds(), len(c.Models), failuretelemetry.ErrorCode(err), err)
}
