package browsertool

import (
	"bytes"
	"encoding/json"
	"path/filepath"
	"reflect"
)

// Stdio is the common local server shape. It deliberately has no environment
// or headers field. In particular, no capability is copied to a config file,
// argv, or a provider's saved session metadata.
type Stdio struct {
	Command string   `json:"command"`
	Args    []string `json:"args"`
	Timeout int      `json:"timeout,omitempty"`
	Type    string   `json:"type,omitempty"`
}

func Server(exe string) Stdio {
	return Stdio{Command: exe, Args: []string{"mcp", "--browser-run-only"}}
}

// UpdateServers manages just the browser-only entry in a project's MCP map.
// An empty command removes it. Never adopt a user's "ao" server, including
// one with custom environment, approval, or other unrecognized settings.
func UpdateServers(settings map[string]any, key string, server Stdio) bool {
	servers, _ := settings[key].(map[string]any)
	if servers == nil {
		if settings == nil || settings[key] != nil || server.Command == "" {
			return false
		}
		servers = make(map[string]any)
		settings[key] = servers
	}
	if value, exists := servers["ao"]; exists {
		data, _ := json.Marshal(value)
		dec := json.NewDecoder(bytes.NewReader(data))
		dec.DisallowUnknownFields()
		var old Stdio
		if dec.Decode(&old) != nil || !filepath.IsAbs(old.Command) || old.Command == server.Command {
			return false
		}
		expected := server
		expected.Command = old.Command
		if !reflect.DeepEqual(old, expected) {
			return false
		}
	} else if server.Command == "" {
		return false
	}
	if server.Command == "" {
		delete(servers, "ao")
		if len(servers) == 0 {
			delete(settings, key)
		}
	} else {
		servers["ao"] = server
	}
	return true
}

// UpdateMCPSettings reconciles the "mcpServers" section of JSON settings
// without decoding the rest of the user's file.
func UpdateMCPSettings(settings map[string]json.RawMessage, server Stdio) bool {
	const key = "mcpServers"
	object := make(map[string]any)
	if raw, exists := settings[key]; exists {
		var servers map[string]any
		dec := json.NewDecoder(bytes.NewReader(raw))
		dec.UseNumber()
		if dec.Decode(&servers) != nil || servers == nil {
			return false
		}
		object[key] = servers
	}
	if !UpdateServers(object, key, server) {
		return false
	}
	if servers, ok := object[key]; ok {
		settings[key], _ = json.Marshal(servers)
	} else {
		delete(settings, key)
	}
	return true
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
