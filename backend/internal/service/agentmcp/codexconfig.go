package agentmcp

import (
	"reflect"
	"regexp"
	"strings"

	"github.com/pelletier/go-toml/v2"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

var errCodexServerNotDeclared = errors.New("this server is not declared in Codex's config.toml as [mcp_servers.<name>]; change it there by hand")

var errCodexEditUnsafe = errors.New("Orchestrator could not change only this server's enabled setting; change it in Codex's config.toml by hand")

var bareTOMLKey = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

type codexConfig struct {
	MCPServers map[string]struct {
		Enabled *bool    `toml:"enabled"`
		URL     string   `toml:"url"`
		Command string   `toml:"command"`
		Args    []string `toml:"args"`
	} `toml:"mcp_servers"`
}

func codexDeclared(text string) map[string]string {
	var cfg codexConfig
	if toml.Unmarshal([]byte(text), &cfg) != nil {
		return nil
	}
	declared := make(map[string]string, len(cfg.MCPServers))
	for name, server := range cfg.MCPServers {
		declared[name] = server.URL
		if server.URL == "" {
			declared[name] = strings.TrimSpace(server.Command + " " + strings.Join(server.Args, " "))
		}
	}
	return declared
}

func setCodexEnabled(text, name string, enabled bool) (string, error) {
	if !bareTOMLKey.MatchString(name) {
		return "", errCodexServerNotDeclared
	}
	lines := strings.SplitAfter(text, "\n")
	header := "[mcp_servers." + name + "]"
	start := -1
	for i, line := range lines {
		if tableKey.Replace(tableHeader(line)) == header {
			start = i
			break
		}
	}
	if start < 0 {
		return "", errCodexServerNotDeclared
	}
	end := len(lines)
	for i := start + 1; i < len(lines); i++ {
		if strings.HasPrefix(strings.TrimSpace(lines[i]), "[") {
			end = i
			break
		}
	}
	value := "enabled = false\n"
	if enabled {
		value = "enabled = true\n"
	}
	replaced := false
	for i := start + 1; i < end; i++ {
		key, _, ok := strings.Cut(lines[i], "=")
		if ok && strings.TrimSpace(key) == "enabled" {
			lines[i] = value
			replaced = true
			break
		}
	}
	if !replaced {
		at := end
		for at > start+1 && strings.TrimSpace(lines[at-1]) == "" {
			at--
		}
		if !strings.HasSuffix(lines[at-1], "\n") {
			lines[at-1] += "\n"
		}
		lines = append(lines[:at], append([]string{value}, lines[at:]...)...)
	}
	out := strings.Join(lines, "")
	var before, after map[string]any
	if err := toml.Unmarshal([]byte(text), &before); err != nil {
		return "", err
	}
	if err := toml.Unmarshal([]byte(out), &after); err != nil {
		return "", errCodexEditUnsafe
	}
	servers, _ := before["mcp_servers"].(map[string]any)
	server, _ := servers[name].(map[string]any)
	if server == nil {
		return "", errCodexServerNotDeclared
	}
	server["enabled"] = enabled
	if !reflect.DeepEqual(before, after) {
		return "", errCodexEditUnsafe
	}
	return out, nil
}

var tableKey = strings.NewReplacer(" ", "", "\t", "", `"`, "", "'", "")

func addCodexURL(text, name, url string) (string, error) {
	value, err := toml.Marshal(map[string]string{"url": url})
	if err != nil {
		return "", err
	}
	entry := "[mcp_servers." + name + "]\n" + string(value)
	if text != "" && !strings.HasSuffix(text, "\n") {
		text += "\n"
	}
	if text != "" {
		text += "\n"
	}
	out := text + entry
	var cfg struct {
		MCPServers map[string]struct {
			URL string `toml:"url"`
		} `toml:"mcp_servers"`
	}
	if err := toml.Unmarshal([]byte(out), &cfg); err != nil {
		return "", err
	}
	if cfg.MCPServers[name].URL != url {
		return "", errCodexServerNotDeclared
	}
	return out, nil
}

func tableHeader(line string) string {
	line = strings.TrimSpace(line)
	if i := strings.Index(line, "#"); i >= 0 {
		line = strings.TrimSpace(line[:i])
	}
	return line
}
