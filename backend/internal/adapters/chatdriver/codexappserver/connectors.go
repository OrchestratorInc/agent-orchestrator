package codexappserver

import (
	"context"
	"net/url"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// connectorPageSize is the page size for app/list and mcpServerStatus/list.
const connectorPageSize = 200

// maxConnectorPages bounds one listing; ChatGPT's app directory is about
// 5,000 apps (26 pages), so this leaves room to grow without looping forever
// on a server that keeps returning a cursor.
const maxConnectorPages = 200

// openAICatalogChannel marks OpenAI's own apps in app/list.
const openAICatalogChannel = "DEFAULT_OAI_CATALOG"

var _ ports.CodexConnectorReader = (*accountClient)(nil)

// ListApps pages through app/list: ChatGPT's whole app directory, with the
// account's connected apps marked accessible.
func (c *accountClient) ListApps(ctx context.Context) ([]ports.CodexApp, error) {
	var apps []ports.CodexApp
	var cursor *string
	limit := uint64(connectorPageSize)
	for page := 0; page < maxConnectorPages; page++ {
		var response codexproto.AppsListResponse
		if err := c.conn.request(ctx, codexproto.MethodAppList, codexproto.AppsListParams{Cursor: cursor, Limit: &limit}, &response); err != nil {
			return nil, err
		}
		for _, info := range response.Data {
			apps = append(apps, codexApp(info))
		}
		if response.NextCursor == nil || *response.NextCursor == "" {
			break
		}
		cursor = response.NextCursor
	}
	return apps, nil
}

func codexApp(info codexproto.AppInfo) ports.CodexApp {
	app := ports.CodexApp{
		ID:         info.ID,
		Name:       info.Name,
		Accessible: info.IsAccessible != nil && *info.IsAccessible,
		Enabled:    info.IsEnabled == nil || *info.IsEnabled,
	}
	if info.InstallURL != nil {
		app.InstallURL = chatGPTPage(*info.InstallURL)
	}
	if info.DistributionChannel != nil && *info.DistributionChannel == openAICatalogChannel {
		app.OpenAICatalog = true
	}
	return app
}

// chatGPTPage keeps a link only when it is an https page on chatgpt.com, the
// one site Orchestrator opens a ChatGPT app's page from.
func chatGPTPage(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host != "chatgpt.com" || u.User != nil {
		return ""
	}
	return u.String()
}

// ListMCPServers pages through mcpServerStatus/list with tools and auth only.
func (c *accountClient) ListMCPServers(ctx context.Context) ([]ports.CodexMCPServer, error) {
	var servers []ports.CodexMCPServer
	var cursor *string
	limit := uint64(connectorPageSize)
	detail := codexproto.McpServerStatusDetailToolsAndAuthOnly
	for page := 0; page < maxConnectorPages; page++ {
		var response codexproto.ListMcpServerStatusResponse
		params := codexproto.ListMcpServerStatusParams{Cursor: cursor, Limit: &limit, Detail: &detail}
		if err := c.conn.request(ctx, codexproto.MethodMcpServerStatusList, params, &response); err != nil {
			return nil, err
		}
		for _, status := range response.Data {
			servers = append(servers, ports.CodexMCPServer{Name: status.Name, Auth: ports.CodexMCPAuth(status.AuthStatus), Tools: len(status.Tools)})
		}
		if response.NextCursor == nil || *response.NextCursor == "" {
			break
		}
		cursor = response.NextCursor
	}
	return servers, nil
}
