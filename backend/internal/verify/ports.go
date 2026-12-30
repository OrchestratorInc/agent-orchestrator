package verify

import (
	"context"
	"net"
	"slices"
	"strings"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// openPorts are the ports of the running app that other computers can reach:
// its own, and those its Compose project publishes on every address, as
// "5432:5432" does. Docker opens such a port past the machine's own firewall.
func (o *Options) openPorts(ctx context.Context) []string {
	var open []string
	_, port, _ := net.SplitHostPort(address(o.Recipe.URL))
	interfaces, _ := net.InterfaceAddrs()
	for _, network := range interfaces {
		ip, _, err := net.ParseCIDR(network.String())
		if err == nil && ip.IsGlobalUnicast() && listening(ctx, net.JoinHostPort(ip.String(), port)) {
			open = append(open, port)
			break
		}
	}
	if strings.Contains(o.Recipe.Start, "docker") {
		ctx, cancel := context.WithTimeout(ctx, dockerTimeout)
		defer cancel()
		out, _ := aoprocess.CommandContext(ctx, "docker", "ps", "--filter", "label=com.docker.compose.project="+o.project, "--format", "{{.Ports}}").Output()
		open = append(open, publishedToAll(string(out))...)
	}
	slices.Sort(open)
	return slices.Compact(open)
}

// publishedToAll reads the ports that `docker ps` lists, such as
// "127.0.0.1:3000->80/tcp, 0.0.0.0:5432->5432/tcp", and returns those that are
// not kept to this machine.
func publishedToAll(listed string) []string {
	var open []string
	for _, entry := range strings.FieldsFunc(listed, func(r rune) bool { return r == ',' || r == '\n' }) {
		published, _, ok := strings.Cut(strings.TrimSpace(entry), "->")
		if !ok {
			continue
		}
		if host, port, err := net.SplitHostPort(published); err == nil && !loopback(host) {
			open = append(open, port)
		}
	}
	return open
}

func openPortsProblem(ports []string) string {
	return "other computers on this machine's network can reach port " + strings.Join(ports, ", ") +
		` of the app. Keep it to this machine: "127.0.0.1:${AO_VERIFY_PORT:-3000}:3000" in compose.yaml, or let the app listen on 127.0.0.1`
}
