package github

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
	"github.com/aoagents/agent-orchestrator/backend/pkg/prwatch"
)

const (
	watchedPRFields      = `state isDraft reviewDecision mergeable mergeStateStatus headRefOid updatedAt viewerLatestReviewRequest{ id } latestOpinionatedReviews(first:100){ nodes{ state commit{ oid } author{ login } } pageInfo{ hasNextPage } } commits(last:1){ nodes{ commit{ oid statusCheckRollup{ state contexts(first:100){ ` + watchedContextFields + ` } } } } }`
	watchedContextFields = `nodes{ __typename ... on CheckRun { ` + checkRunFields + ` } ... on StatusContext { id context state } } pageInfo{ hasNextPage endCursor }`
	// A thread's last comment says who answered last, and its replyTo is the comment that started the thread. Reading
	// only that keeps the cost at one point per PR.
	watchedThreadFields = `reviewThreads(last:100){ totalCount pageInfo{ hasPreviousPage startCursor } nodes{ isResolved isOutdated path line comments(last:1){ ` + lastCommentFields + ` } } }`
	lastCommentFields   = `nodes{ viewerDidAuthor author{ login __typename } replyTo{ viewerDidAuthor author{ login __typename } } }`
	// maxWatchedContextPages bounds the extra requests one FetchWatchedPRs makes for PRs with more than 100 checks. A PR
	// whose checks are not all read keeps its CI unknown and is read again on its next look.
	maxWatchedContextPages = 4
)

// FetchWatchedPRs reads what PR watches need of up to ports.MaxWatchedPRBatch PRs, in one request, plus at most
// maxWatchedContextPages more for PRs with over 100 checks. One PR that cannot be read does not fail the others. spend
// is told the cost of every response, the first included, and is asked before each further request; nil allows none.
// When a check page fails, no further request is made and the PRs read so far are returned with the error; the PR whose
// checks are incomplete keeps its CI unknown.
func (p *Provider) FetchWatchedPRs(ctx context.Context, refs []domain.PRWatchRef, spend func(ports.WatchAllowance) bool) (ports.WatchedPRs, error) {
	data, missing, err := p.watchedQuery(ctx, refs, watchedPRFields)
	if err != nil {
		return nil, err
	}
	more := spend != nil && spend(watchAllowance(data))
	out := make(ports.WatchedPRs, len(refs))
	pages := maxWatchedContextPages
	var pageErr error
	for i, ref := range refs {
		pr, ok := watchedPRNode(data, i)
		switch {
		case ok:
			if state, _ := pr["state"].(string); state == "OPEN" && more {
				more, pageErr = p.readRemainingWatchedContexts(ctx, ref, pr, &pages, spend)
			}
			out[ref.Key()] = watchedPR(pr)
		case missing[watchedAlias(i)]:
			out[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRNotFound}
		default:
			out[ref.Key()] = ports.WatchedPR{Read: ports.WatchedPRUnreadable}
		}
	}
	return out, pageErr
}

// readRemainingWatchedContexts appends the check contexts past the first page to pr while pages last and spend allows
// another request. It stops, leaving the contexts incomplete so CI stays unknown, when the head commit moved between
// pages. It reports whether spend still allows requests, and returns a failed request's error.
func (p *Provider) readRemainingWatchedContexts(ctx context.Context, ref domain.PRWatchRef, pr map[string]any, pages *int, spend func(ports.WatchAllowance) bool) (bool, error) {
	contexts, head := statusContexts(pr), watchedHeadOID(pr)
	for contexts != nil && head != "" && pageInfoHasMore(contexts) && *pages > 0 {
		cursor := pageInfoEndCursor(contexts)
		if cursor == "" {
			return true, nil
		}
		*pages--
		query := fmt.Sprintf("query{ rateLimit{ cost limit remaining resetAt }\nrepo: repository(owner:%s,name:%s){ pullRequest(number:%d){ commits(last:1){ nodes{ commit{ oid statusCheckRollup{ contexts(first:100,after:%s){ %s } } } } } } }\n}",
			graphQLString(ref.Owner), graphQLString(ref.Name), ref.Number, graphQLString(cursor), watchedContextFields)
		data, err := p.client.doGraphQL(ctx, query, nil)
		if err != nil {
			return false, errors.Errorf("github scm: read checks of %s: %w", ref, err)
		}
		more := spend(watchAllowance(data))
		repo, _ := data["repo"].(map[string]any)
		pagePR, _ := repo["pullRequest"].(map[string]any)
		pageContexts := statusContexts(pagePR)
		if pageContexts == nil || watchedHeadOID(pagePR) != head {
			return more, nil
		}
		appendStatusContextNodes(contexts, pageContexts)
		if !more {
			return false, nil
		}
	}
	return true, nil
}

// watchedHeadOID is the commit whose checks a watched PR read carries.
func watchedHeadOID(pr map[string]any) string {
	commits, _ := pr["commits"].(map[string]any)
	for _, n := range nodes(commits["nodes"]) {
		commit, _ := n["commit"].(map[string]any)
		return str(commit["oid"])
	}
	return ""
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
	out.Needs.Draft, _ = pr["isDraft"].(bool)
	out.Needs.Review = string(reviewDecisionFromGraphQL(pr))
	latest, _ := pr["latestOpinionatedReviews"].(map[string]any)
	// An unread review may ask for changes on the head.
	out.Needs.Rereview = !pageInfoHasMore(latest) && prwatch.Rereview(out.HeadSHA, watchedReviews(latest))
	out.Needs.CommentsUnread = true
	switch {
	case str(pr["mergeable"]) == "CONFLICTING":
		out.Needs.Merge = prwatch.MergeConflicting
	case str(pr["mergeStateStatus"]) == "BLOCKED":
		out.Needs.Merge = prwatch.MergeBlocked
	case str(pr["mergeStateStatus"]) == "BEHIND":
		out.Needs.Merge = prwatch.MergeBehind
	case str(pr["mergeable"]) == "MERGEABLE" && (str(pr["mergeStateStatus"]) == "CLEAN" || str(pr["mergeStateStatus"]) == "HAS_HOOKS"):
		out.Needs.Merge = prwatch.MergeMergeable
	}
	roll := statusRollup(pr)
	if roll == nil {
		// GitHub has no rollup for a head commit without any status or check.
		if commits, _ := pr["commits"].(map[string]any); len(nodes(commits["nodes"])) > 0 {
			out.CI = ports.WatchedCINone
		}
		return out
	}
	switch ciSummaryFromRollup(roll, true) {
	case domain.CIPassing:
		out.CI = ports.WatchedCIPassed
	case domain.CIFailing:
		out.CI, out.CIRun = ports.WatchedCIFailed, watchedCIRun(statusContexts(pr))
	case domain.CIPending:
		out.CI = ports.WatchedCIPending
	}
	return out
}

func watchedReviews(latest map[string]any) []prwatch.Review {
	reviews := nodes(latest["nodes"])
	out := make([]prwatch.Review, 0, len(reviews))
	for _, n := range reviews {
		author, _ := n["author"].(map[string]any)
		commit, _ := n["commit"].(map[string]any)
		out = append(out, prwatch.Review{Author: str(author["login"]), State: strings.ToLower(str(n["state"])), TargetSHA: str(commit["oid"])})
	}
	return out
}

// watchedCIRun names the current failed checks. A rerun gives every check of its workflow a new ID.
func watchedCIRun(contexts map[string]any) string {
	var failed []string
	for _, n := range latestCheckRuns(nodes(contexts["nodes"])) {
		switch checkStatusFromGraphQL(n) {
		case domain.PRCheckQueued, domain.PRCheckInProgress:
			return ""
		case domain.PRCheckFailed, domain.PRCheckCancelled:
			id := str(n["id"])
			if id == "" {
				id = strconv.FormatInt(int64(num(n["databaseId"])), 10)
			}
			failed = append(failed, id)
		}
	}
	slices.Sort(failed)
	return strings.Join(failed, ",")
}

func watchedThreads(threads map[string]any) ports.WatchedThreads {
	return ownThreads(threads, "comments")
}

// ownThreads counts threads whose last comment is under lastKey.
func ownThreads(threads map[string]any, lastKey string) ports.WatchedThreads {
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
		comments, _ := thread[lastKey].(map[string]any)
		last, _ := comments["nodes"].([]any)
		if len(last) == 0 {
			continue
		}
		comment, _ := last[0].(map[string]any)
		lastMine, _ := comment["viewerDidAuthor"].(bool)
		startedMine := lastMine
		author, _ := comment["author"].(map[string]any)
		bot := isBotAuthor(author)
		if root, ok := comment["replyTo"].(map[string]any); ok {
			startedMine, _ = root["viewerDidAuthor"].(bool)
			author, _ = root["author"].(map[string]any)
			bot = bot && isBotAuthor(author)
		}
		resolved, _ := thread["isResolved"].(bool)
		if contract.IsActionableReviewComment(resolved, bot, str(thread["path"]), int(num(thread["line"]))) {
			out.Actionable++
		}
		if !startedMine {
			continue
		}
		out.Mine++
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
