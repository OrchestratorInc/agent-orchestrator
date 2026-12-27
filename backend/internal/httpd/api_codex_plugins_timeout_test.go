package httpd

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/config"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/codexplugins"
)

// noDeadline marks a request that reached the service with no deadline at all.
const noDeadline time.Duration = -1

// timeoutProbePlugins reports how long each request had left when it reached
// the service, or noDeadline.
type timeoutProbePlugins struct{ budget chan time.Duration }

func (p *timeoutProbePlugins) record(ctx context.Context) {
	deadline, ok := ctx.Deadline()
	if !ok {
		p.budget <- noDeadline
		return
	}
	p.budget <- time.Until(deadline)
}

func (p *timeoutProbePlugins) Overview(ctx context.Context, _ bool) (codexplugins.Overview, error) {
	p.record(ctx)
	return codexplugins.Overview{}, nil
}

func (p *timeoutProbePlugins) Search(ctx context.Context, _, _ string, _ int) (codexplugins.SearchResult, error) {
	p.record(ctx)
	return codexplugins.SearchResult{}, nil
}

func (p *timeoutProbePlugins) Detail(ctx context.Context, _ string) (ports.CodexPluginDetail, error) {
	p.record(ctx)
	return ports.CodexPluginDetail{}, nil
}

func (p *timeoutProbePlugins) Install(ctx context.Context, _ string) ([]ports.CodexPluginApp, error) {
	p.record(ctx)
	return nil, nil
}

func (p *timeoutProbePlugins) Uninstall(ctx context.Context, _ string) error {
	p.record(ctx)
	return nil
}

func (p *timeoutProbePlugins) AddMarketplace(ctx context.Context, _, _ string) (ports.CodexMarketplaceAdded, error) {
	p.record(ctx)
	return ports.CodexMarketplaceAdded{}, nil
}

func (p *timeoutProbePlugins) RemoveMarketplace(ctx context.Context, _ string) error {
	p.record(ctx)
	return nil
}

func (p *timeoutProbePlugins) UpgradeMarketplaces(ctx context.Context, _ string) (ports.CodexMarketplacesUpgraded, error) {
	p.record(ctx)
	return ports.CodexMarketplacesUpgraded{}, nil
}

// Codex reads OpenAI's whole catalog before an install and clones a Git
// repository to add a marketplace. The ordinary REST deadline would cancel
// both halfway, so the plugin routes get the service's own budget.
func TestCodexPluginRoutesOutlastTheRESTBudget(t *testing.T) {
	const restBudget = 250 * time.Millisecond
	svc := &timeoutProbePlugins{budget: make(chan time.Duration, 1)}
	router := NewRouterWithControl(config.Config{RequestTimeout: restBudget}, discardLogger(), nil, APIDeps{CodexPlugins: svc}, ControlDeps{})
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/v1/agents/codex/plugins", ""},
		{http.MethodGet, "/api/v1/agents/codex/plugins/search?q=linear", ""},
		{http.MethodPost, "/api/v1/agents/codex/plugins/install", `{"id":"linear@openai-curated-remote"}`},
		{http.MethodPost, "/api/v1/agents/codex/plugins/uninstall", `{"id":"linear@openai-curated-remote"}`},
		{http.MethodPost, "/api/v1/agents/codex/marketplaces", `{"source":"acme/plugins"}`},
		{http.MethodPost, "/api/v1/agents/codex/marketplaces/upgrade", `{}`},
	} {
		req := httptest.NewRequest(tc.method, tc.path, bytes.NewBufferString(tc.body))
		req.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		router.ServeHTTP(response, req)
		select {
		case budget := <-svc.budget:
			// A route with no deadline could hang on a stuck app-server forever.
			if budget == noDeadline {
				t.Fatalf("%s reached the service with no deadline, want about %s", tc.path, codexplugins.RequestBudget)
			}
			if budget < codexplugins.RequestBudget-time.Second || budget > codexplugins.RequestBudget {
				t.Fatalf("%s budget = %s, want about %s", tc.path, budget, codexplugins.RequestBudget)
			}
		case <-time.After(time.Second):
			t.Fatalf("%s never reached the service: status=%d body=%s", tc.path, response.Code, response.Body.String())
		}
	}
}
