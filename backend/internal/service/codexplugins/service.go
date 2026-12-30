// Package codexplugins manages Codex plugins and marketplaces through Codex's app-server.
package codexplugins

import (
	"context"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// ErrInvalid reports a request missing something it needs.
var ErrInvalid = errors.New("invalid plugin request")

const (
	readTimeout   = 2 * time.Minute
	changeTimeout = 5 * time.Minute
	// RequestBudget replaces the REST deadline, which would cut a marketplace clone off halfway.
	RequestBudget = changeTimeout + time.Minute
	// DefaultSearchLimit is small because Codex sends about 1 MB per result.
	DefaultSearchLimit = 10
	// MaxSearchLimit caps one page of search results.
	MaxSearchLimit = 50
	// curatedMarketplace is Codex's own copy of OpenAI's catalog, which goes stale.
	curatedMarketplace = "openai-curated"
)

// Marketplace summarizes one plugin source on this computer.
type Marketplace struct {
	Name        string
	DisplayName string
	Path        string
	PluginCount int
	Installed   int
}

// Overview is the installed plugins and the marketplaces on this computer.
type Overview struct {
	Installed    []ports.CodexPlugin
	Marketplaces []Marketplace
	LoadErrors   []string
}

// Service manages Codex plugins.
type Service struct {
	plugins ports.CodexPluginClientFactory
	// changeMu guards Codex's config file, which every change edits.
	changeMu sync.Mutex
}

// New builds the service.
func New(plugins ports.CodexPluginClientFactory) *Service {
	return &Service{plugins: plugins}
}

// Overview leaves out OpenAI's remote catalog, which takes Codex minutes to download.
func (s *Service) Overview(ctx context.Context) (Overview, error) {
	var installed, local ports.CodexPluginCatalog
	err := s.read(ctx, func(ctx context.Context, client ports.CodexPluginClient) error {
		var err error
		if installed, err = client.Installed(ctx); err != nil {
			return err
		}
		local, err = client.LocalMarketplaces(ctx)
		return err
	})
	if err != nil {
		return Overview{}, err
	}
	loadErrors := append(append([]string{}, installed.LoadErrors...), local.LoadErrors...)
	slices.Sort(loadErrors)
	out := Overview{LoadErrors: slices.Compact(loadErrors)}
	for _, marketplace := range installed.Marketplaces {
		for _, plugin := range marketplace.Plugins {
			if plugin.Installed {
				out.Installed = append(out.Installed, plugin)
			}
		}
	}
	sortByName(out.Installed)
	for _, marketplace := range local.Marketplaces {
		if marketplace.Name == curatedMarketplace {
			continue
		}
		summary := Marketplace{
			Name:        marketplace.Name,
			DisplayName: marketplace.DisplayName,
			Path:        marketplace.Path,
			PluginCount: len(marketplace.Plugins),
		}
		for _, plugin := range marketplace.Plugins {
			if plugin.Installed {
				summary.Installed++
			}
		}
		out.Marketplaces = append(out.Marketplaces, summary)
	}
	return out, nil
}

// Search finds one page of plugins in OpenAI's catalog and every marketplace.
func (s *Service) Search(ctx context.Context, query, cursor string, limit int) (ports.CodexPluginPage, error) {
	query = strings.TrimSpace(query)
	if query == "" {
		return ports.CodexPluginPage{}, nil
	}
	if limit <= 0 {
		limit = DefaultSearchLimit
	}
	var page ports.CodexPluginPage
	err := s.read(ctx, func(ctx context.Context, client ports.CodexPluginClient) error {
		var err error
		page, err = client.Search(ctx, query, cursor, min(limit, MaxSearchLimit))
		return err
	})
	return page, err
}

// Detail reads what one plugin brings into Codex.
func (s *Service) Detail(ctx context.Context, plugin PluginRef) (ports.CodexPluginDetail, error) {
	ref, err := plugin.codexRef()
	if err != nil {
		return ports.CodexPluginDetail{}, err
	}
	var detail ports.CodexPluginDetail
	err = s.read(ctx, func(ctx context.Context, client ports.CodexPluginClient) error {
		var err error
		detail, err = client.Read(ctx, ref)
		return err
	})
	return detail, err
}

// Install installs a plugin and names the apps that still need a sign-in.
func (s *Service) Install(ctx context.Context, plugin PluginRef) ([]ports.CodexPluginApp, error) {
	ref, err := plugin.codexRef()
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

// Uninstall removes an installed plugin.
func (s *Service) Uninstall(ctx context.Context, plugin PluginRef) error {
	ref, err := plugin.codexRef()
	if err != nil {
		return err
	}
	handle := strings.TrimSpace(plugin.ID)
	// Given a remote plugin's name@marketplace, Codex reports success but removes nothing.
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

func (s *Service) read(ctx context.Context, do func(context.Context, ports.CodexPluginClient) error) error {
	ctx, cancel := context.WithTimeout(ctx, readTimeout)
	defer cancel()
	client, err := s.plugins.OpenPlugins(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = client.Close() }()
	return do(ctx, client)
}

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
	return do(ctx, client)
}

// PluginRef names a plugin as the overview or a search listed it.
type PluginRef struct {
	ID              string
	MarketplacePath string
	RemoteID        string
}

func (r PluginRef) codexRef() (ports.CodexPluginRef, error) {
	id := strings.TrimSpace(r.ID)
	at := strings.LastIndex(id, "@")
	if at <= 0 || at == len(id)-1 {
		return ports.CodexPluginRef{}, errors.Join(ErrInvalid, errors.New("a plugin id, name@marketplace, is required"))
	}
	return ports.CodexPluginRef{
		Name:            id[:at],
		MarketplaceName: id[at+1:],
		MarketplacePath: r.MarketplacePath,
		RemoteID:        r.RemoteID,
	}, nil
}

func sortByName(plugins []ports.CodexPlugin) {
	slices.SortStableFunc(plugins, func(a, b ports.CodexPlugin) int {
		return strings.Compare(strings.ToLower(a.DisplayName), strings.ToLower(b.DisplayName))
	})
}
