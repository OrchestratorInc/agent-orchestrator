package browsertool

import (
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/hookutil"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ProjectServer is a dedicated mcp.json entry. Filtered clients can expand
// references to the launch environment. Never serialize its values.
type ProjectServer struct {
	Stdio
	ToolTimeoutMS  int               `json:"toolTimeoutMs,omitempty"`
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
	return hookutil.AtomicWriteFile(path, []byte(s.contents(s.Command)), 0o600)
}

func (s ProjectServer) contents(exe string) string {
	s.Command = exe
	data, _ := json.MarshalIndent(map[string]map[string]ProjectServer{"mcpServers": {"ao": s}}, "", "  ")
	return string(data) + "\n"
}

// Install manages only a complete file that we created, unlike settings
// shared with existing hooks. Do not overwrite, hide, or delete a project's
// own MCP configuration, even if it contains an "ao" entry.
func (s ProjectServer) Install(dir string, managed ...string) error {
	if info, err := os.Lstat(dir); err == nil && !info.IsDir() {
		return nil
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	const name = "mcp.json"
	path := filepath.Join(dir, name)
	var prev string
	if _, err := os.Lstat(path); err == nil {
		raw, ok := hookutil.ReadMarkerFile(path)
		var existing map[string]map[string]ProjectServer
		if !ok || json.Unmarshal([]byte(raw), &existing) != nil {
			return nil
		}
		prev = existing["mcpServers"]["ao"].Command
		if !filepath.IsAbs(prev) || raw != s.contents(prev) {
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
		return hookutil.EnsureWorkspaceGitignore(dir, managed...)
	}
	if err := hookutil.EnsureWorkspaceGitignore(dir, append(managed, name)...); err != nil {
		return err
	}
	if prev == s.Command {
		return nil
	}
	return s.Write(path)
}
