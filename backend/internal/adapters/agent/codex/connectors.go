package codex

import (
	"context"
	"encoding/json"
	"maps"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ConnectorArgs returns the config overrides that give Codex the tool servers; the token goes in the environment.
func (p *Plugin) ConnectorArgs(_ context.Context, servers []ports.ChatMCPServerConfig, token, _ string) (args []string, env map[string]string, err error) {
	set := func(key string, value any) {
		if raw, encodeErr := json.Marshal(value); encodeErr == nil {
			args = append(args, "-c", key+"="+string(raw))
		} else {
			err = encodeErr
		}
	}
	for _, server := range servers {
		base := "mcp_servers." + server.Name
		if server.Type == "http" {
			set(base+".url", server.URL)
			set(base+".bearer_token_env_var", config.EnvConnectorToken)
			continue
		}
		set(base+".command", server.Command)
		set(base+".args", append([]string{}, server.Args...))
		if server.Name == "ao" {
			// Codex filters stdio children. Pass names only, and allow the
			// same ten-minute script deadline plus slack as in Chat.
			set(base+".env_vars", []string{"AO_SESSION_ID", "AO_RUN_FILE", "AO_DATA_DIR", "AO_BROWSER_CAPABILITY", config.EnvBrowserScripts, "AO_AGENT_BROWSER_URL"})
			set(base+".tool_timeout_sec", 630)
			continue
		}
		for _, name := range slices.Sorted(maps.Keys(server.Env)) {
			if server.Env[name] != "Bearer "+token {
				set(base+".env."+name, server.Env[name])
			}
		}
		set(base+".env_vars", []string{config.EnvConnectorToken})
	}
	return args, map[string]string{config.EnvConnectorToken: token}, err
}
