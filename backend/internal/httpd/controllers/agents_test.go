package controllers_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	agentsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/agent"
)

type fakeAgentCatalog struct {
	inventory       agentsvc.Inventory
	refreshed       agentsvc.Inventory
	probed          agentsvc.ProbeResult
	err             error
	listCalls       int
	refreshCalls    int
	probeCalls      int
	probeAgent      string
	models          ports.AgentModelCatalog
	modelCalls      int
	catalogCalls    int
	modelAgent      string
	modelProject    string
	modelRefresh    bool
	revalidateCalls int
	readiness       agentsvc.Readiness
	readinessCalls  int
	ensureCalls     int
	ensureAgentIDs  []string
	ensurePurpose   domain.AgentReadinessPurpose
}

func (f *fakeAgentCatalog) CachedReadiness(context.Context) (agentsvc.Readiness, error) {
	f.readinessCalls++
	return f.readiness, f.err
}

func (f *fakeAgentCatalog) EnsureReadiness(_ context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose) (agentsvc.Readiness, error) {
	f.ensureCalls++
	f.ensureAgentIDs = append([]string(nil), agentIDs...)
	f.ensurePurpose = purpose
	return f.readiness, f.err
}

func (f *fakeAgentCatalog) List(context.Context) (agentsvc.Inventory, error) {
	f.listCalls++
	return f.inventory, f.err
}

func (f *fakeAgentCatalog) Refresh(context.Context) (agentsvc.Inventory, error) {
	f.refreshCalls++
	if f.refreshed.Supported != nil {
		return f.refreshed, f.err
	}
	return f.inventory, f.err
}

func (f *fakeAgentCatalog) Probe(_ context.Context, agentID string) (agentsvc.ProbeResult, error) {
	f.probeCalls++
	f.probeAgent = agentID
	return f.probed, f.err
}

func (f *fakeAgentCatalog) Models(_ context.Context, agentID, projectID string, refresh bool) (ports.AgentModelCatalog, error) {
	f.modelCalls++
	f.modelAgent = agentID
	f.modelProject = projectID
	f.modelRefresh = refresh
	return f.models, f.err
}

func (f *fakeAgentCatalog) ModelCatalog(_ context.Context, agentID, projectID string, refresh bool) (ports.AgentModelCatalog, error) {
	f.catalogCalls++
	f.modelAgent = agentID
	f.modelProject = projectID
	f.modelRefresh = refresh
	return f.models, f.err
}

func (f *fakeAgentCatalog) RevalidateModels(_ context.Context, agentID, projectID string) (ports.AgentModelCatalog, error) {
	f.revalidateCalls++
	f.modelAgent = agentID
	f.modelProject = projectID
	return f.models, f.err
}

func (f *fakeAgentCatalog) RefreshModels(ctx context.Context, agentID, projectID string, catalogOnly, revalidate bool) (ports.AgentModelCatalog, error) {
	if catalogOnly {
		return f.ModelCatalog(ctx, agentID, projectID, true)
	}
	if revalidate {
		return f.RevalidateModels(ctx, agentID, projectID)
	}
	return f.Models(ctx, agentID, projectID, true)
}

func TestListAgents(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	catalog := &fakeAgentCatalog{inventory: agentsvc.Inventory{
		Supported:  []agentsvc.Info{{ID: "claude-code", Label: "Claude Code"}, {ID: "codex", Label: "Codex"}},
		Installed:  []agentsvc.Info{{ID: "codex", Label: "Codex"}},
		Authorized: []agentsvc.Info{{ID: "codex", Label: "Codex"}},
	}}
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Agents: catalog,
	}, httpd.ControlDeps{}))
	defer srv.Close()

	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/agents", "")
	if status != http.StatusOK {
		t.Fatalf("GET /agents = %d, body=%s", status, body)
	}
	for _, want := range []string{`"supported"`, `"installed"`, `"authorized"`, `"id":"codex"`} {
		if !strings.Contains(string(body), want) {
			t.Fatalf("body missing %s: %s", want, body)
		}
	}
	if strings.Contains(string(body), `"counts"`) {
		t.Fatalf("body includes removed counts field: %s", body)
	}
	if catalog.listCalls != 1 || catalog.refreshCalls != 0 {
		t.Fatalf("calls: list=%d refresh=%d, want list=1 refresh=0", catalog.listCalls, catalog.refreshCalls)
	}
}

func TestGetAgentReadinessUsesCachedSnapshot(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	catalog := &fakeAgentCatalog{readiness: agentsvc.Readiness{Agents: []domain.AgentReadinessSnapshot{{
		ID: "codex", Label: "Codex",
		Installation:       domain.AgentInstallationObservation{State: domain.AgentInstallationInstalled, Freshness: domain.AgentReadinessFresh, ReasonCode: domain.AgentReadinessReasonInstalled, Reason: "Codex is installed."},
		Authentication:     domain.AgentAuthenticationObservation{State: domain.AgentAuthenticationAuthorized, Freshness: domain.AgentReadinessFresh, ReasonCode: domain.AgentReadinessReasonAuthorized, Reason: "Codex appears signed in."},
		EffectiveReadiness: domain.AgentReadinessReady,
	}}}}
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Agents: catalog}, httpd.ControlDeps{}))
	defer srv.Close()

	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/agents/readiness", "")
	if status != http.StatusOK {
		t.Fatalf("GET /agents/readiness = %d, body=%s", status, body)
	}
	for _, want := range []string{`"agents"`, `"state":"installed"`, `"state":"authorized"`, `"effectiveReadiness":"ready"`} {
		if !strings.Contains(string(body), want) {
			t.Fatalf("body missing %s: %s", want, body)
		}
	}
	if catalog.readinessCalls != 1 || catalog.ensureCalls != 0 {
		t.Fatalf("calls: cached=%d ensure=%d", catalog.readinessCalls, catalog.ensureCalls)
	}
}

func TestEnsureAgentReadinessDecodesBatchAndPurpose(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	catalog := &fakeAgentCatalog{readiness: agentsvc.Readiness{Agents: []domain.AgentReadinessSnapshot{}}}
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Agents: catalog}, httpd.ControlDeps{}))
	defer srv.Close()

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/agents/readiness/ensure", `{"agentIds":["codex","codex"],"purpose":"launch"}`)
	if status != http.StatusOK {
		t.Fatalf("POST /agents/readiness/ensure = %d, body=%s", status, body)
	}
	if catalog.ensureCalls != 1 || catalog.ensurePurpose != domain.AgentReadinessPurposeLaunch || len(catalog.ensureAgentIDs) != 2 {
		t.Fatalf("ensure call = count %d ids %#v purpose %q", catalog.ensureCalls, catalog.ensureAgentIDs, catalog.ensurePurpose)
	}
}

func TestEnsureAgentReadinessRejectsInvalidJSON(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	catalog := &fakeAgentCatalog{}
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Agents: catalog}, httpd.ControlDeps{}))
	defer srv.Close()

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/agents/readiness/ensure", `{`)
	if status != http.StatusBadRequest || !strings.Contains(string(body), `"code":"INVALID_JSON"`) {
		t.Fatalf("invalid ensure = %d, body=%s", status, body)
	}
	if !strings.Contains(string(body), `"requestId":"`) {
		t.Fatalf("error envelope missing request id: %s", body)
	}
}

func TestEnsureAgentReadinessReturnsTypedValidationEnvelopes(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Agents: agentsvc.NewWithAgents(nil),
	}, httpd.ControlDeps{}))
	defer srv.Close()

	for _, test := range []struct {
		name string
		body string
		code string
	}{
		{name: "unknown agent", body: `{"agentIds":["missing"],"purpose":"display"}`, code: "UNKNOWN_AGENT_ID"},
		{name: "invalid purpose", body: `{"purpose":"force"}`, code: "INVALID_READINESS_PURPOSE"},
	} {
		t.Run(test.name, func(t *testing.T) {
			body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/agents/readiness/ensure", test.body)
			if status != http.StatusBadRequest || !strings.Contains(string(body), `"code":"`+test.code+`"`) {
				t.Fatalf("ensure validation = %d, body=%s", status, body)
			}
			if !strings.Contains(string(body), `"requestId":"`) {
				t.Fatalf("error envelope missing request id: %s", body)
			}
		})
	}
}

func TestRefreshAgents(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	catalog := &fakeAgentCatalog{
		inventory: agentsvc.Inventory{Supported: []agentsvc.Info{{ID: "codex", Label: "Codex"}}},
		refreshed: agentsvc.Inventory{
			Supported:  []agentsvc.Info{{ID: "codex", Label: "Codex"}},
			Installed:  []agentsvc.Info{{ID: "codex", Label: "Codex"}},
			Authorized: []agentsvc.Info{{ID: "codex", Label: "Codex"}},
		},
	}
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Agents: catalog,
	}, httpd.ControlDeps{}))
	defer srv.Close()

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/agents/refresh", "")
	if status != http.StatusOK {
		t.Fatalf("POST /agents/refresh = %d, body=%s", status, body)
	}
	for _, want := range []string{`"supported"`, `"installed"`, `"authorized"`, `"id":"codex"`} {
		if !strings.Contains(string(body), want) {
			t.Fatalf("body missing %s: %s", want, body)
		}
	}
	if catalog.listCalls != 0 || catalog.refreshCalls != 1 {
		t.Fatalf("calls: list=%d refresh=%d, want list=0 refresh=1", catalog.listCalls, catalog.refreshCalls)
	}
}

func TestProbeAgent(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	catalog := &fakeAgentCatalog{
		probed: agentsvc.ProbeResult{
			Agent:     agentsvc.Info{ID: "codex", Label: "Codex", AuthStatus: "authorized"},
			Supported: true,
			Installed: true,
		},
	}
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Agents: catalog,
	}, httpd.ControlDeps{}))
	defer srv.Close()

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/agents/codex/probe", "")
	if status != http.StatusOK {
		t.Fatalf("POST /agents/codex/probe = %d, body=%s", status, body)
	}
	for _, want := range []string{`"supported":true`, `"installed":true`, `"id":"codex"`, `"authStatus":"authorized"`} {
		if !strings.Contains(string(body), want) {
			t.Fatalf("body missing %s: %s", want, body)
		}
	}
	if catalog.probeCalls != 1 || catalog.probeAgent != "codex" {
		t.Fatalf("probe calls=%d agent=%q, want one codex probe", catalog.probeCalls, catalog.probeAgent)
	}
}

func TestGetAndRefreshAgentModels(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	for _, tc := range []struct {
		name            string
		method          string
		path            string
		wantRefresh     bool
		wantRevalidate  bool
		wantCatalogOnly bool
	}{
		{name: "refresh browsing catalog", method: http.MethodPost, path: "/api/v1/agents/codex/models/refresh?projectId=proj-1&catalogOnly=true", wantCatalogOnly: true, wantRefresh: true},
		{name: "catalog only", method: http.MethodGet, path: "/api/v1/agents/codex/models?projectId=proj-1&catalogOnly=true", wantCatalogOnly: true},
		{name: "cached", method: http.MethodGet, path: "/api/v1/agents/codex/models?projectId=proj-1"},
		{name: "refresh", method: http.MethodPost, path: "/api/v1/agents/codex/models/refresh?projectId=proj-1", wantRefresh: true},
		{name: "revalidate", method: http.MethodPost, path: "/api/v1/agents/codex/models/refresh?projectId=proj-1&revalidate=true", wantRevalidate: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			lastSuccess := time.Date(2026, 9, 7, 8, 0, 0, 0, time.UTC)
			retryAt := lastSuccess.Add(time.Minute)
			catalog := &fakeAgentCatalog{models: ports.AgentModelCatalog{
				AgentID:          "codex",
				SelectionMode:    ports.ModelSelectionCatalog,
				Models:           []ports.AgentModelInfo{{ID: "gpt-5.6-sol", Label: "GPT-5.6 Sol"}},
				CustomModelEntry: ports.CustomModelEntryDirect,
				AllowCustom:      true,
				Source:           "official-catalog",
				Metadata:         map[string]string{"scope": "project"},
				InputFingerprint: "fingerprint-v2",
				LastSuccessAt:    &lastSuccess,
				RefreshState:     "error",
				RefreshError:     "temporary failure",
				RetryAt:          &retryAt,
			}}
			srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Agents: catalog}, httpd.ControlDeps{}))
			defer srv.Close()

			body, status, _ := doRequest(t, srv, tc.method, tc.path, "")
			if status != http.StatusOK {
				t.Fatalf("%s %s = %d, body=%s", tc.method, tc.path, status, body)
			}
			for _, want := range []string{`"agentId":"codex"`, `"selectionMode":"catalog"`, `"customModelEntry":"direct"`, `"allowCustom":true`, `"id":"gpt-5.6-sol"`, `"metadata":{"scope":"project"}`, `"inputFingerprint":"fingerprint-v2"`, `"lastSuccessAt":"2026-09-07T08:00:00Z"`, `"refreshState":"error"`, `"refreshError":"temporary failure"`, `"retryAt":"2026-09-07T08:01:00Z"`} {
				if !strings.Contains(string(body), want) {
					t.Fatalf("body missing %s: %s", want, body)
				}
			}
			wantModelCalls := 1
			if tc.wantRevalidate || tc.wantCatalogOnly {
				wantModelCalls = 0
			}
			if catalog.catalogCalls != btoi(tc.wantCatalogOnly) || catalog.modelCalls != wantModelCalls || catalog.revalidateCalls != btoi(tc.wantRevalidate) || catalog.modelAgent != "codex" || catalog.modelProject != "proj-1" || catalog.modelRefresh != tc.wantRefresh {
				t.Fatalf("model call = count:%d revalidate:%d agent:%q project:%q refresh:%v", catalog.modelCalls, catalog.revalidateCalls, catalog.modelAgent, catalog.modelProject, catalog.modelRefresh)
			}
		})
	}
}

func TestRefreshAgentModelsWithoutCatalogReturnsNotImplemented(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{}, httpd.ControlDeps{}))
	defer srv.Close()

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/agents/codex/models/refresh", "")
	if status != http.StatusNotImplemented {
		t.Fatalf("POST refresh without catalog = %d, body=%s", status, body)
	}
	if !strings.Contains(string(body), `"error"`) {
		t.Fatalf("body = %s, want API error envelope", body)
	}
}

func btoi(value bool) int {
	if value {
		return 1
	}
	return 0
}

// This credential-free fixture models a native provider cache the size of a
// real one (~10,000 models), of which ACP session/new offers a few hundred.
func TestOpenCodePickerPayloadKeepsRunnableModels(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	usedAt := time.Date(2026, 10, 18, 1, 0, 0, 0, time.UTC)
	newCatalog := func(agentID string, runnable int) ports.AgentModelCatalog {
		catalog := ports.AgentModelCatalog{AgentID: agentID, Providers: []string{"provider-0"}, BinaryVersion: "fixture-version", InputFingerprint: "fixture-fingerprint", Models: []ports.AgentModelInfo{}, Metadata: map[string]string{"source": "fixture"}}
		for i := 0; i < 10000; i++ {
			id := fmt.Sprintf("provider-%d/model-%d", i%100, i)
			catalog.Models = append(catalog.Models, ports.AgentModelInfo{ID: id, Label: fmt.Sprintf("Model %d", i), Provider: fmt.Sprintf("provider-%d", i%100), ContextWindow: 200000, Inputs: []string{"text", "image"}, Efforts: []string{"low", "high"}, DefaultEffort: "low", SupportsFast: true, LastUsedAt: &usedAt, IsDefault: i == 0})
			if i < runnable {
				catalog.RunnableModels = append(catalog.RunnableModels, id)
			}
		}
		return catalog
	}
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	defer client.CloseIdleConnections()
	for _, tc := range []struct {
		name, agentID, query   string
		runnable               int
		browsing, withoutUsage bool
		wantModels             int
	}{
		{name: "picker", agentID: "opencode", runnable: 200, wantModels: 200},
		{name: "picker v2", agentID: "opencode-v2", runnable: 200, wantModels: 200},
		{name: "refresh", agentID: "opencode", query: "/refresh", runnable: 200, wantModels: 200},
		{name: "settings", agentID: "opencode", query: "?catalogOnly=true", runnable: 200, browsing: true, wantModels: 10000},
		// A picker with nothing to show paints from this before recency arrives.
		{name: "first paint", agentID: "opencode-v2", query: "?catalogOnly=true&runnableOnly=true", runnable: 200, withoutUsage: true, wantModels: 200},
		// A credential-scoped catalog names no runnable models, so every model stays.
		{name: "credential scope", agentID: "opencode", wantModels: 10000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			catalog := newCatalog(tc.agentID, tc.runnable)
			service := &fakeAgentCatalog{models: catalog}
			srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Agents: service}, httpd.ControlDeps{}))
			defer srv.Close()
			original, err := json.Marshal(catalog)
			if err != nil {
				t.Fatal(err)
			}
			method := http.MethodGet
			if tc.query == "/refresh" {
				method = http.MethodPost
			}
			req, err := http.NewRequest(method, srv.URL+"/api/v1/agents/"+tc.agentID+"/models"+tc.query, nil)
			if err != nil {
				t.Fatal(err)
			}
			res, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			raw, err := io.ReadAll(res.Body)
			if err != nil {
				t.Fatal(err)
			}
			if res.StatusCode != http.StatusOK {
				t.Fatalf("status: %d", res.StatusCode)
			}
			var got ports.AgentModelCatalog
			if err := json.Unmarshal(raw, &got); err != nil {
				t.Fatal(err)
			}
			if len(got.Models) != tc.wantModels {
				t.Fatalf("models: got %d want %d", len(got.Models), tc.wantModels)
			}
			for i, model := range got.Models {
				want := catalog.Models[i]
				if !tc.browsing {
					want.ContextWindow = 0
					want.Inputs = nil
				}
				if !reflect.DeepEqual(model, want) {
					t.Fatalf("model %d changed: %#v want %#v", i, model, want)
				}
			}
			if !got.Models[0].IsDefault {
				t.Fatal("default model dropped")
			}
			if !reflect.DeepEqual(got.RunnableModels, catalog.RunnableModels) {
				t.Fatal("runnable options changed")
			}
			if !tc.browsing && (got.Metadata != nil || got.Providers != nil || got.BinaryVersion != "" || got.InputFingerprint != "") {
				t.Fatal("picker received unused discovery metadata")
			}
			if !tc.browsing && len(raw) >= len(original) {
				t.Fatal("picker JSON did not shrink")
			}
			if tc.runnable > 0 && !tc.browsing && len(raw) >= 100*1024 {
				t.Fatalf("picker JSON is %d bytes, want under 100 KB", len(raw))
			}
			if catalog.Models[0].ContextWindow != 200000 || len(catalog.Models[0].Inputs) != 2 || len(catalog.Models) != 10000 {
				t.Fatal("shared catalog mutated")
			}
			if tc.withoutUsage && (service.modelCalls != 0 || service.catalogCalls != 1) {
				t.Fatalf("first paint read session-history recency: Models=%d ModelCatalog=%d", service.modelCalls, service.catalogCalls)
			}
			t.Logf("10000-model fixture, %d runnable: before JSON=%d after JSON=%d", tc.runnable, len(original), len(raw))
		})
	}
}
