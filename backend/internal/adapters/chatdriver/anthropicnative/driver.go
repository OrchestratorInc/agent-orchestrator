package anthropicnative

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type driver struct{}

func New() ports.ChatDriver { return driver{} }

func (driver) Harness() domain.AgentHarness { return domain.HarnessAnthropicNative }

func (driver) Probe(ctx context.Context) (ports.ChatCapabilities, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if runtime.GOOS == "windows" {
		return nil, fmt.Errorf("%w: private native checkpoints unavailable", ports.ErrChatDriverUnavailable)
	}
	return ports.ChatCapabilities{ports.ChatCapabilityStreaming: true, ports.ChatCapabilityApprovals: true, ports.ChatCapabilityInterrupt: true, ports.ChatCapabilityResume: true, ports.ChatCapabilityTools: true, ports.ChatCapabilitySteer: true}, nil
}

func (driver) SupportsPermissionMode(mode ports.PermissionMode) bool {
	return mode == "" || mode == ports.PermissionModeDefault
}

func sessionClient(env map[string]string) (MessagesClient, string, error) {
	for _, name := range []string{"CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"} {
		if env[name] != "" {
			return MessagesClient{}, "", fmt.Errorf("%w: unsupported native credential or provider selection", ports.ErrChatAuthRequired)
		}
	}
	client := MessagesClient{}
	key := env["ANTHROPIC_API_KEY"]
	router := env["NINEROUTER_BASE_URL"]
	origin := cmp.Or(env["ANTHROPIC_BASE_URL"], router)
	if router != "" || (origin != "" && origin != "https://api.anthropic.com") {
		client.Gateway = origin
		if _, err := client.endpoint(); err != nil {
			return MessagesClient{}, "", err
		}
		if origin != cmp.Or(router, "http://127.0.0.1:20128") {
			return MessagesClient{}, "", fmt.Errorf("%w: gateway origin does not match the router credential", ports.ErrChatAuthRequired)
		}
		key = env["NINEROUTER_API_KEY"]
	}
	if key == "" || strings.HasPrefix(key, "sk-ant-oat") || strings.IndexFunc(key, func(r rune) bool { return r > unicode.MaxASCII || unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 {
		return MessagesClient{}, "", fmt.Errorf("%w: native API key required for the selected origin", ports.ErrChatAuthRequired)
	}
	return client, key, nil
}

func (driver) ValidateEnvironment(ctx context.Context, env map[string]string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	_, _, err := sessionClient(env)
	return err
}

func (d driver) Start(ctx context.Context, cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	return d.open(ctx, cfg, "")
}

func (d driver) Resume(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	if cfg.ReconnectOnly || cfg.ProviderConversationID == "" {
		return nil, ports.ErrChatResumeFailed
	}
	conv, err := d.open(ctx, ports.ChatStartConfig{SessionID: cfg.SessionID, ProviderScopeID: cfg.ProviderScopeID, DataDir: cfg.DataDir, Env: cfg.Env, PrepareEnv: cfg.PrepareEnv, Model: cfg.Model, Effort: cfg.Effort, Permissions: cfg.Permissions, ReadOnly: cfg.ReadOnly, SystemPrompt: cfg.SystemPrompt, MCPServers: cfg.MCPServers}, cfg.ProviderConversationID)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ports.ErrChatResumeFailed, err)
	}
	return conv, nil
}

var activeConversations sync.Map

func (d driver) open(ctx context.Context, cfg ports.ChatStartConfig, id string) (ports.ChatConversation, error) {
	caps, err := d.Probe(ctx)
	if err != nil {
		return nil, err
	}
	if !d.SupportsPermissionMode(cfg.Permissions) {
		return nil, ports.ErrChatPermissionModeUnsupported
	}
	if cfg.ReadOnly || cfg.DisableNetwork || cfg.DisableTools || cfg.Ephemeral || cfg.Effort != "" {
		return nil, ports.ErrChatCapabilityUnavailable
	}
	if cfg.SessionID == "" || !filepath.IsAbs(cfg.DataDir) {
		return nil, errors.New("native chat requires a session and absolute AO data directory")
	}
	scope := sha256.Sum256([]byte(string(cfg.SessionID) + "\x00" + cfg.ProviderScopeID))
	prefix := "an1-" + hex.EncodeToString(scope[:16]) + "-"
	resume := id != ""
	if resume && (!strings.HasPrefix(id, prefix) || !checkpointID.MatchString(id) || len(id) == len(prefix)) {
		return nil, errors.New("provider conversation does not belong to this native session")
	}
	if !resume {
		id = prefix + rand.Text()
	}
	if cfg.PrepareEnv != nil {
		cfg.Env, err = cfg.PrepareEnv(ctx)
		if err != nil {
			return nil, err
		}
	}
	client, key, err := sessionClient(cfg.Env)
	if err != nil {
		return nil, err
	}
	model := cmp.Or(cfg.Model, cfg.Env["ANTHROPIC_MODEL"])
	if model == "" {
		return nil, fmt.Errorf("%w: explicit native model ID required", ports.ErrChatConfigOptionInvalid)
	}
	cmd, err := sessionWaitCommand(cfg)
	if err != nil {
		return nil, err
	}
	if _, loaded := activeConversations.LoadOrStore(id, struct{}{}); loaded {
		return nil, ports.ErrSessionOpenElsewhere
	}
	opened := false
	defer func() {
		if !opened {
			activeConversations.Delete(id)
		}
	}()
	origin, err := client.endpoint()
	if err != nil {
		return nil, err
	}
	if resume {
		history, err := ResumeCheckpoint(ctx, cfg.DataDir, id, origin, model)
		if err != nil {
			return nil, err
		}
		if history[len(history)-1].Role != "assistant" {
			return nil, errors.New("native turn did not finish")
		}
	} else {
		root, err := checkpointRoot(cfg.DataDir, id, origin, model, true)
		if err != nil {
			return nil, err
		}
		if err = root.Close(); err != nil {
			return nil, err
		}
	}
	if err = client.RequireAsyncTools(ctx, key, model); err != nil {
		return nil, fmt.Errorf("%w: %w", ports.ErrChatCapabilityUnavailable, err)
	}
	setup, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	session, err := mcp.NewClient(&mcp.Implementation{Name: "ao-anthropic-native", Version: "1"}, nil).Connect(setup, &mcp.CommandTransport{Command: cmd}, nil)
	if err != nil {
		return nil, err
	}
	tool, err := SessionWaitTool(setup, session)
	if err != nil {
		_ = session.Close()
		return nil, err
	}
	c := newConversation(client, key, cfg.DataDir, id, MessagesRequest{Model: model, MaxTokens: 4096, System: cfg.SystemPrompt}, []Tool{tool}, caps)
	c.release = sync.OnceValue(func() error { defer activeConversations.Delete(id); return session.Close() })
	opened = true
	return c, nil
}

func sessionWaitCommand(cfg ports.ChatStartConfig) (*exec.Cmd, error) {
	var ao *ports.ChatMCPServerConfig
	for i := range cfg.MCPServers {
		if cfg.MCPServers[i].Name == "ao" {
			if ao != nil {
				return nil, errors.New("ambiguous AO MCP server")
			}
			ao = &cfg.MCPServers[i]
		}
	}
	if ao == nil || ao.Type != "stdio" || ao.URL != "" || len(ao.Headers) != 0 || ao.Relay != nil {
		return nil, errors.New("native chat requires an AO stdio MCP server")
	}
	exe, err := os.Executable()
	if err != nil {
		return nil, err
	}
	switch {
	case ao.Command == exe && slices.Equal(ao.Args, []string{"mcp"}):
	case filepath.Base(exe) == "ao" && ao.Command == filepath.Join(filepath.Dir(exe), "ao-mcp") && len(ao.Args) == 0:
		st, err := os.Lstat(ao.Command)
		if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 {
			return nil, errors.New("invalid AO MCP helper")
		}
	default:
		return nil, errors.New("unexpected AO MCP executable or arguments")
	}
	if cfg.Env["AO_SESSION_ID"] != string(cfg.SessionID) || cfg.Env["AO_DATA_DIR"] != cfg.DataDir || !filepath.IsAbs(cfg.Env["AO_RUN_FILE"]) {
		return nil, errors.New("missing or mismatched AO session coordinates")
	}
	for name := range ao.Env {
		switch name {
		case "AO_SESSION_ID", "AO_DATA_DIR", "AO_RUN_FILE", "AO_BOT_ID", "AO_COMPUTER_USE", "AO_COMPUTER_USE_TARGET", "AO_CANVAS":
		default:
			return nil, errors.New("unsupported AO MCP environment")
		}
	}
	if cfg.Env["AO_SIDE_CONVERSATION_ID"] != "" || cfg.Env["AO_TOKEN"] != "" || cfg.Env["AO_SHELL_TERMINAL"] != "" {
		return nil, errors.New("native MCP requires a primary AO session")
	}
	cmd := process.Command(ao.Command, ao.Args...)
	for _, name := range []string{"AO_SESSION_ID", "AO_DATA_DIR", "AO_RUN_FILE"} {
		if ao.Env[name] != cfg.Env[name] {
			return nil, errors.New("AO MCP server does not match the session")
		}
		cmd.Env = append(cmd.Env, name+"="+cfg.Env[name])
	}
	return cmd, nil
}
