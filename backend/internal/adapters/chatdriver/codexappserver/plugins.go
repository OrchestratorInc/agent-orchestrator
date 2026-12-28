package codexappserver

import (
	"context"
	"log/slog"
	"path/filepath"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// PluginFactory opens short-lived Codex app-server clients for its plugins and
// marketplaces, on the computer's own Codex home. Installing goes through Codex
// itself, so a plugin lands exactly where the Codex CLI would put it.
type PluginFactory struct {
	resolve func(context.Context) (string, error)
	home    string
	log     *slog.Logger
	spawn   accountSpawnFunc
}

var _ ports.CodexPluginClientFactory = (*PluginFactory)(nil)

// NewPluginFactory builds a plugin client factory for the Codex home at home.
func NewPluginFactory(resolve func(context.Context) (string, error), home string, log *slog.Logger) *PluginFactory {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return &PluginFactory{resolve: resolve, home: home, log: log, spawn: spawnAccountAppServer}
}

// OpenPlugins starts a plugin client. The caller closes it.
func (f *PluginFactory) OpenPlugins(ctx context.Context) (ports.CodexPluginClient, error) {
	if f.home == "" || !filepath.IsAbs(f.home) {
		return nil, errors.New("codex home must be absolute")
	}
	bin, err := f.resolve(ctx)
	if err != nil {
		return nil, errors.Errorf("resolve Codex binary: %w", err)
	}
	proc, err := f.spawn(ctx, bin, f.home, codexProcessEnv(ctx, bin, map[string]string{"CODEX_HOME": f.home}), []string{"app-server"})
	if err != nil {
		return nil, errors.Errorf("launch Codex plugin client: %w", err)
	}
	client := &pluginClient{proc: proc}
	client.conn = newConn(proc.stdin, proc.stdout, f.log, func(context.Context, serverRequest) (any, error) {
		return nil, errors.New("server request is not supported by the plugin client")
	})
	if _, err := initializeConnection(ctx, client.conn); err != nil {
		_ = client.Close()
		return nil, err
	}
	// Nothing here reads Codex's notifications, but an unread channel would
	// stall the connection behind them.
	go func() {
		for n := range client.conn.notifs() {
			_ = n
		}
	}()
	return client, nil
}

const methodPluginSearch = "plugin/search"

type pluginClient struct {
	conn  *conn
	proc  *process
	close sync.Once
}

var _ ports.CodexPluginClient = (*pluginClient)(nil)

func (c *pluginClient) Installed(ctx context.Context) (ports.CodexPluginCatalog, error) {
	var resp codexproto.PluginInstalledResponse
	if err := c.conn.request(ctx, codexproto.MethodPluginInstalled, map[string]any{}, &resp); err != nil {
		return ports.CodexPluginCatalog{}, pluginError("plugin/installed", err)
	}
	return pluginCatalog(resp.Marketplaces, resp.MarketplaceLoadErrors), nil
}

func (c *pluginClient) LocalMarketplaces(ctx context.Context) (ports.CodexPluginCatalog, error) {
	var resp codexproto.PluginListResponse
	if err := c.conn.request(ctx, codexproto.MethodPluginList, map[string]any{"marketplaceKinds": []string{"local"}}, &resp); err != nil {
		return ports.CodexPluginCatalog{}, pluginError("plugin/list", err)
	}
	return pluginCatalog(resp.Marketplaces, resp.MarketplaceLoadErrors), nil
}

// pluginSearchResponse is hand-written: plugin/search arrived in Codex 0.147,
// after the version codexproto is generated from.
type pluginSearchResponse struct {
	Data []struct {
		Plugin          codexproto.PluginSummary `json:"plugin"`
		MarketplaceName string                   `json:"marketplaceName"`
		MarketplacePath *string                  `json:"marketplacePath"`
	} `json:"data"`
	NextCursor *string `json:"nextCursor"`
}

func (c *pluginClient) Search(ctx context.Context, query, cursor string, limit int) (ports.CodexPluginPage, error) {
	params := map[string]any{"searchTerm": query, "limit": limit}
	if cursor != "" {
		params["cursor"] = cursor
	}
	var resp pluginSearchResponse
	if err := c.conn.request(ctx, methodPluginSearch, params, &resp); err != nil {
		var rpcErr *rpcError
		if errors.As(err, &rpcErr) && strings.Contains(rpcErr.Message, "unknown variant `"+methodPluginSearch+"`") {
			return ports.CodexPluginPage{}, &ports.CodexPluginRefusal{Message: "Searching plugins needs Codex 0.147 or newer. Update Codex, then try again."}
		}
		return ports.CodexPluginPage{}, pluginError(methodPluginSearch, err)
	}
	page := ports.CodexPluginPage{NextCursor: deref(resp.NextCursor), Plugins: make([]ports.CodexPlugin, 0, len(resp.Data))}
	for _, found := range resp.Data {
		page.Plugins = append(page.Plugins, pluginFromSummary(found.Plugin, found.MarketplaceName, deref(found.MarketplacePath)))
	}
	return page, nil
}

func (c *pluginClient) Read(ctx context.Context, ref ports.CodexPluginRef) (ports.CodexPluginDetail, error) {
	var resp codexproto.PluginReadResponse
	if err := c.conn.request(ctx, codexproto.MethodPluginRead, pluginRefParams(ref), &resp); err != nil {
		return ports.CodexPluginDetail{}, pluginError("plugin/read", err)
	}
	plugin := resp.Plugin
	marketplacePath := ""
	if plugin.MarketplacePath != nil {
		marketplacePath = string(*plugin.MarketplacePath)
	}
	detail := ports.CodexPluginDetail{
		Plugin:      pluginFromSummary(plugin.Summary, plugin.MarketplaceName, marketplacePath),
		Description: deref(plugin.Description),
		MCPServers:  append([]string{}, plugin.McpServers...),
	}
	if detail.Description == "" && plugin.Summary.Interface != nil {
		detail.Description = deref(plugin.Summary.Interface.LongDescription)
	}
	for _, skill := range plugin.Skills {
		detail.Skills = append(detail.Skills, skill.Name)
	}
	for _, app := range plugin.Apps {
		detail.Apps = append(detail.Apps, app.Name)
	}
	for _, hook := range plugin.Hooks {
		detail.Hooks = append(detail.Hooks, string(hook.EventName))
	}
	return detail, nil
}

func (c *pluginClient) Install(ctx context.Context, ref ports.CodexPluginRef) ([]ports.CodexPluginApp, error) {
	var resp codexproto.PluginInstallResponse
	if err := c.conn.request(ctx, codexproto.MethodPluginInstall, pluginRefParams(ref), &resp); err != nil {
		return nil, pluginError("plugin/install", err)
	}
	apps := make([]ports.CodexPluginApp, 0, len(resp.AppsNeedingAuth))
	for _, app := range resp.AppsNeedingAuth {
		apps = append(apps, ports.CodexPluginApp{Name: app.Name, InstallURL: deref(app.InstallURL)})
	}
	return apps, nil
}

func (c *pluginClient) Uninstall(ctx context.Context, pluginID string) error {
	if err := c.conn.request(ctx, codexproto.MethodPluginUninstall, map[string]any{"pluginId": pluginID}, nil); err != nil {
		return pluginError("plugin/uninstall", err)
	}
	return nil
}

func (c *pluginClient) AddMarketplace(ctx context.Context, source, ref string) (ports.CodexMarketplaceAdded, error) {
	params := map[string]any{"source": source}
	if ref != "" {
		params["refName"] = ref
	}
	var resp codexproto.MarketplaceAddResponse
	if err := c.conn.request(ctx, codexproto.MethodMarketplaceAdd, params, &resp); err != nil {
		return ports.CodexMarketplaceAdded{}, pluginError("marketplace/add", err)
	}
	return ports.CodexMarketplaceAdded{Name: resp.MarketplaceName, AlreadyAdded: resp.AlreadyAdded}, nil
}

func (c *pluginClient) RemoveMarketplace(ctx context.Context, name string) error {
	if err := c.conn.request(ctx, codexproto.MethodMarketplaceRemove, map[string]any{"marketplaceName": name}, nil); err != nil {
		return pluginError("marketplace/remove", err)
	}
	return nil
}

func (c *pluginClient) UpgradeMarketplaces(ctx context.Context, name string) (ports.CodexMarketplacesUpgraded, error) {
	params := map[string]any{}
	if name != "" {
		params["marketplaceName"] = name
	}
	var resp codexproto.MarketplaceUpgradeResponse
	if err := c.conn.request(ctx, codexproto.MethodMarketplaceUpgrade, params, &resp); err != nil {
		return ports.CodexMarketplacesUpgraded{}, pluginError("marketplace/upgrade", err)
	}
	out := ports.CodexMarketplacesUpgraded{Upgraded: append([]string{}, resp.SelectedMarketplaces...)}
	for _, failure := range resp.Errors {
		out.Errors = append(out.Errors, failure.MarketplaceName+": "+failure.Message)
	}
	return out, nil
}

func (c *pluginClient) Close() error {
	var err error
	c.close.Do(func() {
		if c.proc != nil && c.proc.stop != nil {
			err = c.proc.stop()
		}
	})
	return err
}

// pluginRefParams addresses a plugin the way Codex finds it: by name in a
// marketplace file, or by its remote identifier in OpenAI's catalog, whose
// backend does not know plugins by name.
func pluginRefParams(ref ports.CodexPluginRef) map[string]any {
	params := map[string]any{"pluginName": ref.Name}
	if ref.MarketplacePath != "" {
		params["marketplacePath"] = ref.MarketplacePath
		return params
	}
	if ref.RemoteID != "" {
		params["pluginName"] = ref.RemoteID
	}
	if ref.MarketplaceName != "" {
		params["remoteMarketplaceName"] = ref.MarketplaceName
	}
	return params
}

func pluginCatalog(marketplaces []codexproto.PluginMarketplaceEntry, loadErrors []codexproto.MarketplaceLoadErrorInfo) ports.CodexPluginCatalog {
	var catalog ports.CodexPluginCatalog
	for _, entry := range marketplaces {
		path := ""
		if entry.Path != nil {
			path = string(*entry.Path)
		}
		marketplace := ports.CodexMarketplace{Name: entry.Name, DisplayName: entry.Name, Path: path}
		if entry.Interface != nil && deref(entry.Interface.DisplayName) != "" {
			marketplace.DisplayName = deref(entry.Interface.DisplayName)
		}
		marketplace.Plugins = make([]ports.CodexPlugin, 0, len(entry.Plugins))
		for _, summary := range entry.Plugins {
			marketplace.Plugins = append(marketplace.Plugins, pluginFromSummary(summary, entry.Name, path))
		}
		catalog.Marketplaces = append(catalog.Marketplaces, marketplace)
	}
	for _, failure := range loadErrors {
		catalog.LoadErrors = append(catalog.LoadErrors, string(failure.MarketplacePath)+": "+failure.Message)
	}
	return catalog
}

func pluginFromSummary(summary codexproto.PluginSummary, marketplace, marketplacePath string) ports.CodexPlugin {
	plugin := ports.CodexPlugin{
		ID:              summary.ID,
		RemoteID:        deref(summary.RemotePluginID),
		Name:            summary.Name,
		DisplayName:     summary.Name,
		Marketplace:     marketplace,
		MarketplacePath: marketplacePath,
		Installed:       summary.Installed,
		Enabled:         summary.Enabled,
		InstallPolicy:   string(summary.InstallPolicy),
		AuthPolicy:      string(summary.AuthPolicy),
		Availability:    "AVAILABLE",
		Version:         deref(summary.Version),
		LocalVersion:    deref(summary.LocalVersion),
	}
	if summary.Availability != nil {
		plugin.Availability = string(*summary.Availability)
	}
	if face := summary.Interface; face != nil {
		if name := strings.TrimSpace(deref(face.DisplayName)); name != "" {
			plugin.DisplayName = name
		}
		plugin.ShortDescription = deref(face.ShortDescription)
		plugin.Developer = deref(face.DeveloperName)
		plugin.Category = deref(face.Category)
		plugin.WebsiteURL = deref(face.WebsiteURL)
	}
	return plugin
}

// pluginError keeps Codex's own answer readable: an error Codex sent back is
// its refusal, while a broken connection stays a failure.
func pluginError(method string, err error) error {
	var rpcErr *rpcError
	if errors.As(err, &rpcErr) {
		return &ports.CodexPluginRefusal{Message: strings.TrimSpace(rpcErr.Message)}
	}
	return errors.Errorf("%s: %w", method, err)
}
