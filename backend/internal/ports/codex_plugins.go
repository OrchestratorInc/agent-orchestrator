package ports

import "context"

// CodexPluginRefusal is Codex declining a plugin or marketplace request, such
// as a marketplace that is already added. Message is Codex's own explanation.
type CodexPluginRefusal struct {
	Message string
}

// Error is Codex's explanation.
func (e *CodexPluginRefusal) Error() string { return e.Message }

// CodexPluginRef names a plugin in one marketplace. A local marketplace is
// found by its file; OpenAI's remote catalog by its name alone.
type CodexPluginRef struct {
	Name            string
	MarketplaceName string
	// MarketplacePath is the marketplace file; empty for a remote catalog.
	MarketplacePath string
	// RemoteID is the plugin's identifier in OpenAI's remote catalog, which
	// installs it there in place of its name.
	RemoteID string
}

// CodexPlugin is one plugin as a Codex marketplace lists it.
type CodexPlugin struct {
	// ID is name@marketplace, the handle Codex uninstalls a local plugin by.
	ID string
	// RemoteID is the plugin's identifier in OpenAI's remote catalog, the
	// handle Codex installs and uninstalls a remote plugin by. Empty for a
	// plugin from a local marketplace.
	RemoteID         string
	Name             string
	DisplayName      string
	ShortDescription string
	Developer        string
	Category         string
	WebsiteURL       string
	Marketplace      string
	MarketplacePath  string
	Installed        bool
	Enabled          bool
	// InstallPolicy is AVAILABLE, NOT_AVAILABLE or INSTALLED_BY_DEFAULT.
	InstallPolicy string
	// AuthPolicy is ON_INSTALL or ON_USE: when the plugin's apps ask to sign in.
	AuthPolicy string
	// Availability is AVAILABLE or DISABLED_BY_ADMIN.
	Availability string
	Version      string
	LocalVersion string
}

// CodexMarketplace is one source of plugins.
type CodexMarketplace struct {
	Name        string
	DisplayName string
	// Path is the marketplace file; empty for OpenAI's remote catalog.
	Path    string
	Plugins []CodexPlugin
}

// CodexPluginCatalog is what Codex lists across its marketplaces.
type CodexPluginCatalog struct {
	Marketplaces []CodexMarketplace
	// LoadErrors are marketplaces Codex could not read, one message each.
	LoadErrors []string
}

// CodexPluginPage is one page of plugins matching a search. NextCursor asks for
// the page after it and is empty on the last one.
type CodexPluginPage struct {
	Plugins    []CodexPlugin
	NextCursor string
}

// CodexPluginDetail is one plugin with what it brings into Codex.
type CodexPluginDetail struct {
	Plugin      CodexPlugin
	Description string
	Skills      []string
	MCPServers  []string
	Apps        []string
	Hooks       []string
}

// CodexPluginApp is an app a plugin needs the user to sign in to.
type CodexPluginApp struct {
	Name       string
	InstallURL string
}

// CodexMarketplaceAdded reports a marketplace Codex added.
type CodexMarketplaceAdded struct {
	Name         string
	AlreadyAdded bool
}

// CodexMarketplacesUpgraded reports a marketplace refresh.
type CodexMarketplacesUpgraded struct {
	Upgraded []string
	// Errors are "marketplace: message" for each marketplace that failed.
	Errors []string
}

// CodexPluginClient manages Codex's plugins and marketplaces through Codex
// itself, so AO installs exactly what the Codex CLI would.
type CodexPluginClient interface {
	// Installed reads the installed plugins, grouped by marketplace.
	Installed(ctx context.Context) (CodexPluginCatalog, error)
	// LocalMarketplaces reads the marketplaces on this computer, without
	// OpenAI's remote catalog.
	LocalMarketplaces(ctx context.Context) (CodexPluginCatalog, error)
	// Search finds plugins in every marketplace, OpenAI's remote catalog included.
	Search(ctx context.Context, query, cursor string, limit int) (CodexPluginPage, error)
	Read(ctx context.Context, ref CodexPluginRef) (CodexPluginDetail, error)
	// Install installs a plugin and names the apps that still need a sign-in.
	Install(ctx context.Context, ref CodexPluginRef) ([]CodexPluginApp, error)
	Uninstall(ctx context.Context, pluginID string) error
	// AddMarketplace adds a marketplace from a Git URL, owner/repo or local path.
	AddMarketplace(ctx context.Context, source, ref string) (CodexMarketplaceAdded, error)
	RemoveMarketplace(ctx context.Context, name string) error
	// UpgradeMarketplaces refreshes one marketplace, or all when name is empty.
	UpgradeMarketplaces(ctx context.Context, name string) (CodexMarketplacesUpgraded, error)
	Close() error
}

// CodexPluginClientFactory opens a plugin client on the computer's own Codex home.
type CodexPluginClientFactory interface {
	OpenPlugins(ctx context.Context) (CodexPluginClient, error)
}
