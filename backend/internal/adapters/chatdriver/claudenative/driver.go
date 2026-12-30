package claudenative

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/claudecode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/processenv"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/claudeacp"
)

type driver struct {
	plugin      *claudecode.Plugin
	fallback    ports.ChatDriver
	native      bool
	log         *slog.Logger
	rejected    func()
	aliases     *claudeacp.AliasCatalog
	connectHost func(context.Context, persistenthost.Config) (*persistenthost.Transport, error)
}

// New selects the Claude transport and preserves live host bindings.
func New(plugin *claudecode.Plugin, log *slog.Logger, rejected func()) ports.ChatDriver {
	d := &driver{
		plugin:   plugin,
		log:      log,
		rejected: claudeacp.AuthRejected(rejected),
		native:   os.Getenv("AO_CLAUDE_NATIVE") == "1",
		fallback: claudeacp.New(plugin, log, rejected),
		aliases:  claudeacp.NewAliasCatalog(),
	}
	return claudeacp.WithCheckpoints(d, plugin)
}

func (d *driver) Harness() domain.AgentHarness { return domain.HarnessClaudeCode }

func capabilities() ports.ChatCapabilities {
	caps := claudeacp.BaseCapabilities()
	for _, key := range []ports.ChatCapability{
		ports.ChatCapabilityImages, ports.ChatCapabilityEmbeddedContext, ports.ChatCapabilityResourceLinks,
		ports.ChatCapabilitySteer, ports.ChatCapabilityElicitation, ports.ChatCapabilityNestedAgents,
		ports.ChatCapabilityTerminalOutput, ports.ChatCapabilityHistory, ports.ChatCapabilityForkCurrent,
		ports.ChatCapabilityConfigOptions, ports.ChatCapabilitySkills,
	} {
		caps[key] = true
	}
	return caps
}

func (d *driver) Probe(ctx context.Context) (ports.ChatCapabilities, error) {
	if !d.native {
		return d.fallback.Probe(ctx)
	}
	if _, err := claudeacp.NativeBinary(ctx, d.plugin); err != nil {
		return nil, err
	}
	return capabilities(), nil
}

func (d *driver) selected(dir string, id domain.SessionID) bool {
	if dir != "" && id != "" {
		switch persistenthost.LiveProtocol(dir, string(id)) {
		case persistenthost.ProtocolClaude:
			return true
		case persistenthost.ProtocolACP:
			return false
		}
	}
	return d.native
}

func (d *driver) Start(ctx context.Context, cfg ports.ChatStartConfig) (ports.ChatConversation, error) {
	if !d.selected(cfg.DataDir, cfg.SessionID) {
		return d.fallback.Start(ctx, cfg)
	}
	return d.open(ctx, cfg, "", false, false)
}

func (d *driver) Reconnect(ctx context.Context, cfg ports.ChatResumeConfig) (ports.ChatConversation, error) {
	cfg.ReconnectOnly = true
	return d.Resume(ctx, cfg)
}

func (d *driver) Resume(ctx context.Context, r ports.ChatResumeConfig) (ports.ChatConversation, error) {
	if !d.selected(r.DataDir, r.SessionID) {
		return d.fallback.Resume(ctx, r)
	}
	fresh := r.FreshIfMissing && !r.HasPriorTurns && !r.RequireHistory
	if r.ProviderConversationID == "" && !r.ReconnectOnly && !fresh {
		return nil, ports.ErrChatProviderSessionLost
	}
	cfg := ports.ChatStartConfig{SessionID: r.SessionID, DataDir: r.DataDir, WorkspacePath: r.WorkspacePath,
		Env: r.Env, PrepareEnv: r.PrepareEnv, Model: r.Model, Effort: r.Effort, Permissions: r.Permissions, ReadOnly: r.ReadOnly,
		NoFileEdits: r.NoFileEdits, SystemPrompt: r.SystemPrompt, ProviderScopeID: r.ProviderScopeID, ProviderIDsScoped: r.ProviderIDsScoped,
		AdditionalDirectories: r.AdditionalDirectories, SkillSessionID: r.SkillSessionID, MCPServers: r.MCPServers, PromptSuggestions: r.PromptSuggestions}
	return d.open(ctx, cfg, r.ProviderConversationID, r.ReconnectOnly, fresh)
}

var effectiveUID = os.Geteuid

func allowBypassPermissions(env map[string]string) bool {
	if effectiveUID() != 0 {
		return true
	}
	if v, ok := env["IS_SANDBOX"]; ok {
		return strings.TrimSpace(v) != ""
	}
	return strings.TrimSpace(os.Getenv("IS_SANDBOX")) != ""
}

func permissionArgs(cfg ports.ChatStartConfig, allowBypass bool) ([]string, error) {
	mode := permissionMode(cfg.Permissions)
	if cfg.NoFileEdits || cfg.ReadOnly || cfg.DisableTools {
		return []string{"--permission-mode", "default"}, nil
	}
	if !allowBypass && mode == "bypassPermissions" {
		return nil, errors.Errorf("%w: Claude Code refuses bypass-permissions when running as root without IS_SANDBOX", ports.ErrChatPermissionModeUnsupported)
	}
	var args []string
	if allowBypass {
		args = append(args, "--allow-dangerously-skip-permissions")
	}
	if mode == "auto" {
		mode = "default"
	}
	return append(args, "--permission-mode", mode), nil
}

func (d *driver) open(ctx context.Context, cfg ports.ChatStartConfig, id string, reconnect, fresh bool) (ports.ChatConversation, error) {
	return d.openOnce(ctx, cfg, id, reconnect, fresh, false)
}

func (d *driver) openOnce(ctx context.Context, cfg ports.ChatStartConfig, id string, reconnect, fresh, retried bool) (ports.ChatConversation, error) {
	if ports.InRemovedCloudSandbox(cfg.WorkspacePath) {
		return nil, ports.ErrCloudSandboxRemoved
	}
	if cfg.DisableNetwork && !cfg.DisableTools {
		return nil, ports.ErrChatCapabilityUnavailable
	}
	var tempRoot *os.Root
	var tempName string
	if cfg.Ephemeral || cfg.SessionID == "" || cfg.DataDir == "" {
		if cfg.DataDir == "" {
			cfg.DataDir = os.TempDir()
		}
		root, err := os.OpenRoot(cfg.DataDir)
		if err != nil {
			return nil, err
		}
		name := "claude-" + uuid.NewString()
		if err := root.Mkdir(name, 0o700); err != nil {
			_ = root.Close()
			return nil, err
		}
		tempRoot, tempName = root, name
		cfg.DataDir = filepath.Join(cfg.DataDir, name)
		cfg.Ephemeral = true
		cfg.SessionID = domain.SessionID(uuid.NewString())
	}
	owner, _ := json.Marshal([]any{filepath.Clean(cfg.WorkspacePath), cfg.ProviderScopeID, cfg.NoFileEdits, cfg.ReadOnly, cfg.DisableTools})
	init := object{"subtype": "initialize", "forwardSubagentText": true, "perTaskStopAffordance": true, "settings": object{"remoteControlAtStartup": false}}
	prepared := false
	bypassBlocked := !allowBypassPermissions(cfg.Env)
	connect := d.connectHost
	if connect == nil {
		connect = persistenthost.ConnectOrStart
	}
	transport, err := connect(ctx, persistenthost.Config{
		SessionID: string(cfg.SessionID), DataDir: cfg.DataDir, Workdir: cfg.WorkspacePath, Protocol: persistenthost.ProtocolClaude,
		OwnershipFingerprint: fmt.Sprintf("%x", sha256.Sum256(owner)), ReconnectOnly: reconnect,
		Prepare: func(ctx context.Context) (persistenthost.PreparedProvider, error) {
			var empty persistenthost.PreparedProvider
			if cfg.PrepareEnv != nil {
				env, err := cfg.PrepareEnv(ctx)
				if err != nil {
					return empty, err
				}
				cfg.Env = env
			}
			binary, err := claudeacp.NativeBinary(ctx, d.plugin)
			if err != nil {
				return empty, err
			}
			launch, err := claudeacp.NativeEnvironment(ctx, d.plugin, cfg, binary, d.log)
			if err != nil {
				return empty, err
			}
			env, prompt := launch.Env, launch.Prompt
			if d.aliases != nil {
				d.aliases.Record(cfg.SessionID, launch.Models)
			}
			if cfg.Model == "" && launch.SelectedModel != "" {
				cfg.Model = launch.SelectedModel
			}
			if id != "" && fresh {
				_, found, err := d.transcript(ctx, cfg.Env, id)
				if err != nil {
					return empty, err
				}
				if !found {
					id = ""
				}
			}
			args := []string{binary, "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--replay-user-messages", "--permission-prompt-tool", "stdio", "--setting-sources", "user,project,local", "--await-initialize", "--initialize-fields=settings"}
			if id == "" {
				id = uuid.NewString()
				args = append(args, "--session-id", id)
			} else {
				args = append(args, "--resume="+id)
			}
			if cfg.Model != "" {
				args = append(args, "--model="+cfg.Model)
			}
			if cfg.Effort != "" {
				args = append(args, "--effort="+cfg.Effort)
			}
			allowBypass := allowBypassPermissions(env)
			bypassBlocked = !allowBypass
			permArgs, err := permissionArgs(cfg, allowBypass)
			if err != nil {
				return empty, err
			}
			args = append(args, permArgs...)
			if cfg.DisableTools {
				args = append(args, "--tools=", "--strict-mcp-config", "--disallowedTools=mcp__*", "--name", "Background task")
				init["systemPrompt"] = prompt
				env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] = "1"
				env["DISABLE_PROMPT_CACHING"] = "1"
			} else {
				if prompt != "" {
					init["appendSystemPrompt"] = prompt
				}
				if cfg.ReadOnly {
					args = append(args, "--allowedTools="+strings.Join(claudecode.ReviewerAllowedTools, ","), "--disallowedTools="+strings.Join(claudecode.ReviewerDisallowedTools, ","))
				} else {
					args = append(args, "--allowedTools=mcp__ao__subagent_start")
					if claudecode.ClaudeInChromeArgs(cfg.Env, cfg.WorkspacePath) != nil {
						args = append(args, "--chrome")
					}
					if cfg.NoFileEdits {
						args = append(args, "--disallowedTools="+strings.Join(claudecode.WorkspaceEditDenials(cfg.WorkspacePath), ","))
					}
				}
				if cfg.PromptSuggestions {
					args = append(args, "--prompt-suggestions=true")
				}
				skills := claudecode.SkillDirectories(cfg.DataDir, string(ports.SkillsOf(cfg.SessionID, cfg.SkillSessionID)))
				dirs, err := acp.AdditionalDirectories(cfg.WorkspacePath, append(skills, cfg.AdditionalDirectories...))
				if err != nil {
					return empty, err
				}
				for _, dir := range dirs {
					args = append(args, "--add-dir="+dir)
				}
				if len(cfg.MCPServers) > 0 {
					init["mcpServers"], err = mcpServers(cfg)
					if err != nil {
						return empty, err
					}
				}
			}
			prepared = true
			return persistenthost.PreparedProvider{ShareClaude: !cfg.Ephemeral, Argv: args, Env: processenv.Merge(env)}, nil
		},
	})
	if err != nil {
		if tempRoot != nil {
			if !prepared {
				_ = tempRoot.Remove(tempName)
			}
			_ = tempRoot.Close()
		}
		if errors.Is(err, persistenthost.ErrNotRunning) {
			return nil, ports.ErrChatHostNotRunning
		}
		if errors.Is(err, persistenthost.ErrOwnershipInconclusive) || errors.Is(err, persistenthost.ErrIncompatible) || errors.Is(err, persistenthost.ErrAttached) {
			return nil, errors.Errorf("%w: %w", ports.ErrChatRecoveryInconclusive, err)
		}
		return nil, err
	}
	c := newConversation(d, cfg, transport)
	if tempRoot != nil {
		c.cleanup = sync.OnceValue(func() error {
			return errors.Join(tempRoot.RemoveAll(tempName), tempRoot.Close())
		})
	}
	if transport.Reconnected {
		if transport.Claude == nil || (len(transport.Claude.Session) == 0 && transport.Claude.Turn == "" && transport.Claude.Result == "") {
			if !reconnect && !retried {
				_ = c.Terminate()
				return d.openOnce(ctx, cfg, id, false, fresh, true)
			}
			_ = c.Close()
			return nil, ports.ErrChatRecoveryInconclusive
		}
		if json.Unmarshal(transport.Claude.Session, &c.info) != nil || c.info.ID == "" || id != "" && c.info.ID != id {
			_ = c.Close()
			return nil, ports.ErrChatRecoveryInconclusive
		}
		if c.info.Permissions != "" {
			c.permissions = ports.NormalizePermissionMode(c.info.Permissions)
		}
		var inventory frame
		if json.Unmarshal(transport.Claude.Inventory, &inventory) == nil && inventory.Subtype == "background_tasks_changed" {
			c.updateTasks(inventory)
		}
		return c, nil
	}
	c.info.ID = id
	c.info.BypassBlocked = bypassBlocked
	c.startReader()
	if err := c.initialize(ctx, init); err != nil {
		_ = c.Terminate()
		return nil, err
	}
	return c, nil
}

func mcpServers(cfg ports.ChatStartConfig) (object, error) {
	servers := map[string]any{}
	for _, s := range cfg.MCPServers {
		switch s.Type {
		case "http", "sse":
			if _, err := url.Parse(s.URL); err != nil {
				return nil, err
			}
			headers := acp.MCPHeaders(s, cfg.Env["AO_BROWSER_CAPABILITY"])
			server := map[string]any{"type": s.Type, "url": s.URL}
			if len(headers) > 0 {
				server["headers"] = headers
			}
			servers[s.Name] = server
		case "", "stdio":
			server := map[string]any{"command": s.Command, "args": append([]string{}, s.Args...)}
			if len(s.Env) > 0 {
				server["env"] = s.Env
			}
			servers[s.Name] = server
		default:
			return nil, errors.Errorf("Unsupported MCP transport %q", s.Type)
		}
	}
	return servers, nil
}
