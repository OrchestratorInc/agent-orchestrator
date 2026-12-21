package github

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	watchedPRFields = `state headRefOid updatedAt viewerLatestReviewRequest{ id } commits(last:1){ nodes{ commit{ statusCheckRollup{ state contexts(first:100){ nodes{ __typename ... on CheckRun { ` + checkRunFields + ` } ... on StatusContext { context state } } pageInfo{ hasNextPage } } } } } }`
	// A thread's last comment says who answered last, and its replyTo is the comment that started the thread. Reading
	// only that keeps the cost at one point per PR.
	watchedThreadFields = `reviewThreads(last:100){ totalCount pageInfo{ hasPreviousPage startCursor } nodes{ isResolved isOutdated comments(last:1){ nodes{ viewerDidAuthor replyTo{ viewerDidAuthor } } } } }`
)

// FetchWatchedPRs reads what PR watches need of up to ports.MaxWatchedPRBatch PRs, in one request. One PR that cannot be
// read does not fail the others.
func (p *Provider) FetchWatchedPRs(ctx context.Context, refs []domain.PRWatchRef) (ports.WatchedPRs, ports.WatchAllowance, error) {
	data, missing, err := p.watchedQuery(ctx, refs, watchedPRFields)
	if err != nil {
		return nil, ports.WatchAllowance{}, err
	}
	out := make(ports.WatchedPRs, len(refs))
	for i, ref := range refs {
		pr, ok := watchedPRNode(data, i)
		switch {
		case ok:
			out[ref.Key()] = watchedPR(pr)
		case missing[watchedAlias(i)]:
			out[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRNotFound}
		default:
			out[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRUnreadable}
		}
	}
	return out, watchAllowance(data), nil
}

// FetchWatchedThreads counts the account's own review threads on up to ports.MaxWatchedPRBatch PRs, in one request. A PR
// that could not be read is left out.
func (p *Provider) FetchWatchedThreads(ctx context.Context, refs []domain.PRWatchRef, before string) (ports.WatchedPRThreads, ports.WatchAllowance, error) {
	fields := watchedThreadFields
	if before != "" {
		fields = strings.Replace(fields, "last:100", "last:100,before:"+graphQLString(before), 1)
	}
	data, _, err := p.watchedQuery(ctx, refs, fields)
	if err != nil {
		return nil, ports.WatchAllowance{}, err
	}
	out := make(ports.WatchedPRThreads, len(refs))
	for i, ref := range refs {
		if pr, ok := watchedPRNode(data, i); ok {
			if threads, ok := pr["reviewThreads"].(map[string]any); ok {
				out[ref.Key()] = watchedThreads(threads)
			}
		}
	}
	return out, watchAllowance(data), nil
}

func watchedAlias(i int) string { return fmt.Sprintf("pr%d", i) }

// watchedQuery asks for fields of each PR. missing holds the aliases GitHub said do not exist.
func (p *Provider) watchedQuery(ctx context.Context, refs []domain.PRWatchRef, fields string) (data map[string]any, missing map[string]bool, err error) {
	if len(refs) > ports.MaxWatchedPRBatch {
		return nil, nil, errors.Errorf("github scm: %d watched PRs in one request, the most is %d", len(refs), ports.MaxWatchedPRBatch)
	}
	var b strings.Builder
	b.WriteString("query{ rateLimit{ cost limit remaining resetAt }\n")
	for i, ref := range refs {
		_, _ = fmt.Fprintf(&b, "%s: repository(owner:%s,name:%s){ pullRequest(number:%d){ %s } }\n",
			watchedAlias(i), graphQLString(ref.Owner), graphQLString(ref.Name), ref.Number, fields)
	}
	b.WriteString("}")
	data, err = p.client.doGraphQL(ctx, b.String(), nil)
	missing = map[string]bool{}
	if err == nil {
		return data, missing, nil
	}
	// GitHub answers what it can and lists an error per PR it cannot, so only an answer with nothing in it is a failure.
	if _, answered := data["rateLimit"].(map[string]any); !answered || errors.Is(err, ErrRateLimited) || errors.Is(err, ErrAuthFailed) {
		return nil, nil, err
	}
	var miss *notFoundError
	if errors.As(err, &miss) {
		for _, path := range miss.paths {
			if alias, ok := path[0].(string); ok {
				missing[alias] = true
			}
		}
	}
	return data, missing, nil
}

func watchedPRNode(data map[string]any, i int) (map[string]any, bool) {
	repo, _ := data[watchedAlias(i)].(map[string]any)
	pr, ok := repo["pullRequest"].(map[string]any)
	return pr, ok
}

func watchedPR(pr map[string]any) ports.WatchedPR {
	out := ports.WatchedPR{Read: ports.WatchedPRFound}
	state, _ := pr["state"].(string)
	out.Merged, out.Closed = state == "MERGED", state == "CLOSED"
	out.HeadSHA, _ = pr["headRefOid"].(string)
	out.UpdatedAt, _ = pr["updatedAt"].(string)
	if request, ok := pr["viewerLatestReviewRequest"].(map[string]any); ok {
		out.ReviewRequestID, _ = request["id"].(string)
	}
	switch ciSummaryFromGraphQL(pr) {
	case domain.CIPassing:
		out.CI = ports.WatchedCIPassed
	case domain.CIFailing:
		out.CI = ports.WatchedCIFailed
	case domain.CIPending:
		out.CI = ports.WatchedCIPending
	}
	return out
}

func watchedThreads(threads map[string]any) ports.WatchedThreads {
	var out ports.WatchedThreads
	nodes, _ := threads["nodes"].([]any)
	total, _ := threads["totalCount"].(float64)
	out.Total, out.Read = int(total), len(nodes)
	info, _ := threads["pageInfo"].(map[string]any)
	if hasPrevious, _ := info["hasPreviousPage"].(bool); hasPrevious {
		out.Before, _ = info["startCursor"].(string)
	}
	out.Partial = out.Total != out.Read || out.Before != ""
	for _, raw := range nodes {
		thread, _ := raw.(map[string]any)
		comments, _ := thread["comments"].(map[string]any)
		last, _ := comments["nodes"].([]any)
		if len(last) == 0 {
			continue
		}
		comment, _ := last[0].(map[string]any)
		lastMine, _ := comment["viewerDidAuthor"].(bool)
		startedMine := lastMine
		if root, ok := comment["replyTo"].(map[string]any); ok {
			startedMine, _ = root["viewerDidAuthor"].(bool)
		}
		if !startedMine {
			continue
		}
		out.Mine++
		resolved, _ := thread["isResolved"].(bool)
		outdated, _ := thread["isOutdated"].(bool)
		switch {
		case resolved:
			out.Resolved++
		case outdated:
			out.Outdated++
		case !lastMine:
			out.Replied++
		}
	}
	return out
}

func watchAllowance(data map[string]any) ports.WatchAllowance {
	var out ports.WatchAllowance
	limit, _ := data["rateLimit"].(map[string]any)
	number := func(key string) int {
		n, _ := limit[key].(float64)
		return int(n)
	}
	out.Cost, out.Limit, out.Remaining = number("cost"), number("limit"), number("remaining")
	if at, ok := limit["resetAt"].(string); ok {
		out.ResetAt, _ = time.Parse(time.RFC3339, at)
	}
	return out
}
