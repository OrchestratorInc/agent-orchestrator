package github

import (
	"context"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var _ ports.SCMAdminMergeChecker = (*Provider)(nil)

// CanMergeAsAdmin asks GitHub whether the signed-in account may merge the PR
// past its branch's rules, which is what an admin merge needs.
func (p *Provider) CanMergeAsAdmin(ctx context.Context, ref ports.SCMPRRef) (bool, error) {
	if p == nil || p.client == nil {
		return false, errors.Errorf("github scm: admin merge provider is not configured")
	}
	if ref.Number <= 0 || strings.TrimSpace(ref.Repo.Owner) == "" || strings.TrimSpace(ref.Repo.Name) == "" {
		return false, errors.Errorf("github scm: invalid pull request reference")
	}
	data, err := p.client.doGraphQL(ctx, `query PullRequestAdminMerge($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { viewerCanMergeAsAdmin } }
}`, map[string]any{"owner": ref.Repo.Owner, "name": ref.Repo.Name, "number": ref.Number})
	if err != nil {
		return false, err
	}
	repo, _ := data["repository"].(map[string]any)
	pr, _ := repo["pullRequest"].(map[string]any)
	if pr == nil {
		return false, errors.Errorf("%w: pull request %s#%d", ports.ErrSCMNotFound, repoFullName(ref.Repo), ref.Number)
	}
	allowed, _ := pr["viewerCanMergeAsAdmin"].(bool)
	return allowed, nil
}
