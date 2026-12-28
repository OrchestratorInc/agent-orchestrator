package controllers

import (
	"context"
	"net/http"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/codexplugins"
)

// CodexPluginsService manages Codex plugins and marketplaces.
type CodexPluginsService interface {
	Overview(ctx context.Context) (codexplugins.Overview, error)
	Search(ctx context.Context, query, cursor string, limit int) (ports.CodexPluginPage, error)
	Detail(ctx context.Context, plugin codexplugins.PluginRef) (ports.CodexPluginDetail, error)
	Install(ctx context.Context, plugin codexplugins.PluginRef) ([]ports.CodexPluginApp, error)
	Uninstall(ctx context.Context, plugin codexplugins.PluginRef) error
	AddMarketplace(ctx context.Context, source, ref string) (ports.CodexMarketplaceAdded, error)
	RemoveMarketplace(ctx context.Context, name string) error
	UpgradeMarketplaces(ctx context.Context, name string) (ports.CodexMarketplacesUpgraded, error)
}

// CodexPluginsController owns /agents/codex/plugins and /agents/codex/marketplaces.
type CodexPluginsController struct {
	Svc CodexPluginsService
}

// Register mounts the routes.
func (c *CodexPluginsController) Register(r chi.Router) {
	r.Get("/agents/codex/plugins", c.overview)
	r.Get("/agents/codex/plugins/search", c.search)
	r.Get("/agents/codex/plugins/detail", c.detail)
	r.Post("/agents/codex/plugins/install", c.install)
	r.Post("/agents/codex/plugins/uninstall", c.uninstall)
	r.Post("/agents/codex/marketplaces", c.addMarketplace)
	r.Post("/agents/codex/marketplaces/remove", c.removeMarketplace)
	r.Post("/agents/codex/marketplaces/upgrade", c.upgradeMarketplaces)
}

// CodexPluginDTO is one plugin as a marketplace lists it.
type CodexPluginDTO struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	DisplayName      string `json:"displayName"`
	ShortDescription string `json:"shortDescription,omitempty"`
	Developer        string `json:"developer,omitempty"`
	Category         string `json:"category,omitempty"`
	WebsiteURL       string `json:"websiteUrl,omitempty"`
	Marketplace      string `json:"marketplace"`
	MarketplacePath  string `json:"marketplacePath,omitempty"`
	RemoteID         string `json:"remoteId,omitempty"`
	Installed        bool   `json:"installed"`
	Enabled          bool   `json:"enabled"`
	InstallPolicy    string `json:"installPolicy" enum:"AVAILABLE,NOT_AVAILABLE,INSTALLED_BY_DEFAULT"`
	AuthPolicy       string `json:"authPolicy" enum:"ON_INSTALL,ON_USE"`
	Availability     string `json:"availability" enum:"AVAILABLE,DISABLED_BY_ADMIN"`
	Version          string `json:"version,omitempty"`
	LocalVersion     string `json:"localVersion,omitempty"`
}

// CodexMarketplaceDTO summarizes one plugin source on this computer.
type CodexMarketplaceDTO struct {
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	Path        string `json:"path,omitempty"`
	PluginCount int    `json:"pluginCount"`
	Installed   int    `json:"installed"`
}

// CodexPluginsOverviewResponse lists installed plugins and the marketplaces on this computer.
type CodexPluginsOverviewResponse struct {
	Installed    []CodexPluginDTO      `json:"installed"`
	Marketplaces []CodexMarketplaceDTO `json:"marketplaces"`
	LoadErrors   []string              `json:"loadErrors"`
}

// CodexPluginSearchQuery asks for one page of matching plugins.
type CodexPluginSearchQuery struct {
	Q      string `query:"q,omitempty" description:"What to search for. A blank search returns nothing."`
	Cursor string `query:"cursor,omitempty" description:"nextCursor from the page before."`
	Limit  int    `query:"limit,omitempty" description:"About how many plugins to return, at most 50; 10 when omitted. The first page can add matches from marketplaces on this computer."`
}

// CodexPluginSearchResponse is one page of matching plugins.
type CodexPluginSearchResponse struct {
	Plugins []CodexPluginDTO `json:"plugins"`
	// NextCursor asks for the page after this one; absent on the last page.
	NextCursor string `json:"nextCursor,omitempty"`
}

// CodexPluginRefQuery names one plugin.
type CodexPluginRefQuery struct {
	ID              string `query:"id" description:"Plugin id, name@marketplace."`
	MarketplacePath string `query:"marketplacePath,omitempty" description:"The plugin's marketplacePath, when it has one."`
	RemoteID        string `query:"remoteId,omitempty" description:"The plugin's remoteId, when it has one."`
}

// CodexPluginDetailResponse is one plugin with what it brings into Codex.
type CodexPluginDetailResponse struct {
	Plugin      CodexPluginDTO `json:"plugin"`
	Description string         `json:"description,omitempty"`
	Skills      []string       `json:"skills"`
	MCPServers  []string       `json:"mcpServers"`
	Apps        []string       `json:"apps"`
	Hooks       []string       `json:"hooks"`
}

// CodexPluginRequest names a plugin to install or uninstall, with the
// marketplacePath and remoteId it was listed with.
type CodexPluginRequest struct {
	ID              string `json:"id"`
	MarketplacePath string `json:"marketplacePath,omitempty"`
	RemoteID        string `json:"remoteId,omitempty"`
}

// CodexPluginAppDTO is an app a plugin needs the user to sign in to.
type CodexPluginAppDTO struct {
	Name       string `json:"name"`
	InstallURL string `json:"installUrl,omitempty"`
}

// CodexPluginInstallResponse names the apps that still need a sign-in.
type CodexPluginInstallResponse struct {
	AppsNeedingAuth []CodexPluginAppDTO `json:"appsNeedingAuth"`
}

// AddCodexMarketplaceRequest adds a marketplace.
type AddCodexMarketplaceRequest struct {
	// Source is a Git URL, owner/repo on GitHub, or a local folder.
	Source string `json:"source"`
	// Ref is a Git branch, tag or commit; omitted uses the default branch.
	Ref string `json:"ref,omitempty"`
}

// AddCodexMarketplaceResponse reports the added marketplace.
type AddCodexMarketplaceResponse struct {
	Name         string `json:"name"`
	AlreadyAdded bool   `json:"alreadyAdded"`
}

// CodexMarketplaceRequest names a marketplace; an empty name on upgrade means all.
type CodexMarketplaceRequest struct {
	Name string `json:"name,omitempty"`
}

// UpgradeCodexMarketplacesResponse reports a marketplace refresh.
type UpgradeCodexMarketplacesResponse struct {
	Upgraded []string `json:"upgraded"`
	Errors   []string `json:"errors"`
}

// CodexPluginOKResponse acknowledges a change.
type CodexPluginOKResponse struct {
	OK bool `json:"ok"`
}

func (c *CodexPluginsController) ready(w http.ResponseWriter, r *http.Request, method, path string) bool {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, method, path)
		return false
	}
	return true
}

func (c *CodexPluginsController) overview(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, http.MethodGet, "/api/v1/agents/codex/plugins") {
		return
	}
	overview, err := c.Svc.Overview(r.Context())
	if err != nil {
		writeCodexPluginError(w, r, err)
		return
	}
	out := CodexPluginsOverviewResponse{
		Installed:    codexPluginDTOs(overview.Installed),
		Marketplaces: make([]CodexMarketplaceDTO, 0, len(overview.Marketplaces)),
		LoadErrors:   append([]string{}, overview.LoadErrors...),
	}
	for _, marketplace := range overview.Marketplaces {
		out.Marketplaces = append(out.Marketplaces, CodexMarketplaceDTO{
			Name:        marketplace.Name,
			DisplayName: marketplace.DisplayName,
			Path:        marketplace.Path,
			PluginCount: marketplace.PluginCount,
			Installed:   marketplace.Installed,
		})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *CodexPluginsController) search(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, http.MethodGet, "/api/v1/agents/codex/plugins/search") {
		return
	}
	query := r.URL.Query()
	limit, _ := strconv.Atoi(query.Get("limit"))
	page, err := c.Svc.Search(r.Context(), query.Get("q"), query.Get("cursor"), limit)
	if err != nil {
		writeCodexPluginError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CodexPluginSearchResponse{Plugins: codexPluginDTOs(page.Plugins), NextCursor: page.NextCursor})
}

func (c *CodexPluginsController) detail(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, http.MethodGet, "/api/v1/agents/codex/plugins/detail") {
		return
	}
	query := r.URL.Query()
	detail, err := c.Svc.Detail(r.Context(), codexplugins.PluginRef{
		ID: query.Get("id"), MarketplacePath: query.Get("marketplacePath"), RemoteID: query.Get("remoteId"),
	})
	if err != nil {
		writeCodexPluginError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CodexPluginDetailResponse{
		Plugin:      codexPluginDTO(detail.Plugin),
		Description: detail.Description,
		Skills:      nonNil(detail.Skills),
		MCPServers:  nonNil(detail.MCPServers),
		Apps:        nonNil(detail.Apps),
		Hooks:       nonNil(detail.Hooks),
	})
}

func (c *CodexPluginsController) install(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, http.MethodPost, "/api/v1/agents/codex/plugins/install") {
		return
	}
	var req CodexPluginRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	apps, err := c.Svc.Install(r.Context(), codexplugins.PluginRef(req))
	if err != nil {
		writeCodexPluginError(w, r, err)
		return
	}
	out := CodexPluginInstallResponse{AppsNeedingAuth: make([]CodexPluginAppDTO, 0, len(apps))}
	for _, app := range apps {
		out.AppsNeedingAuth = append(out.AppsNeedingAuth, CodexPluginAppDTO{Name: app.Name, InstallURL: app.InstallURL})
	}
	envelope.WriteJSON(w, http.StatusOK, out)
}

func (c *CodexPluginsController) uninstall(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, http.MethodPost, "/api/v1/agents/codex/plugins/uninstall") {
		return
	}
	var req CodexPluginRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if err := c.Svc.Uninstall(r.Context(), codexplugins.PluginRef(req)); err != nil {
		writeCodexPluginError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CodexPluginOKResponse{OK: true})
}

func (c *CodexPluginsController) addMarketplace(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, http.MethodPost, "/api/v1/agents/codex/marketplaces") {
		return
	}
	var req AddCodexMarketplaceRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	added, err := c.Svc.AddMarketplace(r.Context(), req.Source, req.Ref)
	if err != nil {
		writeCodexPluginError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, AddCodexMarketplaceResponse{Name: added.Name, AlreadyAdded: added.AlreadyAdded})
}

func (c *CodexPluginsController) removeMarketplace(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, http.MethodPost, "/api/v1/agents/codex/marketplaces/remove") {
		return
	}
	var req CodexMarketplaceRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	if err := c.Svc.RemoveMarketplace(r.Context(), req.Name); err != nil {
		writeCodexPluginError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CodexPluginOKResponse{OK: true})
}

func (c *CodexPluginsController) upgradeMarketplaces(w http.ResponseWriter, r *http.Request) {
	if !c.ready(w, r, http.MethodPost, "/api/v1/agents/codex/marketplaces/upgrade") {
		return
	}
	var req CodexMarketplaceRequest
	if !decodeConversationBody(w, r, &req) {
		return
	}
	upgraded, err := c.Svc.UpgradeMarketplaces(r.Context(), req.Name)
	if err != nil {
		writeCodexPluginError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, UpgradeCodexMarketplacesResponse{Upgraded: nonNil(upgraded.Upgraded), Errors: nonNil(upgraded.Errors)})
}

func writeCodexPluginError(w http.ResponseWriter, r *http.Request, err error) {
	var refusal *ports.CodexPluginRefusal
	switch {
	case errors.Is(err, codexplugins.ErrInvalid):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CODEX_PLUGIN_INVALID", err.Error(), nil)
	case errors.As(err, &refusal):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "CODEX_PLUGIN_REFUSED", refusal.Message, nil)
	default:
		envelope.WriteAPIError(w, r, http.StatusServiceUnavailable, "unavailable", "CODEX_PLUGINS_UNAVAILABLE", err.Error(), nil)
	}
}

func codexPluginDTOs(plugins []ports.CodexPlugin) []CodexPluginDTO {
	out := make([]CodexPluginDTO, 0, len(plugins))
	for _, plugin := range plugins {
		out = append(out, codexPluginDTO(plugin))
	}
	return out
}

func codexPluginDTO(plugin ports.CodexPlugin) CodexPluginDTO {
	return CodexPluginDTO{
		ID:               plugin.ID,
		Name:             plugin.Name,
		DisplayName:      plugin.DisplayName,
		ShortDescription: plugin.ShortDescription,
		Developer:        plugin.Developer,
		Category:         plugin.Category,
		WebsiteURL:       plugin.WebsiteURL,
		Marketplace:      plugin.Marketplace,
		MarketplacePath:  plugin.MarketplacePath,
		RemoteID:         plugin.RemoteID,
		Installed:        plugin.Installed,
		Enabled:          plugin.Enabled,
		InstallPolicy:    plugin.InstallPolicy,
		AuthPolicy:       plugin.AuthPolicy,
		Availability:     plugin.Availability,
		Version:          plugin.Version,
		LocalVersion:     plugin.LocalVersion,
	}
}
