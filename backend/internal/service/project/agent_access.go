package project

import (
	"context"
	"maps"
	"slices"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/agentlaunch"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

func (p Project) SettingsDigest(ctx context.Context, native bool) string {
	if p.Kind.WithDefault() != domain.ProjectKindSingleRepo || caller.From(ctx) != "" || access.CallerFrom(ctx).Kind != access.CallerUser {
		return ""
	}
	var cfg domain.ProjectConfig
	if p.Config != nil {
		cfg = *p.Config
	}
	if native {
		return agentlaunch.ProjectTrustDigest(ctx, string(p.ID), p.Path, cfg)
	}
	return agentlaunch.ClaudeSettingsDigest(ctx, string(p.ID), p.Path, cfg)
}

func (m *Service) refuseAgentAccessChange(ctx context.Context, id string, next domain.ProjectConfig, revision string) error {
	row, ok, err := m.store.GetProject(ctx, id)
	if err != nil {
		return apierr.Internal("PROJECT_LOAD_FAILED", "Failed to load project")
	}
	if !ok || !row.ArchivedAt.IsZero() {
		return apierr.NotFound("PROJECT_NOT_FOUND", "Unknown project")
	}
	if row.Config.ClaudeTrust != next.ClaudeTrust || row.Config.ProjectTrust != next.ProjectTrust {
		if caller.From(ctx) != "" || access.CallerFrom(ctx).Kind != access.CallerUser || revision == "" {
			return apierr.Forbidden("PROJECT_TRUST_OPERATOR_ONLY", "Only the operator can change project trust after reviewing the current configuration.")
		}
		if next.ProjectTrust != "" && (row.Kind.WithDefault() != domain.ProjectKindSingleRepo ||
			next.ProjectTrust != agentlaunch.ProjectTrustDigest(ctx, row.ID, row.Path, next)) {
			return apierr.Conflict("PROJECT_SETTINGS_CHANGED", "The project settings changed. Review them again before trusting this folder.", nil)
		}
		if next.ClaudeTrust != "" && next.ClaudeTrust != row.Config.ClaudeTrust && (row.Kind.WithDefault() != domain.ProjectKindSingleRepo ||
			next.ClaudeTrust != agentlaunch.ClaudeSettingsDigest(ctx, row.ID, row.Path, next)) {
			return apierr.Conflict("CLAUDE_SETTINGS_CHANGED", "Review the current Claude settings before trusting this checkout.", nil)
		}
	}
	if caller.From(ctx) == "" {
		return nil
	}
	if sameAccess(row.Config, next) {
		// Unreal Agent runs only bypassed, so choosing it for workers allows bypass.
		if next.Worker.Harness == domain.HarnessUnreal && row.Config.Worker.Harness != domain.HarnessUnreal {
			return apierr.Forbidden("ORCHESTRATOR_ACCESS_USER_ONLY",
				"Unreal Agent runs with permissions bypassed, so an agent cannot make it the worker agent in Orchestrator V2. Ask the user to change it in the app.")
		}
		return nil
	}
	return apierr.Forbidden("ORCHESTRATOR_ACCESS_USER_ONLY",
		"Permission modes, environment variables and hook commands are user-only settings. Ask the user to change them in the app.")
}

func sameAccess(a, b domain.ProjectConfig) bool {
	return a.ScriptTrust == b.ScriptTrust && slices.Equal(a.Symlinks, b.Symlinks) && maps.Equal(a.Env, b.Env) &&
		slices.Equal(a.PostCreate, b.PostCreate) &&
		slices.Equal(a.PreRemove, b.PreRemove) &&
		a.AgentConfig.Permissions == b.AgentConfig.Permissions &&
		a.Worker.AgentConfig.Permissions == b.Worker.AgentConfig.Permissions &&
		a.Orchestrator.AgentConfig.Permissions == b.Orchestrator.AgentConfig.Permissions &&
		maps.Equal(reviewerPermissions(a), reviewerPermissions(b))
}

func reviewerPermissions(c domain.ProjectConfig) map[domain.ReviewerHarness]domain.PermissionMode {
	modes := map[domain.ReviewerHarness]domain.PermissionMode{}
	for _, r := range c.Reviewers {
		if r.AgentConfig.Permissions != "" {
			modes[r.Harness] = r.AgentConfig.Permissions
		}
	}
	return modes
}
