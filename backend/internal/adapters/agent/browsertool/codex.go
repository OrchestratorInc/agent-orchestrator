package browsertool

import "encoding/json"

// CodexArgs configures the restricted server for Codex and Open Interpreter.
// Their stdio launches filter the environment. Forward names only, and leave
// approval policy to the harness. Allow the ten-minute deadline plus slack.
func CodexArgs(exe string) []string {
	if exe == "" {
		return nil
	}
	var args []string
	for _, setting := range codexSettings(exe) {
		args = append(args, "-c", setting)
	}
	return args
}

func codexSettings(exe string) []string {
	quoted, _ := json.Marshal(exe)
	return []string{
		"mcp_servers.ao.command=" + string(quoted),
		`mcp_servers.ao.args=["mcp","--browser-run-only"]`,
		`mcp_servers.ao.env_vars=["AO_SESSION_ID","AO_RUN_FILE","AO_DATA_DIR","AO_BROWSER_CAPABILITY","AO_BROWSER_SCRIPTS","AO_AGENT_BROWSER_URL"]`,
		"mcp_servers.ao.tool_timeout_sec=630",
	}
}
