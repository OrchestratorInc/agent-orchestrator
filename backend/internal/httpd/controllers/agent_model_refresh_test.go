package controllers_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/httpd"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	agentsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/agent"
)

type pendingModelDiscoverer struct {
	started chan context.Context
	release chan struct{}
}

func (d *pendingModelDiscoverer) Discover(ctx context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelCatalog, error) {
	d.started <- ctx
	select {
	case <-d.release:
		return ports.AgentModelCatalog{AgentID: request.AgentID, Models: []ports.AgentModelInfo{{ID: "provider/model"}}, Source: "cli"}, nil
	case <-ctx.Done():
		return ports.AgentModelCatalog{}, ctx.Err()
	}
}

func (*pendingModelDiscoverer) CatalogFingerprint(context.Context, ports.AgentModelDiscoveryRequest) string {
	return "test-version"
}

func (*pendingModelDiscoverer) Manual(agentID string) ports.AgentModelCatalog {
	return ports.AgentModelCatalog{AgentID: agentID, Models: []ports.AgentModelInfo{}, Source: "manual"}
}

type refreshCatalogCache struct {
	mu      sync.Mutex
	records map[string]ports.CachedAgentModelCatalog
}

func (c *refreshCatalogCache) GetAgentModelCatalog(_ context.Context, agentID, projectID string) (ports.CachedAgentModelCatalog, bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	record, ok := c.records[agentID+"\x00"+projectID]
	return record, ok, nil
}

func (c *refreshCatalogCache) UpsertAgentModelCatalog(_ context.Context, record ports.CachedAgentModelCatalog) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.records == nil {
		c.records = make(map[string]ports.CachedAgentModelCatalog)
	}
	c.records[record.AgentID+"\x00"+record.ProjectID] = record
	return nil
}

func (c *refreshCatalogCache) ListAgentModelCatalogsByAgent(_ context.Context, agentID string) ([]ports.CachedAgentModelCatalog, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var records []ports.CachedAgentModelCatalog
	for _, record := range c.records {
		if record.AgentID == agentID {
			records = append(records, record)
		}
	}
	return records, nil
}

func TestOpenCodeV2HTTPRefreshOutlivesRequestWithoutReturningTimeout(t *testing.T) {
	for _, query := range []string{"", "?catalogOnly=true"} {
		t.Run(query, func(t *testing.T) {
			// The production resolver sees a test-owned version probe, never a
			// developer's installed CLI, credentials, or managed harness directory.
			root := t.TempDir()
			for _, key := range []string{"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "AO_DATA_DIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME"} {
				t.Setenv(key, root)
			}
			binaryName, script := "opencode", "#!/bin/sh\necho 2.0.29\n"
			searchPath := root + string(os.PathListSeparator) + "/usr/bin:/bin"
			if runtime.GOOS == "windows" {
				binaryName, script = "opencode.cmd", "@echo off\r\necho 2.0.29\r\n"
				searchPath = root + string(os.PathListSeparator) + filepath.Join(os.Getenv("SystemRoot"), "System32")
			}
			if err := os.WriteFile(filepath.Join(root, binaryName), []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", searchPath)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			discoverer := &pendingModelDiscoverer{started: make(chan context.Context, 1), release: make(chan struct{})}
			var releaseOnce sync.Once
			release := func() { releaseOnce.Do(func() { close(discoverer.release) }) }
			defer release()
			service := agentsvc.NewWithDeps(agentsvc.Deps{
				Context: ctx, DataDir: root, ModelDiscoveryDir: root,
				Cache: &refreshCatalogCache{}, Discoverer: discoverer,
			})
			logger := slog.New(slog.NewTextHandler(io.Discard, nil))
			const requestTimeout = time.Second
			srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{RequestTimeout: requestTimeout}, logger, nil, httpd.APIDeps{Agents: service}, httpd.ControlDeps{}))
			defer srv.Close()
			body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/agents/opencode-v2/models/refresh"+query, "")
			var pending ports.AgentModelCatalog
			if err := json.Unmarshal(body, &pending); err != nil {
				t.Fatal(err)
			}
			if status != http.StatusOK || pending.RefreshState != "refreshing" || pending.RefreshError != "" {
				t.Fatalf("refresh = %d %s, want a successful pending response", status, body)
			}
			var discoveryCtx context.Context
			select {
			case discoveryCtx = <-discoverer.started:
			case <-time.After(2 * time.Second):
				t.Fatal("the HTTP refresh never started discovery")
			}
			// Migration remains active beyond the router's entire request budget,
			// even though the original response was already delivered successfully.
			select {
			case <-discoveryCtx.Done():
				t.Fatalf("returning the HTTP response canceled discovery: %v", discoveryCtx.Err())
			case <-time.After(requestTimeout + 50*time.Millisecond):
			}
			release()
			var completed ports.AgentModelCatalog
			deadline := time.Now().Add(5 * time.Second)
			for {
				body, status, _ = doRequest(t, srv, http.MethodGet, "/api/v1/agents/opencode-v2/models?catalogOnly=true", "")
				if err := json.Unmarshal(body, &completed); err != nil {
					t.Fatal(err)
				}
				if status != http.StatusOK || completed.RefreshState == "idle" || time.Now().After(deadline) {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
			if status != http.StatusOK || completed.RefreshState != "idle" || len(completed.Models) != 1 || completed.Models[0].ID != "provider/model" {
				t.Fatalf("poll = %d %s, want the completed catalog", status, body)
			}
		})
	}
}
