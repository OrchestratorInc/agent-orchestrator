package codexplugins

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// fakeCodex stands in for Codex's app-server: it serves one catalog and
// records what it was asked to do.
type fakeCodex struct {
	mu        sync.Mutex
	catalog   ports.CodexPluginCatalog
	lists     int
	refetched bool
	opens     int
	closes    int
	installed []ports.CodexPluginRef
	removed   []string
	added     []string
	openErr   error
	// listing, when set, is told a List has started, which then waits for
	// release.
	listing chan struct{}
	release chan struct{}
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

func (c *fakeClient) List(_ context.Context, refetch bool) (ports.CodexPluginCatalog, error) {
	c.codex.mu.Lock()
	listing, release := c.codex.listing, c.codex.release
	c.codex.listing = nil
	c.codex.mu.Unlock()
	if listing != nil {
		close(listing)
		<-release
	}
	c.codex.mu.Lock()
	defer c.codex.mu.Unlock()
	c.codex.lists++
	c.codex.refetched = c.codex.refetched || refetch
	return c.codex.catalog, nil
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

func testCatalog() ports.CodexPluginCatalog {
	return ports.CodexPluginCatalog{
		Featured: []string{"slack@remote", "github@remote"},
		Marketplaces: []ports.CodexMarketplace{
			{Name: "bundled", DisplayName: "Bundled", Path: "/codex/bundled.json", Plugins: []ports.CodexPlugin{
				{ID: "browser@bundled", Name: "browser", DisplayName: "Browser", ShortDescription: "Drive a web page", Installed: true},
				{ID: "docs@bundled", Name: "docs", DisplayName: "Docs", Keywords: []string{"markdown", "writing"}},
			}},
			{Name: "remote", DisplayName: "OpenAI", Plugins: []ports.CodexPlugin{
				{ID: "github@remote", Name: "github", DisplayName: "GitHub", Developer: "GitHub", Category: "Coding"},
				{ID: "linear@remote", RemoteID: "plugin_linear", Name: "linear", DisplayName: "Linear", ShortDescription: "Issue tracking", Installed: true},
				{ID: "slack@remote", Name: "slack", DisplayName: "Slack", ShortDescription: "Team chat"},
				{ID: "atlas@remote", RemoteID: "plugin_atlas", Name: "atlas", DisplayName: "Atlas", ShortDescription: "Maps of code"},
			}},
		},
	}
}

func newTestService() (*Service, *fakeCodex) {
	codex := &fakeCodex{catalog: testCatalog()}
	return New(codex), codex
}

func TestOverviewSummarizesMarketplacesAndInstalledPlugins(t *testing.T) {
	svc, codex := newTestService()

	overview, err := svc.Overview(context.Background(), false)
	if err != nil {
		t.Fatalf("Overview: %v", err)
	}
	if len(overview.Installed) != 2 || overview.Installed[0].Name != "browser" || overview.Installed[1].Name != "linear" {
		t.Fatalf("installed = %+v, want browser then linear", overview.Installed)
	}
	if len(overview.Marketplaces) != 2 {
		t.Fatalf("marketplaces = %+v", overview.Marketplaces)
	}
	bundled, remote := overview.Marketplaces[0], overview.Marketplaces[1]
	if bundled.Remote || bundled.PluginCount != 2 || bundled.Installed != 1 {
		t.Errorf("bundled = %+v", bundled)
	}
	if !remote.Remote || remote.PluginCount != 4 || remote.Installed != 1 {
		t.Errorf("remote = %+v", remote)
	}
	if codex.opens != codex.closes {
		t.Errorf("opened %d app-servers, closed %d", codex.opens, codex.closes)
	}
}

// The remote catalog is huge, so it is read once and searched from memory
// until it goes stale or the user asks for a fresh copy.
func TestCatalogIsCachedUntilStaleOrRefreshed(t *testing.T) {
	svc, codex := newTestService()
	now := time.Unix(1700000000, 0)
	svc.now = func() time.Time { return now }

	for range 3 {
		if _, err := svc.Search(context.Background(), "", "", 0); err != nil {
			t.Fatalf("Search: %v", err)
		}
	}
	if codex.lists != 1 {
		t.Fatalf("catalog read %d times, want 1", codex.lists)
	}

	now = now.Add(catalogTTL + time.Second)
	if _, err := svc.Search(context.Background(), "", "", 0); err != nil {
		t.Fatalf("Search: %v", err)
	}
	if codex.lists != 2 {
		t.Fatalf("stale catalog not reread: %d reads", codex.lists)
	}

	if _, err := svc.Overview(context.Background(), true); err != nil {
		t.Fatalf("Overview: %v", err)
	}
	if codex.lists != 3 || !codex.refetched {
		t.Fatalf("refresh did not refetch: %d reads, refetched %v", codex.lists, codex.refetched)
	}
}

func TestOpenCatalogRemainsAvailableDuringRefresh(t *testing.T) {
	svc, codex := newTestService()
	if _, err := svc.Overview(t.Context(), false); err != nil {
		t.Fatal(err)
	}
	listing, release := make(chan struct{}), make(chan struct{})
	codex.listing, codex.release = listing, release
	defer close(release)
	go func() { _, _ = svc.Overview(t.Context(), true) }()
	<-listing

	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if _, err := svc.Search(ctx, "", "", 0); err != nil {
		t.Fatalf("search with fresh cache during refresh: %v", err)
	}
	wait, stop := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer stop()
	if _, err := svc.Overview(wait, true); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("refresh with cancelled wait = %v", err)
	}
}

// A read that overlapped a change lists what Codex had before it, so it must
// not be cached.
func TestReadOverlappingAChangeIsNotCached(t *testing.T) {
	svc, codex := newTestService()
	codex.listing, codex.release = make(chan struct{}), make(chan struct{})
	listing, release := codex.listing, codex.release

	done := make(chan error, 1)
	go func() {
		_, err := svc.Overview(context.Background(), false)
		done <- err
	}()
	<-listing
	if err := svc.RemoveMarketplace(context.Background(), "team"); err != nil {
		t.Fatalf("RemoveMarketplace: %v", err)
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("Overview: %v", err)
	}

	if _, err := svc.Overview(context.Background(), false); err != nil {
		t.Fatalf("Overview: %v", err)
	}
	if codex.lists != 2 {
		t.Fatalf("catalog read %d times, want the overlapping read left uncached", codex.lists)
	}
}

func TestSearchMatchesEveryWordAndRanksFeaturedFirst(t *testing.T) {
	svc, _ := newTestService()

	all, err := svc.Search(context.Background(), "", "", 0)
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	var order []string
	for _, plugin := range all.Plugins {
		order = append(order, plugin.Name)
	}
	want := []string{"slack", "github", "browser", "linear", "atlas", "docs"}
	if all.Total != 6 || len(order) != len(want) {
		t.Fatalf("got %v (total %d), want %v", order, all.Total, want)
	}
	for i := range want {
		if order[i] != want[i] {
			t.Fatalf("order = %v, want featured, then installed, then by name: %v", order, want)
		}
	}

	hits, err := svc.Search(context.Background(), "MARKDOWN writ", "", 0)
	if err != nil || hits.Total != 1 || hits.Plugins[0].Name != "docs" {
		t.Fatalf("keyword search = %+v, %v", hits, err)
	}
	none, err := svc.Search(context.Background(), "markdown chat", "", 0)
	if err != nil || none.Total != 0 {
		t.Fatalf("every word must match: %+v, %v", none, err)
	}
	scoped, err := svc.Search(context.Background(), "", "bundled", 1)
	if err != nil || scoped.Total != 2 || len(scoped.Plugins) != 1 {
		t.Fatalf("scoped, limited search = %+v, %v", scoped, err)
	}
}

// Codex installs by plugin name and marketplace, so the service finds both
// from the ID the app sends.
func TestInstallResolvesTheMarketplaceAndDropsTheCache(t *testing.T) {
	svc, codex := newTestService()

	apps, err := svc.Install(context.Background(), "docs@bundled")
	if err != nil {
		t.Fatalf("Install: %v", err)
	}
	if len(apps) != 1 || apps[0].Name != "Linear" {
		t.Errorf("apps = %+v", apps)
	}
	if len(codex.installed) != 1 || codex.installed[0] != (ports.CodexPluginRef{
		Name: "docs", MarketplaceName: "bundled", MarketplacePath: "/codex/bundled.json",
	}) {
		t.Fatalf("installed = %+v", codex.installed)
	}

	if _, err := svc.Install(context.Background(), "atlas@remote"); err != nil {
		t.Fatalf("Install remote: %v", err)
	}
	// OpenAI's catalog knows plugins by their remote ID, not their name.
	if got := codex.installed[1]; got.MarketplacePath != "" || got.MarketplaceName != "remote" || got.RemoteID != "plugin_atlas" {
		t.Errorf("remote ref = %+v", got)
	}
	// Each install dropped the cached catalog, so the second install reread it.
	if codex.lists != 2 {
		t.Errorf("catalog read %d times, want 2", codex.lists)
	}
}

// Codex uninstalls a remote plugin by its remote ID; given name@marketplace it
// answers success and leaves the plugin installed.
func TestUninstallUsesTheRemoteIDForOpenAIsCatalog(t *testing.T) {
	svc, codex := newTestService()

	if err := svc.Uninstall(context.Background(), "linear@remote"); err != nil {
		t.Fatalf("Uninstall remote: %v", err)
	}
	if err := svc.Uninstall(context.Background(), "browser@bundled"); err != nil {
		t.Fatalf("Uninstall local: %v", err)
	}
	if len(codex.removed) != 2 || codex.removed[0] != "plugin_linear" || codex.removed[1] != "browser@bundled" {
		t.Fatalf("removed = %v, want the remote ID then the local ID", codex.removed)
	}
}

func TestRequestsMissingWhatTheyNeedAreRefused(t *testing.T) {
	svc, codex := newTestService()

	if _, err := svc.Install(context.Background(), "nope@nowhere"); !errors.Is(err, ErrNotFound) {
		t.Errorf("unknown plugin: err = %v, want ErrNotFound", err)
	}
	if _, err := svc.Install(context.Background(), " "); !errors.Is(err, ErrInvalid) {
		t.Errorf("blank id: err = %v, want ErrInvalid", err)
	}
	if err := svc.Uninstall(context.Background(), ""); !errors.Is(err, ErrInvalid) {
		t.Errorf("blank uninstall: err = %v, want ErrInvalid", err)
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

	if _, err := svc.Overview(context.Background(), false); err == nil {
		t.Fatal("Overview succeeded without Codex")
	}
}
