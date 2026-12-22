package modelcatalog

import (
	"context"
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

func (d Discoverer) localClaudeSettings(ctx context.Context, request ports.AgentModelDiscoveryRequest) (agentcreds.ClaudeSettings, bool) {
	if d.ClaudeVersion == nil || request.CredentialType != "" {
		return agentcreds.ClaudeSettings{}, false
	}
	settings := agentcreds.ResolveClaudeSettings(ctx, request.WorkingDir, request.Env, agentcreds.ResolveOptions{})
	return settings, settings.FirstParty()
}

func claudeModelConfig(env map[string]string) string {
	if raw, ok := env["CLAUDE_MODEL_CONFIG"]; ok {
		return strings.TrimSpace(raw)
	}
	return strings.TrimSpace(os.Getenv("CLAUDE_MODEL_CONFIG"))
}

func localClaudeCatalog(request ports.AgentModelDiscoveryRequest, settings agentcreds.ClaudeSettings, version string) (ports.AgentModelCatalog, error) {
	if request.Binary == "" {
		return Manual(request.AgentID), errors.New("Claude Code is not installed")
	}
	ids := settings.AvailableModels
	if raw := claudeModelConfig(request.Env); raw != "" {
		var config struct {
			AvailableModels []string `json:"availableModels"`
		}
		if json.Unmarshal([]byte(raw), &config) != nil || raw == "null" {
			return Manual(request.AgentID), errors.New("invalid CLAUDE_MODEL_CONFIG")
		}
		if config.AvailableModels != nil {
			ids = append(config.AvailableModels, ids...)
		}
	}
	cli := parseVersion(strings.Split(version, "."))
	if ids == nil {
		ids = []string{"opus", "sonnet", "haiku"}
		if compareVersions(cli, []int{2, 1, 251}) >= 0 {
			ids = append(ids, "fable")
		}
		if settings.Model != "" && settings.Model != "default" {
			ids = append(ids, settings.Model)
		}
	}
	models := make([]ports.AgentModelInfo, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		model := ports.AgentModelInfo{ID: id, Label: id, IsDefault: strings.EqualFold(id, settings.Model)}
		target := id
		if match := claudeAliasPattern.FindStringSubmatch(id); match != nil {
			family := match[1]
			model.Label = strings.ToUpper(family[:1]) + family[1:] + match[2]
			if override := settings.Env["ANTHROPIC_DEFAULT_"+strings.ToUpper(family)+"_MODEL"]; override != "" {
				target = override
			}
		}
		model.Efforts = localClaudeEfforts(target, cli)
		models = append(models, model)
	}
	return catalog(request.AgentID, "local", ports.CustomModelEntryDirect, time.Now().UTC(), normalizeModels(models, false)...), nil
}

var claudeSnapshotDate = regexp.MustCompile(`-\d{8}$`)

func localClaudeEfforts(model string, cli []int) []string {
	id := claudeSnapshotDate.ReplaceAllString(strings.TrimSuffix(model, "[1m]"), "")
	switch id {
	case "opus":
		if compareVersions(cli, []int{2, 1, 154}) < 0 {
			return []string{"low", "medium", "high", "max"}
		}
	case "sonnet":
		if compareVersions(cli, []int{2, 1, 197}) < 0 {
			return []string{"low", "medium", "high", "max"}
		}
	case "haiku":
		if compareVersions(cli, []int{2, 1, 293}) < 0 {
			return nil
		}
	case "claude-opus-4-6", "claude-sonnet-4-6":
		return []string{"low", "medium", "high", "max"}
	case "fable", "claude-fable-5", "claude-fable-5-1", "claude-fable-5-2",
		"claude-opus-4-7", "claude-opus-4-8", "claude-opus-5", "claude-opus-5-5",
		"claude-sonnet-5", "claude-sonnet-5-5", "claude-haiku-5-5":
	default:
		return nil
	}
	return []string{"low", "medium", "high", "xhigh", "max"}
}
