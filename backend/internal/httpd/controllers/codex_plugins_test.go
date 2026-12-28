package controllers_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/codexplugins"
)

// stubCodexPlugins answers every call with the same error, or with fixed data.
type stubCodexPlugins struct {
	err       error
	query     string
	limit     int
	cursor    string
	installed codexplugins.PluginRef
}

func (s *stubCodexPlugins) Overview(context.Context) (codexplugins.Overview, error) {
	if s.err != nil {
		return codexplugins.Overview{}, s.err
	}
	return codexplugins.Overview{
		Installed:    []ports.CodexPlugin{{ID: "linear@remote", Name: "linear", DisplayName: "Linear", Installed: true}},
		Marketplaces: []codexplugins.Marketplace{{Name: "remote", DisplayName: "OpenAI", PluginCount: 3, Installed: 1}},
	}, nil
}

func (s *stubCodexPlugins) Search(_ context.Context, query, cursor string, limit int) (ports.CodexPluginPage, error) {
	s.query, s.cursor, s.limit = query, cursor, limit
	return ports.CodexPluginPage{NextCursor: "page3"}, s.err
}

func (s *stubCodexPlugins) Detail(context.Context, codexplugins.PluginRef) (ports.CodexPluginDetail, error) {
	return ports.CodexPluginDetail{}, s.err
}

func (s *stubCodexPlugins) Install(_ context.Context, plugin codexplugins.PluginRef) ([]ports.CodexPluginApp, error) {
	s.installed = plugin
	if s.err != nil {
		return nil, s.err
	}
	return []ports.CodexPluginApp{{Name: "Linear", InstallURL: "https://example.test/linear"}}, nil
}

func (s *stubCodexPlugins) Uninstall(context.Context, codexplugins.PluginRef) error { return s.err }

func (s *stubCodexPlugins) AddMarketplace(context.Context, string, string) (ports.CodexMarketplaceAdded, error) {
	return ports.CodexMarketplaceAdded{}, s.err
}

func (s *stubCodexPlugins) RemoveMarketplace(context.Context, string) error { return s.err }

func (s *stubCodexPlugins) UpgradeMarketplaces(context.Context, string) (ports.CodexMarketplacesUpgraded, error) {
	return ports.CodexMarketplacesUpgraded{}, s.err
}

func codexPluginsRequest(t *testing.T, svc controllers.CodexPluginsService, method, path, body string) (int, []byte) {
	t.Helper()
	r := chi.NewRouter()
	(&controllers.CodexPluginsController{Svc: svc}).Register(r)
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec.Code, rec.Body.Bytes()
}

func TestCodexPluginsOverviewListsInstalledAndMarketplaces(t *testing.T) {
	status, body := codexPluginsRequest(t, &stubCodexPlugins{}, http.MethodGet, "/agents/codex/plugins", "")
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s)", status, body)
	}
	var got controllers.CodexPluginsOverviewResponse
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Installed) != 1 || got.Installed[0].ID != "linear@remote" {
		t.Errorf("installed = %+v", got.Installed)
	}
	if len(got.Marketplaces) != 1 || got.Marketplaces[0].PluginCount != 3 {
		t.Errorf("marketplaces = %+v", got.Marketplaces)
	}
}

func TestCodexPluginSearchPassesTheQuery(t *testing.T) {
	svc := &stubCodexPlugins{}
	status, body := codexPluginsRequest(t, svc, http.MethodGet, "/agents/codex/plugins/search?q=issue+tracker&limit=20&cursor=page2", "")
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s)", status, body)
	}
	if svc.query != "issue tracker" || svc.limit != 20 || svc.cursor != "page2" {
		t.Errorf("service got query %q limit %d cursor %q", svc.query, svc.limit, svc.cursor)
	}
	var got controllers.CodexPluginSearchResponse
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Plugins == nil {
		t.Error("plugins is null; an empty page must encode as []")
	}
	if got.NextCursor != "page3" {
		t.Errorf("nextCursor = %q", got.NextCursor)
	}
}

func TestCodexPluginInstallNamesAppsNeedingSignIn(t *testing.T) {
	svc := &stubCodexPlugins{}
	status, body := codexPluginsRequest(t, svc, http.MethodPost, "/agents/codex/plugins/install", `{"id":"linear@remote","remoteId":"plugin_linear"}`)
	if status != http.StatusOK {
		t.Fatalf("status = %d (%s)", status, body)
	}
	if svc.installed != (codexplugins.PluginRef{ID: "linear@remote", RemoteID: "plugin_linear"}) {
		t.Errorf("installed %+v", svc.installed)
	}
	var got controllers.CodexPluginInstallResponse
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.AppsNeedingAuth) != 1 || got.AppsNeedingAuth[0].Name != "Linear" {
		t.Errorf("apps = %+v", got.AppsNeedingAuth)
	}
}

func TestCodexPluginRoutesMapErrors(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
		code   string
	}{
		{"invalid", errors.Join(codexplugins.ErrInvalid, errors.New("a plugin id is required")), http.StatusBadRequest, "CODEX_PLUGIN_INVALID"},
		{"refused", errors.Errorf("plugin/install: %w", &ports.CodexPluginRefusal{Message: "plugin is not available"}), http.StatusConflict, "CODEX_PLUGIN_REFUSED"},
		{"codex down", errors.New("codex app-server: executable not found"), http.StatusServiceUnavailable, "CODEX_PLUGINS_UNAVAILABLE"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, body := codexPluginsRequest(t, &stubCodexPlugins{err: tc.err}, http.MethodPost,
				"/agents/codex/plugins/install", `{"id":"linear@remote"}`)
			if status != tc.status {
				t.Fatalf("status = %d, want %d (%s)", status, tc.status, body)
			}
			var envelope struct {
				Code    string `json:"code"`
				Message string `json:"message"`
			}
			_ = json.Unmarshal(body, &envelope)
			if envelope.Code != tc.code {
				t.Errorf("code = %q, want %q", envelope.Code, tc.code)
			}
			if tc.code == "CODEX_PLUGIN_REFUSED" && envelope.Message != "plugin is not available" {
				t.Errorf("message = %q, want Codex's own words", envelope.Message)
			}
		})
	}
}

func TestCodexPluginRoutesAreNotImplementedWithoutAService(t *testing.T) {
	status, _ := codexPluginsRequest(t, nil, http.MethodGet, "/agents/codex/plugins", "")
	if status != http.StatusNotImplemented {
		t.Errorf("status = %d, want 501", status)
	}
}
