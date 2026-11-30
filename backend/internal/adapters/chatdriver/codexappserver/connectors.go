package codexappserver

import (
	"context"
	"fmt"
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
	limit := uint64(connectorPageSize)
	err := listPages(codexproto.MethodAppList, func(cursor *string) (*string, error) {
		var response codexproto.AppsListResponse
		if err := c.conn.request(ctx, codexproto.MethodAppList, codexproto.AppsListParams{Cursor: cursor, Limit: &limit}, &response); err != nil {
			return nil, err
		}
		for _, info := range response.Data {
			apps = append(apps, codexApp(info))
		}
		return response.NextCursor, nil
	})
	if err != nil {
		return nil, err
	}
	return apps, nil
}

// listPages calls fetch with each page's cursor, starting with none, until a
// page has no next cursor. A cursor the server already gave, or more than
// maxConnectorPages pages, is an error rather than a list cut short.
func listPages(method string, fetch func(cursor *string) (next *string, err error)) error {
	seen := map[string]struct{}{}
	var cursor *string
	for page := 0; page < maxConnectorPages; page++ {
		next, err := fetch(cursor)
		if err != nil {
			return err
		}
		if next == nil || *next == "" {
			return nil
		}
		if _, repeated := seen[*next]; repeated {
			return fmt.Errorf("codex: %s returned the same page twice", method)
		}
		seen[*next] = struct{}{}
		cursor = next
	}
	return fmt.Errorf("codex: %s has more than %d pages", method, maxConnectorPages)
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
	limit := uint64(connectorPageSize)
	detail := codexproto.McpServerStatusDetailToolsAndAuthOnly
	err := listPages(codexproto.MethodMcpServerStatusList, func(cursor *string) (*string, error) {
		var response codexproto.ListMcpServerStatusResponse
		params := codexproto.ListMcpServerStatusParams{Cursor: cursor, Limit: &limit, Detail: &detail}
		if err := c.conn.request(ctx, codexproto.MethodMcpServerStatusList, params, &response); err != nil {
			return nil, err
		}
		for _, status := range response.Data {
			servers = append(servers, ports.CodexMCPServer{Name: status.Name, Auth: ports.CodexMCPAuth(status.AuthStatus), Tools: len(status.Tools)})
		}
		return response.NextCursor, nil
	})
	if err != nil {
		return nil, err
	}
	return servers, nil
}
