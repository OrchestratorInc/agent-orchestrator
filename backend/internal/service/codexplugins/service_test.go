package codexplugins

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// fakeCodex stands in for Codex's app-server and records what it was asked to do.
type fakeCodex struct {
	mu        sync.Mutex
	opens     int
	closes    int
	searches  []string
	installed []ports.CodexPluginRef
	removed   []string
	added     []string
	openErr   error
}

func (f *fakeCodex) OpenPlugins(context.Context) (ports.CodexPluginClient, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.openErr != nil {
		return nil, f.openErr
	}
	f.opens++
	return &fakeClient{codex: f}, nil
}

type fakeClient struct{ codex *fakeCodex }

func (c *fakeClient) Installed(context.Context) (ports.CodexPluginCatalog, error) {
	return ports.CodexPluginCatalog{Marketplaces: []ports.CodexMarketplace{
		{Name: "remote", Plugins: []ports.CodexPlugin{
			{ID: "linear@remote", RemoteID: "plugin_linear", Name: "linear", DisplayName: "Linear", Installed: true},
			{ID: "slack@remote", Name: "slack", DisplayName: "Slack"},
		}},
		{Name: "bundled", Path: "/codex/bundled.json", Plugins: []ports.CodexPlugin{
			{ID: "browser@bundled", Name: "browser", DisplayName: "Browser", Installed: true},
		}},
	}, LoadErrors: []string{"/codex/broken.json: bad JSON", "/codex/a.json: repaired since"}}, nil
}

func (c *fakeClient) LocalMarketplaces(context.Context) (ports.CodexPluginCatalog, error) {
	return ports.CodexPluginCatalog{
		Marketplaces: []ports.CodexMarketplace{
			{Name: "openai-curated", Path: "/codex/curated.json", Plugins: []ports.CodexPlugin{{ID: "old@openai-curated"}}},
			{Name: "bundled", DisplayName: "Bundled", Path: "/codex/bundled.json", Plugins: []ports.CodexPlugin{
				{ID: "browser@bundled", Installed: true}, {ID: "docs@bundled"},
			}},
		},
		LoadErrors: []string{"/codex/broken.json: bad JSON"},
	}, nil
}

func (c *fakeClient) Search(_ context.Context, query, cursor string, limit int) (ports.CodexPluginPage, error) {
	c.codex.mu.Lock()
	defer c.codex.mu.Unlock()
	c.codex.searches = append(c.codex.searches, fmt.Sprintf("%s|%s|%d", query, cursor, limit))
	return ports.CodexPluginPage{Plugins: []ports.CodexPlugin{{ID: "github@remote"}}, NextCursor: "next"}, nil
}

func (c *fakeClient) Read(_ context.Context, ref ports.CodexPluginRef) (ports.CodexPluginDetail, error) {
	return ports.CodexPluginDetail{Plugin: ports.CodexPlugin{Name: ref.Name}}, nil
}

func (c *fakeClient) Install(_ context.Context, ref ports.CodexPluginRef) ([]ports.CodexPluginApp, error) {
	c.codex.mu.Lock()
	defer c.codex.mu.Unlock()
	c.codex.installed = append(c.codex.installed, ref)
	return []ports.CodexPluginApp{{Name: "Linear", InstallURL: "https://example.test/linear"}}, nil
}

func (c *fakeClient) Uninstall(_ context.Context, id string) error {
	c.codex.mu.Lock()
	defer c.codex.mu.Unlock()
	c.codex.removed = append(c.codex.removed, id)
	return nil
}

func (c *fakeClient) AddMarketplace(_ context.Context, source, _ string) (ports.CodexMarketplaceAdded, error) {
	c.codex.mu.Lock()
	defer c.codex.mu.Unlock()
	c.codex.added = append(c.codex.added, source)
	return ports.CodexMarketplaceAdded{Name: "team"}, nil
}

func (c *fakeClient) RemoveMarketplace(context.Context, string) error { return nil }

func (c *fakeClient) UpgradeMarketplaces(context.Context, string) (ports.CodexMarketplacesUpgraded, error) {
	return ports.CodexMarketplacesUpgraded{}, nil
}

func (c *fakeClient) Close() error {
	c.codex.mu.Lock()
	defer c.codex.mu.Unlock()
	c.codex.closes++
	return nil
}

func newTestService() (*Service, *fakeCodex) {
	codex := &fakeCodex{}
	return New(codex), codex
}

func TestOverviewListsInstalledPluginsAndLocalMarketplaces(t *testing.T) {
	svc, codex := newTestService()

	overview, err := svc.Overview(context.Background())
	if err != nil {
		t.Fatalf("Overview: %v", err)
	}
	if len(overview.Installed) != 2 || overview.Installed[0].Name != "browser" || overview.Installed[1].Name != "linear" {
		t.Fatalf("installed = %+v, want browser then linear", overview.Installed)
	}
	want := Marketplace{Name: "bundled", DisplayName: "Bundled", Path: "/codex/bundled.json", PluginCount: 2, Installed: 1}
	if len(overview.Marketplaces) != 1 || overview.Marketplaces[0] != want {
		t.Fatalf("marketplaces = %+v, want only %+v", overview.Marketplaces, want)
	}
	if want := []string{"/codex/a.json: repaired since", "/codex/broken.json: bad JSON"}; !slices.Equal(overview.LoadErrors, want) {
		t.Errorf("load errors = %v, want %v", overview.LoadErrors, want)
	}
	if codex.opens != 1 || codex.closes != 1 {
		t.Errorf("opened %d app-servers, closed %d, want 1 each", codex.opens, codex.closes)
	}
}

func TestSearchAsksCodexForOnePage(t *testing.T) {
	svc, codex := newTestService()

	page, err := svc.Search(context.Background(), " git ", "", 0)
	if err != nil || len(page.Plugins) != 1 || page.NextCursor != "next" {
		t.Fatalf("Search = %+v, %v", page, err)
	}
	if _, err := svc.Search(context.Background(), "git", page.NextCursor, 5000); err != nil {
		t.Fatalf("Search next page: %v", err)
	}
	if blank, err := svc.Search(context.Background(), "  ", "", 0); err != nil || len(blank.Plugins) != 0 {
		t.Fatalf("blank search = %+v, %v", blank, err)
	}
	if want := []string{"git||10", "git|next|50"}; !slices.Equal(codex.searches, want) {
		t.Fatalf("searches = %v, want %v", codex.searches, want)
	}
}

func TestInstallNamesThePluginAndItsMarketplace(t *testing.T) {
	svc, codex := newTestService()

	apps, err := svc.Install(context.Background(), PluginRef{ID: "docs@bundled", MarketplacePath: "/codex/bundled.json"})
	if err != nil {
		t.Fatalf("Install: %v", err)
	}
	if len(apps) != 1 || apps[0].Name != "Linear" {
		t.Errorf("apps = %+v", apps)
	}
	if _, err := svc.Install(context.Background(), PluginRef{ID: "atlas@remote", RemoteID: "plugin_atlas"}); err != nil {
		t.Fatalf("Install remote: %v", err)
	}
	want := []ports.CodexPluginRef{
		{Name: "docs", MarketplaceName: "bundled", MarketplacePath: "/codex/bundled.json"},
		{Name: "atlas", MarketplaceName: "remote", RemoteID: "plugin_atlas"},
	}
	if !slices.Equal(codex.installed, want) {
		t.Fatalf("installed = %+v, want %+v", codex.installed, want)
	}
}

// Codex uninstalls a remote plugin by its remote ID; given name@marketplace it
// answers success and leaves the plugin installed.
func TestUninstallUsesTheRemoteIDForOpenAIsCatalog(t *testing.T) {
	svc, codex := newTestService()

	if err := svc.Uninstall(context.Background(), PluginRef{ID: "linear@remote", RemoteID: "plugin_linear"}); err != nil {
		t.Fatalf("Uninstall remote: %v", err)
	}
	if err := svc.Uninstall(context.Background(), PluginRef{ID: "browser@bundled", MarketplacePath: "/codex/bundled.json"}); err != nil {
		t.Fatalf("Uninstall local: %v", err)
	}
	if want := []string{"plugin_linear", "browser@bundled"}; !slices.Equal(codex.removed, want) {
		t.Fatalf("removed = %v, want %v", codex.removed, want)
	}
}

func TestRequestsMissingWhatTheyNeedAreRefused(t *testing.T) {
	svc, codex := newTestService()

	for _, id := range []string{" ", "linear", "@remote", "linear@"} {
		if _, err := svc.Install(context.Background(), PluginRef{ID: id}); !errors.Is(err, ErrInvalid) {
			t.Errorf("install %q: err = %v, want ErrInvalid", id, err)
		}
		if err := svc.Uninstall(context.Background(), PluginRef{ID: id}); !errors.Is(err, ErrInvalid) {
			t.Errorf("uninstall %q: err = %v, want ErrInvalid", id, err)
		}
	}
	if _, err := svc.AddMarketplace(context.Background(), "  ", ""); !errors.Is(err, ErrInvalid) {
		t.Errorf("blank source: err = %v, want ErrInvalid", err)
	}
	if err := svc.RemoveMarketplace(context.Background(), ""); !errors.Is(err, ErrInvalid) {
		t.Errorf("blank marketplace: err = %v, want ErrInvalid", err)
	}
	if len(codex.installed)+len(codex.removed)+len(codex.added) != 0 {
		t.Fatal("Codex was asked to change something for a refused request")
	}
}

func TestAddMarketplaceTrimsTheSource(t *testing.T) {
	svc, codex := newTestService()

	added, err := svc.AddMarketplace(context.Background(), "  acme/plugins ", "main")
	if err != nil {
		t.Fatalf("AddMarketplace: %v", err)
	}
	if added.Name != "team" || len(codex.added) != 1 || codex.added[0] != "acme/plugins" {
		t.Fatalf("added = %+v, sources %v", added, codex.added)
	}
}

func TestCodexThatCannotStartIsReported(t *testing.T) {
	svc, codex := newTestService()
	codex.openErr = errors.New("codex not installed")

	if _, err := svc.Overview(context.Background()); err == nil {
		t.Fatal("Overview succeeded without Codex")
	}
}
