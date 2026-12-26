// Package codexplugins lists, installs and removes Codex plugins and the
// marketplaces they come from, through Codex's own app-server.
package codexplugins

import (
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var (
	// ErrInvalid reports a request missing something it needs.
	ErrInvalid = errors.New("invalid plugin request")
	// ErrNotFound reports a plugin the catalog does not list.
	ErrNotFound = errors.New("plugin not found")
)

const (
	// catalogTTL is how long a read catalog serves searches. OpenAI's remote
	// catalog alone lists tens of thousands of plugins, so it is read once and
	// searched here rather than sent to the app.
	catalogTTL     = 10 * time.Minute
	detailTimeout  = 2 * time.Minute
	catalogTimeout = 5 * time.Minute
	// changeTimeout bounds an install or a marketplace change, which can clone
	// a Git repository.
	changeTimeout = 5 * time.Minute
	// RequestBudget is the longest one request can take: an install or an
	// uninstall reads the catalog to find the plugin, then makes its change.
	// The HTTP layer gives the plugin routes this much instead of the ordinary
	// REST deadline, which would cut a marketplace clone off halfway.
	RequestBudget = catalogTimeout + changeTimeout + time.Minute
	// DefaultSearchLimit is how many plugins a search returns when not told.
	DefaultSearchLimit = 50
	// MaxSearchLimit caps one page of search results.
	MaxSearchLimit = 200
)

// Marketplace summarizes one plugin source.
type Marketplace struct {
	Name        string
	DisplayName string
	Path        string
	// Remote is OpenAI's catalog, which has no local file and cannot be removed.
	Remote      bool
	PluginCount int
	Installed   int
}

// Overview is the installed plugins and every marketplace.
type Overview struct {
	Installed    []ports.CodexPlugin
	Marketplaces []Marketplace
	LoadErrors   []string
}

// SearchResult is one page of plugins matching a search.
type SearchResult struct {
	Plugins []ports.CodexPlugin
	// Total counts every match, not just this page.
	Total int
}

// Service manages Codex plugins.
type Service struct {
	plugins ports.CodexPluginClientFactory
	now     func() time.Time

	mu        sync.Mutex
	catalog   *ports.CodexPluginCatalog
	catalogAt time.Time
	reading   chan struct{}
	// generation counts finished changes, so a read that overlapped one does
	// not cache what it read.
	generation uint64
	// changeMu runs one install or marketplace change at a time: each edits
	// Codex's config file.
	changeMu sync.Mutex
}

// New builds the service.
func New(plugins ports.CodexPluginClientFactory) *Service {
	return &Service{plugins: plugins, now: time.Now}
}

// Overview lists the installed plugins and the marketplaces.
func (s *Service) Overview(ctx context.Context, refresh bool) (Overview, error) {
	catalog, err := s.read(ctx, refresh, false)
	if err != nil {
		return Overview{}, err
	}
	out := Overview{LoadErrors: append([]string{}, catalog.LoadErrors...)}
	for _, marketplace := range catalog.Marketplaces {
		summary := Marketplace{
			Name:        marketplace.Name,
			DisplayName: marketplace.DisplayName,
			Path:        marketplace.Path,
			Remote:      marketplace.Path == "",
			PluginCount: len(marketplace.Plugins),
		}
		for _, plugin := range marketplace.Plugins {
			if plugin.Installed {
				summary.Installed++
				out.Installed = append(out.Installed, plugin)
			}
		}
		out.Marketplaces = append(out.Marketplaces, summary)
	}
	sortByName(out.Installed)
	return out, nil
}

// Search finds plugins whose name, description, developer, category or
// keywords contain every word of query, optionally in one marketplace. An empty
// query lists OpenAI's featured plugins first.
func (s *Service) Search(ctx context.Context, query, marketplace string, limit int) (SearchResult, error) {
	if limit <= 0 {
		limit = DefaultSearchLimit
	}
	limit = min(limit, MaxSearchLimit)
	catalog, err := s.read(ctx, false, false)
	if err != nil {
		return SearchResult{}, err
	}
	terms := strings.Fields(strings.ToLower(query))
	featured := make(map[string]int, len(catalog.Featured))
	for i, id := range catalog.Featured {
		featured[id] = i + 1
	}
	var matches []ports.CodexPlugin
	for _, entry := range catalog.Marketplaces {
		if marketplace != "" && entry.Name != marketplace {
			continue
		}
		for _, plugin := range entry.Plugins {
			if matchesAll(plugin, terms) {
				matches = append(matches, plugin)
			}
		}
	}
	slices.SortStableFunc(matches, func(a, b ports.CodexPlugin) int {
		// Featured first, in OpenAI's order, then installed, then by name.
		fa, fb := featured[a.ID], featured[b.ID]
		switch {
		case fa != 0 && fb != 0:
			return fa - fb
		case fa != 0:
			return -1
		case fb != 0:
			return 1
		case a.Installed != b.Installed:
			if a.Installed {
				return -1
			}
			return 1
		}
		return strings.Compare(strings.ToLower(a.DisplayName), strings.ToLower(b.DisplayName))
	})
	out := SearchResult{Total: len(matches)}
	out.Plugins = matches[:min(limit, len(matches))]
	return out, nil
}

// Detail reads what one plugin brings into Codex.
func (s *Service) Detail(ctx context.Context, id string) (ports.CodexPluginDetail, error) {
	ref, err := s.ref(ctx, id)
	if err != nil {
		return ports.CodexPluginDetail{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, detailTimeout)
	defer cancel()
	client, err := s.plugins.OpenPlugins(ctx)
	if err != nil {
		return ports.CodexPluginDetail{}, err
	}
	defer func() { _ = client.Close() }()
	return client.Read(ctx, ref)
}

// Install installs a plugin and names the apps that still need a sign-in.
func (s *Service) Install(ctx context.Context, id string) ([]ports.CodexPluginApp, error) {
	ref, err := s.refBeforeChange(ctx, id)
	if err != nil {
		return nil, err
	}
	var apps []ports.CodexPluginApp
	err = s.change(ctx, func(ctx context.Context, client ports.CodexPluginClient) error {
		var installErr error
		apps, installErr = client.Install(ctx, ref)
		return installErr
	})
	return apps, err
}

// Uninstall removes an installed plugin. Codex uninstalls a plugin from
// OpenAI's remote catalog by its remote identifier and any other by its ID.
func (s *Service) Uninstall(ctx context.Context, id string) error {
	ref, err := s.refBeforeChange(ctx, id)
	if err != nil {
		return err
	}
	handle := strings.TrimSpace(id)
	if ref.MarketplacePath == "" && ref.RemoteID != "" {
		handle = ref.RemoteID
	}
	return s.change(ctx, func(ctx context.Context, client ports.CodexPluginClient) error {
		return client.Uninstall(ctx, handle)
	})
}

// AddMarketplace adds a marketplace from a Git URL, owner/repo or local path.
func (s *Service) AddMarketplace(ctx context.Context, source, ref string) (ports.CodexMarketplaceAdded, error) {
	source = strings.TrimSpace(source)
	if source == "" {
		return ports.CodexMarketplaceAdded{}, errors.Join(ErrInvalid, errors.New("a marketplace source is required"))
	}
	var added ports.CodexMarketplaceAdded
	err := s.change(ctx, func(ctx context.Context, client ports.CodexPluginClient) error {
		var addErr error
		added, addErr = client.AddMarketplace(ctx, source, strings.TrimSpace(ref))
		return addErr
	})
	return added, err
}

// RemoveMarketplace removes a marketplace the user added.
func (s *Service) RemoveMarketplace(ctx context.Context, name string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return errors.Join(ErrInvalid, errors.New("a marketplace name is required"))
	}
	return s.change(ctx, func(ctx context.Context, client ports.CodexPluginClient) error {
		return client.RemoveMarketplace(ctx, name)
	})
}

// UpgradeMarketplaces refreshes one marketplace, or every one when name is empty.
func (s *Service) UpgradeMarketplaces(ctx context.Context, name string) (ports.CodexMarketplacesUpgraded, error) {
	var upgraded ports.CodexMarketplacesUpgraded
	err := s.change(ctx, func(ctx context.Context, client ports.CodexPluginClient) error {
		var upgradeErr error
		upgraded, upgradeErr = client.UpgradeMarketplaces(ctx, strings.TrimSpace(name))
		return upgradeErr
	})
	return upgraded, err
}

// read returns the catalog, reading it again when it is older than catalogTTL
// or refresh is set.
func (s *Service) read(ctx context.Context, refresh, waitForRefresh bool) (ports.CodexPluginCatalog, error) {
	var generation uint64
	for {
		if err := ctx.Err(); err != nil {
			return ports.CodexPluginCatalog{}, err
		}
		s.mu.Lock()
		if s.catalog != nil && !refresh && (!waitForRefresh || s.reading == nil) && s.now().Sub(s.catalogAt) < catalogTTL {
			cached := *s.catalog
			s.mu.Unlock()
			return cached, nil
		}
		if s.reading == nil {
			s.reading = make(chan struct{})
			generation = s.generation
			s.mu.Unlock()
			break
		}
		reading := s.reading
		s.mu.Unlock()
		select {
		case <-reading:
		case <-ctx.Done():
			return ports.CodexPluginCatalog{}, ctx.Err()
		}
	}
	defer func() {
		s.mu.Lock()
		close(s.reading)
		s.reading = nil
		s.mu.Unlock()
	}()
	ctx, cancel := context.WithTimeout(ctx, catalogTimeout)
	defer cancel()
	client, err := s.plugins.OpenPlugins(ctx)
	if err != nil {
		return ports.CodexPluginCatalog{}, err
	}
	defer func() { _ = client.Close() }()
	catalog, err := client.List(ctx, refresh)
	if err != nil {
		return ports.CodexPluginCatalog{}, err
	}
	s.mu.Lock()
	if s.generation == generation {
		s.catalog, s.catalogAt = &catalog, s.now()
	}
	s.mu.Unlock()
	return catalog, nil
}

// change runs one change through Codex and drops the cached catalog, which no
// longer says what is installed.
func (s *Service) change(ctx context.Context, do func(context.Context, ports.CodexPluginClient) error) error {
	s.changeMu.Lock()
	defer s.changeMu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, changeTimeout)
	defer cancel()
	client, err := s.plugins.OpenPlugins(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = client.Close() }()
	err = do(ctx, client)
	s.mu.Lock()
	s.catalog = nil
	s.generation++
	s.mu.Unlock()
	return err
}

// ref finds the marketplace a plugin ID belongs to, which Codex needs to read
// or install it.
func (s *Service) refBeforeChange(ctx context.Context, id string) (ports.CodexPluginRef, error) {
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) > changeTimeout {
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, deadline.Add(-changeTimeout))
		defer cancel()
	}
	return s.ref(ctx, id)
}

func (s *Service) ref(ctx context.Context, id string) (ports.CodexPluginRef, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return ports.CodexPluginRef{}, errors.Join(ErrInvalid, errors.New("a plugin id is required"))
	}
	catalog, err := s.read(ctx, false, true)
	if err != nil {
		return ports.CodexPluginRef{}, err
	}
	for _, marketplace := range catalog.Marketplaces {
		for _, plugin := range marketplace.Plugins {
			if plugin.ID == id {
				return ports.CodexPluginRef{
					Name:            plugin.Name,
					MarketplaceName: marketplace.Name,
					MarketplacePath: marketplace.Path,
					RemoteID:        plugin.RemoteID,
				}, nil
			}
		}
	}
	return ports.CodexPluginRef{}, errors.Join(ErrNotFound, errors.Errorf("no plugin %q", id))
}

func matchesAll(plugin ports.CodexPlugin, terms []string) bool {
	if len(terms) == 0 {
		return true
	}
	text := strings.ToLower(strings.Join(append([]string{
		plugin.Name, plugin.DisplayName, plugin.ShortDescription, plugin.Developer, plugin.Category,
	}, plugin.Keywords...), " "))
	for _, term := range terms {
		if !strings.Contains(text, term) {
			return false
		}
	}
	return true
}

func sortByName(plugins []ports.CodexPlugin) {
	slices.SortStableFunc(plugins, func(a, b ports.CodexPlugin) int {
		return strings.Compare(strings.ToLower(a.DisplayName), strings.ToLower(b.DisplayName))
	})
}
