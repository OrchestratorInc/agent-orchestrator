package agentaccount

import (
	"context"
	"errors"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type connectorsAccountFactory struct {
	ports.CodexAccountClientFactory
	client ports.CodexAccountClient
	home   string
}

func (f *connectorsAccountFactory) Open(_ context.Context, account ports.CodexAccountContext) (ports.CodexAccountClient, error) {
	f.home = account.Home
	return f.client, nil
}

type connectorsAccountClient struct {
	ports.CodexAccountClient
	apps       []ports.CodexApp
	appsErr    error
	servers    []ports.CodexMCPServer
	serversErr error
	closed     bool
	// cancelOnServers ends the read's context during the server read, as a
	// deadline would.
	cancelOnServers context.CancelFunc
}

func (c *connectorsAccountClient) ListApps(context.Context) ([]ports.CodexApp, error) {
	return c.apps, c.appsErr
}

func (c *connectorsAccountClient) ListMCPServers(ctx context.Context) ([]ports.CodexMCPServer, error) {
	if c.cancelOnServers != nil {
		c.cancelOnServers()
		return nil, ctx.Err()
	}
	return c.servers, c.serversErr
}

func (c *connectorsAccountClient) Close() error { c.closed = true; return nil }

// A client without the connector reads, such as an older Codex.
type plainAccountClient struct{ ports.CodexAccountClient }

func (*plainAccountClient) Close() error { return nil }

func TestCodexConnectorsListsConnectedAppsSuggestionsAndServers(t *testing.T) {
	client := &connectorsAccountClient{
		apps: []ports.CodexApp{
			{Name: "Gmail", Accessible: true, Enabled: true, OpenAICatalog: true, InstallURL: "https://chatgpt.com/apps/gmail/x"},
			{Name: "canva", Accessible: true, Enabled: true, InstallURL: "https://chatgpt.com/apps/canva/y"},
			{Name: "Sites", Accessible: true, Enabled: false},
			{Name: "Google Calendar", OpenAICatalog: true, Enabled: true, InstallURL: "https://chatgpt.com/apps/google-calendar/z"},
			{Name: "Some Directory App", Enabled: true, InstallURL: "https://chatgpt.com/apps/some/w"},
		},
		servers: []ports.CodexMCPServer{
			{Name: "openaiDeveloperDocs", Auth: "unsupported", Tools: 5},
			{Name: "codex_apps", Auth: "bearerToken", Tools: 380},
			{Name: "linear", Auth: ports.CodexMCPAuthNotLoggedIn},
			{Name: "codex_app", Auth: "unsupported"},
		},
	}
	factory := &connectorsAccountFactory{client: client}
	set, err := (&Codex{Accounts: factory, DeviceHome: "/device"}).Connectors(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if factory.home != "/device" || !client.closed {
		t.Fatalf("home = %q, closed = %v; want the device home, closed after", factory.home, client.closed)
	}
	want := []domain.AgentConnector{
		{Name: "canva", Status: domain.AgentConnectorConnected, ConnectURL: "https://chatgpt.com/apps/canva/y"},
		{Name: "Gmail", Status: domain.AgentConnectorConnected, ConnectURL: "https://chatgpt.com/apps/gmail/x"},
		{Name: "Sites", Status: domain.AgentConnectorDisabled},
	}
	if len(set.Connectors) != len(want) {
		t.Fatalf("connectors = %+v, want %+v", set.Connectors, want)
	}
	for i := range want {
		if set.Connectors[i] != want[i] {
			t.Fatalf("connectors[%d] = %+v, want %+v", i, set.Connectors[i], want[i])
		}
	}
	if len(set.Suggested) != 1 || set.Suggested[0].Name != "Google Calendar" || set.Suggested[0].Status != domain.AgentConnectorAvailable {
		t.Fatalf("suggested = %+v, want only OpenAI's unconnected Google Calendar", set.Suggested)
	}
	gotServers := map[string]domain.AgentMCPServer{}
	for _, server := range set.MCPServers {
		gotServers[server.Name] = server
	}
	if _, ok := gotServers["codex_apps"]; ok || len(gotServers) != 3 {
		t.Fatalf("servers = %+v, want three without the apps bridge", set.MCPServers)
	}
	if gotServers["openaiDeveloperDocs"].Status != domain.AgentConnectorConnected ||
		gotServers["linear"].Status != domain.AgentConnectorNeedsAuth ||
		gotServers["codex_app"].Status != domain.AgentConnectorUnknown {
		t.Fatalf("server statuses = %+v", gotServers)
	}
}

// A failed app read still lists the MCP servers, with the failure reported.
func TestCodexConnectorsKeepsServersWhenAppsFail(t *testing.T) {
	client := &connectorsAccountClient{
		appsErr: errors.New("apps need a ChatGPT sign-in"),
		servers: []ports.CodexMCPServer{{Name: "blender", Tools: 12}},
	}
	set, err := (&Codex{Accounts: &connectorsAccountFactory{client: client}}).Connectors(context.Background(), "/accounts/key")
	if err == nil || len(set.MCPServers) != 1 || len(set.Connectors) != 0 {
		t.Fatalf("set = %+v, err = %v; want the servers and the app failure", set, err)
	}
}

func TestCodexConnectorsUnsupportedClient(t *testing.T) {
	_, err := (&Codex{Accounts: &connectorsAccountFactory{client: &plainAccountClient{}}}).Connectors(context.Background(), "/h")
	if !errors.Is(err, errCodexConnectorsUnsupported) {
		t.Fatalf("err = %v, want unsupported", err)
	}
}

// A read that runs out of time keeps the apps it read before the deadline and
// reports the deadline.
func TestCodexConnectorsKeepsAppsReadBeforeTheDeadline(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	client := &connectorsAccountClient{
		apps:            []ports.CodexApp{{Name: "Gmail", Accessible: true, Enabled: true}},
		cancelOnServers: cancel,
	}
	set, err := (&Codex{Accounts: &connectorsAccountFactory{client: client}}).Connectors(ctx, "/h")
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want the context's error", err)
	}
	if len(set.Connectors) != 1 || set.Connectors[0].Name != "Gmail" {
		t.Fatalf("connectors = %+v, want the apps read before the deadline", set.Connectors)
	}
}
