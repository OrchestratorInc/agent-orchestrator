package github

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Two connections per PR keep a full batch at one point of the hourly GraphQL allowance.
const livePRFields = `state isDraft title headRefOid baseRefName updatedAt reviewDecision mergeable mergeStateStatus mergeQueueEntry{ state position } statusCheckRollup{ state contexts(first:1){ checkRunCountsByState{ state count } statusContextCountsByState{ state count } } } reviewThreads(last:100){ totalCount nodes{ isResolved } }`

// FetchLivePRs reads just enough of up to ports.MaxLivePRBatch PRs, in one request, to tell whether any of them
// changed. One PR that cannot be read does not fail the others.
func (p *Provider) FetchLivePRs(ctx context.Context, refs []domain.PRWatchRef) (ports.LivePRs, ports.WatchAllowance, error) {
	data, missing, err := p.watchedQuery(ctx, refs, livePRFields)
	if err != nil {
		return nil, ports.WatchAllowance{}, err
	}
	out := make(ports.LivePRs, len(refs))
	for i, ref := range refs {
		pr, ok := watchedPRNode(data, i)
		switch {
		case ok:
			out[ref.Key()] = livePR(pr)
		case missing[watchedAlias(i)]:
			out[ref.Key()] = ports.LivePR{Read: ports.WatchedPRNotFound}
		default:
			out[ref.Key()] = ports.LivePR{Read: ports.WatchedPRUnreadable}
		}
	}
	return out, watchAllowance(data), nil
}

func livePR(pr map[string]any) ports.LivePR {
	state := str(pr["state"])
	out := ports.LivePR{Read: ports.WatchedPRFound, Merged: state == "MERGED", Closed: state == "CLOSED"}
	rollup, _ := pr["statusCheckRollup"].(map[string]any)
	contexts, _ := rollup["contexts"].(map[string]any)
	queue, _ := pr["mergeQueueEntry"].(map[string]any)
	out.Mark = strings.Join([]string{
		state, fmt.Sprint(boolv(pr["isDraft"])), str(pr["title"]), str(pr["headRefOid"]), str(pr["baseRefName"]), str(pr["updatedAt"]),
		str(pr["reviewDecision"]), str(queue["state"]), fmt.Sprint(int(num(queue["position"]))),
		str(rollup["state"]), stateCounts(contexts["checkRunCountsByState"]), stateCounts(contexts["statusContextCountsByState"]),
	}, "\x00")
	checks := str(rollup["state"])
	out.Running = state == "OPEN" && (checks == "PENDING" || checks == "EXPECTED" || queue != nil)
	// GitHub answers UNKNOWN while it works the merge state out, which is not a change.
	if mergeable := str(pr["mergeable"]); mergeable != "UNKNOWN" {
		out.Merge = mergeable + " " + str(pr["mergeStateStatus"])
	}
	threads, _ := pr["reviewThreads"].(map[string]any)
	open := 0
	for _, thread := range nodes(threads["nodes"]) {
		if !boolv(thread["isResolved"]) {
			open++
		}
	}
	out.Reviews = fmt.Sprintf("%s %d/%d", str(pr["reviewDecision"]), open, int(num(threads["totalCount"])))
	return out
}

func stateCounts(raw any) string {
	states := nodes(raw)
	counts := make([]string, 0, len(states))
	for _, n := range states {
		counts = append(counts, fmt.Sprintf("%s=%d", str(n["state"]), int(num(n["count"]))))
	}
	slices.Sort(counts)
	return strings.Join(counts, ",")
}
