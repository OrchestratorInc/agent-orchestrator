package browsertool

import "encoding/json"

// Stdio is the common local server shape. It deliberately has no environment
// or headers field. In particular, no capability is copied to a config file,
// argv, or a provider's saved session metadata.
type Stdio struct {
	Command string   `json:"command"`
	Args    []string `json:"args"`
	Timeout int      `json:"timeout,omitempty"`
}

func Server(exe string) Stdio {
	return Stdio{Command: exe, Args: []string{"mcp", "--browser-run-only"}}
}

// InlineArgs adds a temporary server without replacing existing settings.
// Qwen and Copilot accept a tool timeout in milliseconds.
func InlineArgs(flag, exe string) []string {
	if exe == "" {
		return nil
	}
	server := Server(exe)
	server.Timeout = 630_000
	data, _ := json.Marshal(map[string]map[string]Stdio{"mcpServers": {"ao": server}})
	return []string{flag, string(data)}
}

// Amp takes a bare server map in both interactive and execute mode.
func AmpArgs(exe string) []string {
	if exe == "" {
		return nil
	}
	data, _ := json.Marshal(map[string]Stdio{"ao": Server(exe)})
	return []string{"--mcp-config", string(data)}
}
