package sessionmanager

import (
	"context"
	"maps"
	"path/filepath"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// SessionConnectorsInput names the session that asks for the tool servers of its connectors.
type SessionConnectorsInput struct {
	SessionID string
	ProjectID domain.ProjectID
	Harness   domain.AgentHarness
	Workspace string
	Env       map[string]string
}

// SetSessionConnectors supplies the connectors a new session gets after the ao tool server.
func (m *Manager) SetSessionConnectors(servers func(context.Context, SessionConnectorsInput) []ports.ChatMCPServerConfig) {
	m.connectorsMu.Lock()
	defer m.connectorsMu.Unlock()
	m.connectors = servers
}

func (m *Manager) sessionConnectors(ctx context.Context, in SessionConnectorsInput) []ports.ChatMCPServerConfig {
	m.connectorsMu.Lock()
	servers := m.connectors
	m.connectorsMu.Unlock()
	if servers == nil || in.SessionID == "" {
		return nil
	}
	return servers(ctx, in)
}

func (m *Manager) sessionMCPServers(ctx context.Context, harness domain.AgentHarness, kind domain.SessionKind, projectID domain.ProjectID, workspace string, env map[string]string) []ports.ChatMCPServerConfig {
	servers := m.aoMCPServers(ctx, harness, kind, env)
	if harness == domain.HarnessUnreal {
		return nil
	}
	return append(servers, m.connectorServers(ctx, harness, projectID, workspace, env)...)
}

func (m *Manager) connectorServers(ctx context.Context, harness domain.AgentHarness, projectID domain.ProjectID, workspace string, env map[string]string) []ports.ChatMCPServerConfig {
	connectors := m.sessionConnectors(ctx, SessionConnectorsInput{
		SessionID: env[EnvSessionID], ProjectID: projectID, Harness: harness, Workspace: workspace, Env: env,
	})
	if len(connectors) == 0 {
		return nil
	}
	executable, err := m.executable()
	if err != nil || !filepath.IsAbs(executable) {
		m.logger.Warn("session gets no connectors: the ao executable is not available")
		return nil
	}
	servers := make([]ports.ChatMCPServerConfig, 0, len(connectors))
	command, args := mcpServerCommand(executable)
	for _, connector := range connectors {
		via := ports.ChatMCPServerConfig{Name: connector.Name, Type: "stdio", Command: command, Args: args, Env: map[string]string{
			mcpserver.EnvRelayURL: connector.URL, mcpserver.EnvRelayAuthorization: connector.Headers["Authorization"],
		}}
		if connector.Type == "stdio" {
			via.Env = map[string]string{mcpserver.EnvLaunchURL: connector.URL, mcpserver.EnvRelayAuthorization: connector.Headers["Authorization"]}
			connector = via
		} else {
			connector.Relay = &via
		}
		servers = append(servers, connector)
	}
	return servers
}

func (m *Manager) browserRunCommand(ctx context.Context, id domain.SessionID, env map[string]string) string {
	if env[EnvBrowserCapability] == "" {
		return ""
	}
	return m.browserExecutable(ctx, id, env)
}

func (m *Manager) browserExecutable(ctx context.Context, id domain.SessionID, env map[string]string) string {
	if id == "" || env[EnvSessionID] != string(id) || env[EnvAgentBrowserURL] != "" || !m.browserScriptsAvailable(ctx) {
		return ""
	}
	exe, err := m.executable()
	if err != nil || !filepath.IsAbs(exe) {
		return ""
	}
	return exe
}

func (m *Manager) terminalConnectors(ctx context.Context, agent ports.Agent, harness domain.AgentHarness, id domain.SessionID, projectID domain.ProjectID, workspace string, argv []string, env map[string]string) []string {
	adapter, ok := agent.(ports.AgentConnectorArgs)
	dir := m.systemPromptDir(id)
	if !ok || len(argv) == 0 || dir == "" {
		return argv
	}
	servers := m.connectorServers(ctx, harness, projectID, workspace, env)
	// Terminal sessions do not get the full AO tool catalog. The child reads
	// its capability from the environment, never from the connector config.
	if exe := m.browserRunCommand(ctx, id, env); exe != "" {
		servers = append([]ports.ChatMCPServerConfig{{
			Name: "ao", Type: "stdio", Command: exe, Args: []string{"mcp", "--browser-run-only"},
		}}, servers...)
	}
	if len(servers) == 0 {
		return argv
	}
	token := ""
	for _, server := range servers {
		for _, value := range []string{server.Headers["Authorization"], server.Env[mcpserver.EnvRelayAuthorization]} {
			if bearer, found := strings.CutPrefix(value, "Bearer "); found {
				token = bearer
			}
		}
	}
	args, extra, err := adapter.ConnectorArgs(ctx, servers, token, filepath.Join(dir, "connectors.json"))
	if err != nil {
		m.logger.Warn("terminal session gets no connectors", "session", id, "error", err)
		return argv
	}
	maps.Copy(env, extra)
	return slices.Concat(argv[:1], args, argv[1:])
}
