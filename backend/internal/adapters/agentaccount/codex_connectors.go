package agentaccount

import (
	"context"
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// codexConnectorsTimeout bounds one read. A fresh app-server fetches
// ChatGPT's whole app directory (about 5,000 apps) before its first page,
// which took about 50 s against a real account.
const codexConnectorsTimeout = 100 * time.Second

// codexAppsBridge is the MCP server Codex runs to bring the connected ChatGPT
// apps into a session; the apps are listed themselves, so it is not.
const codexAppsBridge = "codex_apps"

// errCodexConnectorsUnsupported means the installed Codex cannot list apps.
var errCodexConnectorsUnsupported = errors.New("codex: this Codex cannot list apps or MCP servers")

// Connectors lists home's connected ChatGPT apps, OpenAI's own apps it has
// not connected, and the MCP servers its configuration adds, through Codex's
// app-server. A failed app read still returns the MCP servers, and the other
// way round, with the failure as the error.
func (c *Codex) Connectors(ctx context.Context, home string) (domain.AgentConnectorSet, error) {
	ctx, cancel := context.WithTimeout(ctx, codexConnectorsTimeout)
	defer cancel()
	client, err := c.open(ctx, home)
	if err != nil {
		return domain.AgentConnectorSet{}, err
	}
	defer func() { _ = client.Close() }()
	reader, ok := client.(ports.CodexConnectorReader)
	if !ok {
		return domain.AgentConnectorSet{}, errCodexConnectorsUnsupported
	}
	var set domain.AgentConnectorSet
	apps, appsErr := reader.ListApps(ctx)
	if appsErr == nil {
		set.Connectors, set.Suggested = codexAppConnectors(apps)
	}
	servers, serversErr := reader.ListMCPServers(ctx)
	if serversErr == nil {
		set.MCPServers = codexMCPServers(servers)
	}
	if err := ctx.Err(); err != nil {
		// Out of time: keep what was read before the deadline, and say why the
		// rest is missing.
		return set, err
	}
	if appsErr != nil && serversErr != nil {
		return domain.AgentConnectorSet{}, errors.Join(appsErr, serversErr)
	}
	return set, errors.Join(appsErr, serversErr)
}

// codexAppConnectors splits ChatGPT's directory into the account's connected
// apps and OpenAI's own apps it could connect, leaving out the thousands of
// third-party apps it has not.
func codexAppConnectors(apps []ports.CodexApp) (connected, suggested []domain.AgentConnector) {
	for _, app := range apps {
		connector := domain.AgentConnector{Name: app.Name, ConnectURL: app.InstallURL}
		switch {
		case app.Accessible && app.Enabled:
			connector.Status = domain.AgentConnectorConnected
			connected = append(connected, connector)
		case app.Accessible:
			connector.Status = domain.AgentConnectorDisabled
			connected = append(connected, connector)
		case app.OpenAICatalog:
			connector.Status = domain.AgentConnectorAvailable
			suggested = append(suggested, connector)
		}
	}
	sortConnectors(connected)
	sortConnectors(suggested)
	return connected, suggested
}

func codexMCPServers(servers []ports.CodexMCPServer) []domain.AgentMCPServer {
	out := make([]domain.AgentMCPServer, 0, len(servers))
	for _, server := range servers {
		if server.Name == codexAppsBridge {
			continue
		}
		status := domain.AgentConnectorUnknown
		switch {
		case server.Auth == ports.CodexMCPAuthNotLoggedIn:
			status = domain.AgentConnectorNeedsAuth
		case server.Tools > 0:
			status = domain.AgentConnectorConnected
		}
		out = append(out, domain.AgentMCPServer{Name: server.Name, Status: status, Tools: server.Tools})
	}
	sort.SliceStable(out, func(i, j int) bool { return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name) })
	return out
}

func sortConnectors(connectors []domain.AgentConnector) {
	sort.SliceStable(connectors, func(i, j int) bool {
		return strings.ToLower(connectors[i].Name) < strings.ToLower(connectors[j].Name)
	})
}
