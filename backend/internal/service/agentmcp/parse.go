package agentmcp

import (
	"encoding/json"
	"os"
	"regexp"
	"strings"
)

var claudeListLine = regexp.MustCompile(`^(.+?): (.+?)(?: \((HTTP|SSE|WebSocket)\))? - (✔|✗|!|-|⏸) (.+)$`)

func parseClaudeList(out string) []Server {
	var servers []Server
	for _, line := range strings.Split(out, "\n") {
		m := claudeListLine.FindStringSubmatch(strings.TrimSpace(line))
		if m == nil {
			continue
		}
		name, target, kind, text := m[1], m[2], strings.ToLower(m[3]), m[5]
		s := Server{Name: name, Target: target, Source: SourceUser, Transport: "stdio", Detail: text}
		switch {
		case strings.HasPrefix(name, "plugin:"):
			s.Source = SourcePlugin
			if parts := strings.SplitN(name, ":", 3); len(parts) == 3 {
				s.Plugin = parts[1]
			}
		case strings.HasPrefix(name, "claude.ai "):
			s.Source = SourceClaudeAI
		}
		if kind != "" {
			s.Transport = kind
		} else if strings.HasPrefix(target, "https://") || strings.HasPrefix(target, "http://") {
			s.Transport = "http"
		}
		switch m[4] {
		case "✔":
			s.Status = StatusConnected
		case "✗":
			s.Status = StatusFailed
		case "!":
			s.Status = StatusFailed
			if strings.Contains(strings.ToLower(text), "auth") {
				s.Status = StatusNeedsAuth
			}
		case "⏸":
			s.Status = StatusPending
		default:
			s.Status = StatusUnchecked
		}
		remote := s.Transport != "stdio"
		s.CanRemove = s.Source == SourceUser
		s.CanSignIn = s.Status == StatusNeedsAuth && remote && s.Source != SourceClaudeAI
		s.CanSignOut = s.Status == StatusConnected && remote && s.Source != SourceClaudeAI
		servers = append(servers, s)
	}
	return servers
}

type codexListed struct {
	Name       string `json:"name"`
	Enabled    bool   `json:"enabled"`
	AuthStatus string `json:"auth_status"`
	Transport  struct {
		Type    string   `json:"type"`
		Command string   `json:"command"`
		Args    []string `json:"args"`
		URL     string   `json:"url"`
	} `json:"transport"`
}

func parseCodexList(out []byte, declared map[string]string) ([]Server, error) {
	var listed []codexListed
	if err := json.Unmarshal(out, &listed); err != nil {
		return nil, err
	}
	servers := make([]Server, 0, len(listed))
	for _, l := range listed {
		s := Server{Name: l.Name, Source: SourcePlugin, Transport: "stdio", Status: StatusOn}
		target, isDeclared := declared[l.Name]
		if isDeclared {
			s.Source = SourceUser
		}
		if l.Transport.URL != "" {
			s.Transport, s.Target = "http", l.Transport.URL
		} else {
			s.Target = strings.TrimSpace(l.Transport.Command + " " + strings.Join(l.Transport.Args, " "))
		}
		enabled := l.Enabled
		s.Enabled = &enabled
		switch {
		case !l.Enabled:
			s.Status = StatusOff
		case l.AuthStatus == "not_logged_in":
			s.Status = StatusNeedsAuth
		}
		shared := isDeclared && target == s.Target
		s.CanRemove, s.CanToggle = shared, shared
		s.CanSignIn = l.AuthStatus == "not_logged_in"
		s.CanSignOut = l.AuthStatus == "o_auth"
		servers = append(servers, s)
	}
	return servers, nil
}

func claudeSharedTargets(path string) map[string]string {
	text, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var cfg struct {
		MCPServers map[string]struct {
			URL     string   `json:"url"`
			Command string   `json:"command"`
			Args    []string `json:"args"`
		} `json:"mcpServers"`
	}
	if json.Unmarshal(text, &cfg) != nil {
		return nil
	}
	targets := make(map[string]string, len(cfg.MCPServers))
	for name, server := range cfg.MCPServers {
		if server.URL != "" {
			targets[name] = server.URL
			continue
		}
		targets[name] = strings.TrimSpace(server.Command + " " + strings.Join(server.Args, " "))
	}
	return targets
}
