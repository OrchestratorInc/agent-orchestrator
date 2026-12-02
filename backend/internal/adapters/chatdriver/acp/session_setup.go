package acp

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/errid"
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
			return nil, withACPFact(errid.ChatdriverAcpCauseDirectoryInvalid, fmt.Errorf("additional workspace directory must be absolute, got %q", directory))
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
		return nil, fmt.Errorf("resolve workspace directory: %w", err)
	}
	info, err := os.Stat(workspace)
	if err != nil {
		return nil, fmt.Errorf("stat workspace directory: %w", err)
	}
	if !info.IsDir() {
		return nil, withACPFact(errid.ChatdriverAcpCauseDirectoryInvalid, fmt.Errorf("workspace path must be a directory, got %q", cwd))
	}
	for _, directory := range out {
		relative, err := filepath.Rel(cwd, directory)
		if err != nil || !filepath.IsLocal(relative) {
			return nil, withACPFact(errid.ChatdriverAcpCauseCapabilityUnavailable, fmt.Errorf("ACP agent does not support additional workspace directories outside cwd: %q", directory))
		}
		resolved, err := filepath.EvalSymlinks(directory)
		if err != nil {
			return nil, fmt.Errorf("resolve additional workspace directory %q: %w", directory, err)
		}
		info, err := os.Stat(resolved)
		if err != nil {
			return nil, fmt.Errorf("stat additional workspace directory %q: %w", directory, err)
		}
		if !info.IsDir() {
			return nil, withACPFact(errid.ChatdriverAcpCauseDirectoryInvalid, fmt.Errorf("additional workspace path must be a directory, got %q", directory))
		}
		relative, err = filepath.Rel(workspace, resolved)
		if err != nil || !filepath.IsLocal(relative) {
			return nil, withACPFact(errid.ChatdriverAcpCauseCapabilityUnavailable, fmt.Errorf("ACP agent does not support additional workspace directories outside cwd: %q", directory))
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

func normalizeMCPServers(configs []ports.ChatMCPServerConfig, caps acpsdk.McpCapabilities) ([]acpsdk.McpServer, error) {
	if len(configs) == 0 {
		return []acpsdk.McpServer{}, nil
	}
	servers := make([]acpsdk.McpServer, 0, len(configs))
	for _, config := range configs {
		name := strings.TrimSpace(config.Name)
		if name == "" {
			return nil, withACPFact(errid.ChatdriverAcpCauseMCPServerInvalid, fmt.Errorf("ACP MCP server name is required"))
		}
		switch strings.ToLower(strings.TrimSpace(config.Type)) {
		case "", "stdio":
			if strings.TrimSpace(config.Command) == "" {
				return nil, withACPFact(errid.ChatdriverAcpCauseMCPServerInvalid, fmt.Errorf("ACP MCP server %q requires a command", name))
			}
			// Claude Code skips a server whose args is null rather than [].
			servers = append(servers, acpsdk.McpServer{Stdio: &acpsdk.McpServerStdio{
				Name: name, Command: config.Command, Args: append([]string{}, config.Args...),
				Env: environmentVariables(config.Env),
			}})
		case "http":
			if !caps.Http {
				return nil, withACPFact(errid.ChatdriverAcpCauseCapabilityUnavailable, fmt.Errorf("ACP agent does not support HTTP MCP server %q", name))
			}
			if strings.TrimSpace(config.URL) == "" {
				return nil, withACPFact(errid.ChatdriverAcpCauseMCPServerInvalid, fmt.Errorf("ACP MCP server %q requires a URL", name))
			}
			servers = append(servers, acpsdk.McpServer{Http: &acpsdk.McpServerHttpInline{
				Name: name, Type: "http", Url: config.URL, Headers: httpHeaders(config.Headers),
			}})
		case "sse":
			if !caps.Sse {
				return nil, withACPFact(errid.ChatdriverAcpCauseCapabilityUnavailable, fmt.Errorf("ACP agent does not support SSE MCP server %q", name))
			}
			if strings.TrimSpace(config.URL) == "" {
				return nil, withACPFact(errid.ChatdriverAcpCauseMCPServerInvalid, fmt.Errorf("ACP MCP server %q requires a URL", name))
			}
			servers = append(servers, acpsdk.McpServer{Sse: &acpsdk.McpServerSseInline{
				Name: name, Type: "sse", Url: config.URL, Headers: httpHeaders(config.Headers),
			}})
		default:
			return nil, withACPFact(errid.ChatdriverAcpCauseMCPServerInvalid, fmt.Errorf("unsupported ACP MCP transport %q for %q", config.Type, name))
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
