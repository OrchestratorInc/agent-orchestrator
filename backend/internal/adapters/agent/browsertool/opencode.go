// Package browsertool builds per-launch configuration for a session's browser
// tool. Credentials are inherited by the child process, never serialized.
package browsertool

// Local is the stdio server format used by OpenCode and its forks.
type Local struct {
	Type    string   `json:"type"`
	Command []string `json:"command"`
	Timeout int      `json:"timeout"`
}

func OpenCodeServers(exe string) map[string]Local {
	if exe == "" {
		return nil
	}
	return map[string]Local{"ao": {
		Type: "local", Command: []string{exe, "mcp", "--browser-run-only"}, Timeout: 630_000,
	}}
}
