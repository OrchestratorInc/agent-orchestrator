package github

import (
	"context"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const searchPageSize = 100

const searchPullRequestsQuery = `query($q:String!,$first:Int!,$after:String){
search(query:$q, type:ISSUE, first:$first, after:$after){
  nodes{ __typename ... on PullRequest { number url updatedAt repository{ nameWithOwner } } }
  pageInfo{ hasNextPage endCursor }
} }`

const viewerLoginQuery = `query{ viewer{ login } }`

// searchedPullRequest is one pull request a search returned.
type searchedPullRequest struct {
	Repo      string
	Number    int
	URL       string
	UpdatedAt time.Time
}

// Ref is the pull request as owner/repo#number.
func (r searchedPullRequest) Ref() string {
	return r.Repo + "#" + strconv.Itoa(r.Number)
}

// searchPullRequests runs a GitHub issue search and keeps up to limit pull requests, in GitHub's order.
func (p *Provider) searchPullRequests(ctx context.Context, query string, limit int) ([]searchedPullRequest, error) {
	var out []searchedPullRequest
	var after any
	for len(out) < limit {
		data, err := p.client.doGraphQL(ctx, searchPullRequestsQuery, map[string]any{
			"q": query, "first": min(searchPageSize, limit-len(out)), "after": after,
		})
		if err != nil {
			return nil, err
		}
		search, _ := data["search"].(map[string]any)
		if search == nil {
			return nil, errors.Errorf("%w: search response has no results", errGraphQL)
		}
		for _, node := range nodes(search["nodes"]) {
			if str(node["__typename"]) != "PullRequest" || len(out) >= limit {
				continue
			}
			repo, _ := node["repository"].(map[string]any)
			pr := searchedPullRequest{
				Repo:      str(repo["nameWithOwner"]),
				Number:    int(num(node["number"])),
				URL:       str(node["url"]),
				UpdatedAt: parseGitHubTime(str(node["updatedAt"])),
			}
			if pr.Repo != "" && pr.Number > 0 {
				out = append(out, pr)
			}
		}
		pi, _ := search["pageInfo"].(map[string]any)
		cursor := str(pi["endCursor"])
		if !boolv(pi["hasNextPage"]) || cursor == "" {
			break
		}
		after = cursor
	}
	return out, nil
}

// viewerLogin returns the login of the account the token belongs to.
func (p *Provider) viewerLogin(ctx context.Context) (string, error) {
	data, err := p.client.doGraphQL(ctx, viewerLoginQuery, nil)
	if err != nil {
		return "", err
	}
	viewer, _ := data["viewer"].(map[string]any)
	login := strings.TrimSpace(str(viewer["login"]))
	if login == "" {
		return "", errors.Errorf("%w: viewer has no login", errGraphQL)
	}
	return login, nil
}
