package ports

import "context"

// CodexPluginRefusal is Codex declining a request, in its own words.
type CodexPluginRefusal struct {
	Message string
}

// Error returns Codex's explanation.
func (e *CodexPluginRefusal) Error() string { return e.Message }

// CodexPluginRef names a plugin in one marketplace; OpenAI's remote catalog has no path.
type CodexPluginRef struct {
	Name            string
	MarketplaceName string
	MarketplacePath string
	RemoteID        string
}

// CodexPlugin is one plugin as a Codex marketplace lists it.
type CodexPlugin struct {
	ID               string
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
	InstallPolicy    string
	AuthPolicy       string
	Availability     string
	Version          string
	LocalVersion     string
}

// CodexMarketplace is one source of plugins.
type CodexMarketplace struct {
	Name        string
	DisplayName string
	Path        string
	Plugins     []CodexPlugin
}

// CodexPluginCatalog is what Codex lists across its marketplaces.
type CodexPluginCatalog struct {
	Marketplaces []CodexMarketplace
	LoadErrors   []string
}

// CodexPluginPage is one page of search results.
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
	Errors   []string
}

// CodexPluginClient manages plugins and marketplaces through Codex itself.
type CodexPluginClient interface {
	Installed(ctx context.Context) (CodexPluginCatalog, error)
	LocalMarketplaces(ctx context.Context) (CodexPluginCatalog, error)
	Search(ctx context.Context, query, cursor string, limit int) (CodexPluginPage, error)
	Read(ctx context.Context, ref CodexPluginRef) (CodexPluginDetail, error)
	Install(ctx context.Context, ref CodexPluginRef) ([]CodexPluginApp, error)
	Uninstall(ctx context.Context, pluginID string) error
	AddMarketplace(ctx context.Context, source, ref string) (CodexMarketplaceAdded, error)
	RemoveMarketplace(ctx context.Context, name string) error
	UpgradeMarketplaces(ctx context.Context, name string) (CodexMarketplacesUpgraded, error)
	Close() error
}

// CodexPluginClientFactory opens a plugin client on the computer's own Codex home.
type CodexPluginClientFactory interface {
	OpenPlugins(ctx context.Context) (CodexPluginClient, error)
}
