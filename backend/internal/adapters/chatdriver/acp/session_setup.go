package acp

import (
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// implicitWorkspaceDirectories marks a binding whose agent reaches the whole
// workspace root through its own process: child directories need no ACP
// additional-directories support and are not sent on the wire (see
// acpdriver.Config.ImplicitWorkspaceDirectories).
func normalizeAdditionalDirectories(cwd string, directories []string, supported, implicitWorkspace bool) ([]string, error) {
	if len(directories) == 0 {
		return nil, nil
	}
	if !supported && implicitWorkspace {
		return nil, nil
	}
	seen := map[string]struct{}{filepath.Clean(cwd): {}}
	out := make([]string, 0, len(directories))
	for _, directory := range directories {
		if !filepath.IsAbs(directory) {
			return nil, errors.Errorf("additional workspace directory must be absolute, got %q", directory)
		}
		clean := filepath.Clean(directory)
		if _, duplicate := seen[clean]; duplicate {
			continue
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
	}
	if supported {
		return out, nil
	}
	workspace, err := filepath.EvalSymlinks(cwd)
	if err != nil {
		return nil, errors.Errorf("resolve workspace directory: %w", err)
	}
	info, err := os.Stat(workspace)
	if err != nil {
		return nil, errors.Errorf("stat workspace directory: %w", err)
	}
	if !info.IsDir() {
		return nil, errors.Errorf("workspace path must be a directory, got %q", cwd)
	}
	for _, directory := range out {
		relative, err := filepath.Rel(cwd, directory)
		if err != nil || !filepath.IsLocal(relative) {
			return nil, errors.Errorf("ACP agent does not support additional workspace directories outside cwd: %q", directory)
		}
		resolved, err := filepath.EvalSymlinks(directory)
		if err != nil {
			return nil, errors.Errorf("resolve additional workspace directory %q: %w", directory, err)
		}
		info, err := os.Stat(resolved)
		if err != nil {
			return nil, errors.Errorf("stat additional workspace directory %q: %w", directory, err)
		}
		if !info.IsDir() {
			return nil, errors.Errorf("additional workspace path must be a directory, got %q", directory)
		}
		relative, err = filepath.Rel(workspace, resolved)
		if err != nil || !filepath.IsLocal(relative) {
			return nil, errors.Errorf("ACP agent does not support additional workspace directories outside cwd: %q", directory)
		}
	}
	return nil, nil
}

// sessionDirectories is the additional directories a session is created with:
// the workspace's own, plus the binding's optional ones where supported.
func (d *Driver) sessionDirectories(launch LaunchConfig, directories []string, init acpsdk.InitializeResponse) ([]string, error) {
	supported := init.AgentCapabilities.SessionCapabilities.AdditionalDirectories != nil
	if supported && d.cfg.OptionalDirectories != nil {
		directories = append(slices.Clone(directories), d.cfg.OptionalDirectories(launch)...)
	}
	return normalizeAdditionalDirectories(launch.WorkspacePath, directories, supported, d.cfg.ImplicitWorkspaceDirectories)
}

const (
	envBrowserCapability = "AO_BROWSER_CAPABILITY"
	envAgentBrowserURL   = "AO_AGENT_BROWSER_URL"
)

type liveBrowserEnv struct {
	capability string
	remoteURL  string
}

func extractLiveBrowserEnv(env map[string]string) liveBrowserEnv {
	if len(env) == 0 {
		return liveBrowserEnv{}
	}
	return liveBrowserEnv{
		capability: strings.TrimSpace(env[envBrowserCapability]),
		remoteURL:  strings.TrimSpace(env[envAgentBrowserURL]),
	}
}

func isStdioMCPTransport(transport string) bool {
	switch strings.ToLower(strings.TrimSpace(transport)) {
	case "", "stdio":
		return true
	default:
		return false
	}
}

// withLiveBrowserCapability injects the live AO_BROWSER_CAPABILITY into an
// in-memory copy of AO's own stdio MCP server config for local sessions. It
// never mutates the caller's slice or env maps so persisted or forked configs
// remain capability-free.
func withLiveBrowserCapability(configs []ports.ChatMCPServerConfig, env liveBrowserEnv) []ports.ChatMCPServerConfig {
	if env.capability == "" || env.remoteURL != "" || len(configs) == 0 {
		return configs
	}
	hasAO := false
	for _, config := range configs {
		if strings.TrimSpace(config.Name) == "ao" && isStdioMCPTransport(config.Type) {
			hasAO = true
			break
		}
	}
	if !hasAO {
		return configs
	}
	out := make([]ports.ChatMCPServerConfig, len(configs))
	for i, config := range configs {
		out[i] = config
		if strings.TrimSpace(config.Name) == "ao" && isStdioMCPTransport(config.Type) {
			envCopy := make(map[string]string, len(config.Env)+1)
			for key, value := range config.Env {
				envCopy[key] = value
			}
			envCopy[envBrowserCapability] = env.capability
			out[i].Env = envCopy
		}
	}
	return out
}

func normalizeMCPServers(configs []ports.ChatMCPServerConfig, caps acpsdk.McpCapabilities) ([]acpsdk.McpServer, error) {
	if len(configs) == 0 {
		return []acpsdk.McpServer{}, nil
	}
	servers := make([]acpsdk.McpServer, 0, len(configs))
	for _, config := range configs {
		name := strings.TrimSpace(config.Name)
		if name == "" {
			return nil, errors.Errorf("ACP MCP server name is required")
		}
		switch strings.ToLower(strings.TrimSpace(config.Type)) {
		case "", "stdio":
			if strings.TrimSpace(config.Command) == "" {
				return nil, errors.Errorf("ACP MCP server %q requires a command", name)
			}
			// Claude Code skips a server whose args is null rather than [].
			servers = append(servers, acpsdk.McpServer{Stdio: &acpsdk.McpServerStdio{
				Name: name, Command: config.Command, Args: append([]string{}, config.Args...),
				Env: environmentVariables(config.Env),
			}})
		case "http":
			if !caps.Http && config.Relay != nil && strings.TrimSpace(config.Relay.Command) != "" {
				servers = append(servers, acpsdk.McpServer{Stdio: &acpsdk.McpServerStdio{
					Name: name, Command: config.Relay.Command, Args: append([]string{}, config.Relay.Args...),
					Env: environmentVariables(config.Relay.Env),
				}})
				continue
			}
			if !caps.Http {
				return nil, errors.Errorf("ACP agent does not support HTTP MCP server %q", name)
			}
			if strings.TrimSpace(config.URL) == "" {
				return nil, errors.Errorf("ACP MCP server %q requires a URL", name)
			}
			servers = append(servers, acpsdk.McpServer{Http: &acpsdk.McpServerHttpInline{
				Name: name, Type: "http", Url: config.URL, Headers: httpHeaders(config.Headers),
			}})
		case "sse":
			if !caps.Sse {
				return nil, errors.Errorf("ACP agent does not support SSE MCP server %q", name)
			}
			if strings.TrimSpace(config.URL) == "" {
				return nil, errors.Errorf("ACP MCP server %q requires a URL", name)
			}
			servers = append(servers, acpsdk.McpServer{Sse: &acpsdk.McpServerSseInline{
				Name: name, Type: "sse", Url: config.URL, Headers: httpHeaders(config.Headers),
			}})
		default:
			return nil, errors.Errorf("unsupported ACP MCP transport %q for %q", config.Type, name)
		}
	}
	return servers, nil
}

func environmentVariables(values map[string]string) []acpsdk.EnvVariable {
	keys := sortedMapKeys(values)
	out := make([]acpsdk.EnvVariable, 0, len(keys))
	for _, key := range keys {
		out = append(out, acpsdk.EnvVariable{Name: key, Value: values[key]})
	}
	return out
}

func httpHeaders(values map[string]string) []acpsdk.HttpHeader {
	keys := sortedMapKeys(values)
	out := make([]acpsdk.HttpHeader, 0, len(keys))
	for _, key := range keys {
		out = append(out, acpsdk.HttpHeader{Name: key, Value: values[key]})
	}
	return out
}

func sortedMapKeys(values map[string]string) []string {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}
