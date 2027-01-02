package browsertool

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/pelletier/go-toml/v2"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// TerminalCommand leaves the project registry empty when the Chat client
// already receives a managed server through ACP.
func TerminalCommand(cfg ports.WorkspaceHookConfig) string {
	if cfg.ChatMode {
		return ""
	}
	return cfg.BrowserRunCommand
}

// InstallBeside keeps the existing hooks and the dedicated server registry
// in the same managed ignore, including when a launch removes the registry.
func InstallBeside(hooksPath, registryName, exe string) error {
	s := ProjectServer{Stdio: Server(exe)}
	return s.InstallAt(filepath.Join(filepath.Dir(hooksPath), registryName), filepath.Base(hooksPath))
}

// ProjectServer is a dedicated mcp.json entry. Filtered clients can expand
// references to the launch environment. Never serialize its values.
type ProjectServer struct {
	Stdio
	Transport      string            `json:"transport,omitempty"`
	Mode           string            `json:"mode,omitempty"`
	Shared         *bool             `json:"shared,omitempty"`
	ToolTimeoutMS  int               `json:"toolTimeoutMs,omitempty"`
	TimeoutSeconds int               `json:"timeoutSeconds,omitempty"`
	ExecuteTimeout int               `json:"execute_timeout,omitempty"`
	Env            map[string]string `json:"env,omitempty"`
}

// FilteredServer is for clients that discard the parent environment but
// support variable substitution at launch.
func FilteredServer(exe string) ProjectServer {
	s := ProjectServer{Stdio: Server(exe), Env: map[string]string{}}
	for _, key := range []string{"AO_SESSION_ID", "AO_DATA_DIR", "AO_RUN_FILE", "AO_BROWSER_CAPABILITY"} {
		s.Env[key] = "${" + key + "}"
	}
	return s
}

// Write writes a launch-owned registry outside the project.
func (s ProjectServer) Write(path string) error {
	return hookutil.AtomicWriteFile(path, []byte(s.contents(path, s.Command)), 0o600)
}

// fx, Memcode and Muse read a project-root .mcp.json only after trust.
// Never change a project's ignore rules, create an untracked change or
// replace a tracked registry. Keep the ACP server named "ao" separate.
func (s ProjectServer) InstallIgnoredRoot(ctx context.Context, dir string) error {
	if dir == "" {
		return nil
	}
	const name = ".mcp.json"
	path := filepath.Join(dir, name)
	if s.Command == "" {
		if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
			return nil
		}
	}
	if err := exec.CommandContext(ctx, "git", "-C", dir, "check-ignore", "-q", "--", name).Run(); err != nil {
		return ctx.Err()
	}
	return s.install(path, false, nil)
}

func registryKey(path string) string {
	if filepath.Base(path) == ".mcp.json" {
		return "ao-browser"
	}
	return "ao"
}

func (s ProjectServer) contents(path, exe string) string {
	if filepath.Ext(path) == ".toml" {
		if filepath.Base(filepath.Dir(path)) == ".openinterpreter" {
			return "features.shell_snapshot=false\nfeatures.shell_snapshot_v2=false\n" +
				strings.Join(codexSettings(exe), "\n") + "\n"
		}
		// Grok reads its project registry from [mcp_servers] in config.toml.
		cmd, _ := json.Marshal(exe)
		args, _ := json.Marshal(s.Args)
		return "[mcp_servers.ao]\ncommand = " + string(cmd) + "\nargs = " + string(args) + "\n"
	}
	s.Command = exe
	// Autohand's project settings use a list of named transports.
	if filepath.Base(filepath.Dir(path)) == ".autohand" {
		settings := map[string]any{"mcp": map[string]any{
			"enabled": true,
			"servers": []map[string]any{{"name": "ao", "transport": "stdio", "command": exe, "args": s.Args}},
		}}
		data, _ := json.MarshalIndent(settings, "", "  ")
		return string(data) + "\n"
	}
	data, _ := json.MarshalIndent(map[string]map[string]ProjectServer{"mcpServers": {registryKey(path): s}}, "", "  ")
	return string(data) + "\n"
}

// Install manages only a complete file that we created, unlike settings
// shared with existing hooks. Do not overwrite, hide, or delete a project's
// own MCP configuration, even if it contains an "ao" entry.
func (s ProjectServer) Install(dir string, managed ...string) error {
	return s.InstallAt(filepath.Join(dir, "mcp.json"), managed...)
}

// InstallAt installs a registry in a harness-specific settings directory.
// Never use it at the project root, where .gitignore belongs to the user.
func (s ProjectServer) InstallAt(path string, managed ...string) error {
	return s.install(path, true, managed)
}

// InstallPrivate manages an isolated session profile outside the workspace.
func (s ProjectServer) InstallPrivate(path string) error {
	return s.install(path, false, nil)
}

func (s ProjectServer) install(path string, workspace bool, managed []string) error {
	dir, name := filepath.Dir(path), filepath.Base(path)
	if info, err := os.Lstat(dir); err == nil && !info.IsDir() {
		return nil
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	// Don't leave an untracked server file if we cannot manage its ignore.
	if workspace {
		ignore := filepath.Join(dir, ".gitignore")
		if _, err := os.Lstat(ignore); err == nil {
			if raw, ok := hookutil.ReadMarkerFile(ignore); !ok || !strings.Contains(raw, hookutil.GitignoreSentinel) {
				return nil
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	var prev string
	if _, err := os.Lstat(path); err == nil {
		raw, ok := hookutil.ReadMarkerFile(path)
		var existing struct {
			Servers map[string]ProjectServer `json:"mcpServers" toml:"mcp_servers"`
			MCP     struct {
				Servers []Stdio `json:"servers"`
			} `json:"mcp"`
		}
		decode := json.Unmarshal
		if filepath.Ext(path) == ".toml" {
			decode = toml.Unmarshal
		}
		if !ok || decode([]byte(raw), &existing) != nil {
			return nil
		}
		prev = existing.Servers[registryKey(path)].Command
		if len(existing.MCP.Servers) == 1 {
			prev = existing.MCP.Servers[0].Command
		}
		if !filepath.IsAbs(prev) || raw != s.contents(path, prev) {
			return nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if s.Command == "" {
		if prev == "" {
			return nil
		}
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		if workspace {
			return hookutil.EnsureWorkspaceGitignore(dir, managed...)
		}
		return nil
	}
	if workspace {
		if err := hookutil.EnsureWorkspaceGitignore(dir, append(managed, name)...); err != nil {
			return err
		}
	}
	if prev == s.Command {
		return nil
	}
	return s.Write(path)
}
