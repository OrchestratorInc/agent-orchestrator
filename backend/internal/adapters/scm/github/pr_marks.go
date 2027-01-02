package github

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	prMarkThreadLimit = 100
	prMarkUnknown     = "UNKNOWN"
)

var prMarkFields = fmt.Sprintf(`state isDraft headRefOid reviewDecision mergeable mergeStateStatus mergeQueueEntry{ state position }
commits(last:1){ nodes{ commit{ statusCheckRollup{ state contexts{ checkRunCountsByState{ state count } statusContextCountsByState{ state count } } } } } }
reviewThreads(first:%d){ totalCount nodes{ isResolved } }`, prMarkThreadLimit)

var _ ports.SCMPRMarker = (*Provider)(nil)

// PullRequestMarks implements ports.SCMPRMarker.
func (p *Provider) PullRequestMarks(ctx context.Context, refs []ports.SCMPRRef) ([]ports.SCMPRMark, error) {
	if len(refs) == 0 {
		return nil, nil
	}
	query, aliases := buildPRQuery(refs, func(ports.SCMPRRef) string { return prMarkFields })
	data, err := p.client.doGraphQL(ctx, query, nil)
	if err != nil && !onlyPRsNotFound(err, data, aliases) {
		return nil, err
	}
	marks := make([]ports.SCMPRMark, len(refs))
	for i, alias := range aliases {
		repo, _ := data[alias].(map[string]any)
		if pr, _ := repo["pullRequest"].(map[string]any); pr != nil {
			marks[i] = prMark(pr)
		}
	}
	return marks, nil
}

func prMark(pr map[string]any) ports.SCMPRMark {
	queue, _ := pr["mergeQueueEntry"].(map[string]any)
	rollup := statusRollup(pr)
	contexts, _ := rollup["contexts"].(map[string]any)
	mark := ports.SCMPRMark{State: fmt.Sprintf("%s|%t|%s|%s|%s:%d|%s|%s|%s",
		str(pr["state"]), boolv(pr["isDraft"]), str(pr["headRefOid"]), str(pr["reviewDecision"]),
		str(queue["state"]), int(num(queue["position"])),
		str(rollup["state"]), countsByState(contexts["checkRunCountsByState"]), countsByState(contexts["statusContextCountsByState"]))}
	mergeable, mergeState := str(pr["mergeable"]), str(pr["mergeStateStatus"])
	if mergeable != prMarkUnknown && mergeState != prMarkUnknown {
		mark.Merge = mergeable + "|" + mergeState
	}
	threads, _ := pr["reviewThreads"].(map[string]any)
	resolved := nodes(threads["nodes"])
	if total := int(num(threads["totalCount"])); threads != nil && total <= len(resolved) {
		var b strings.Builder
		_, _ = fmt.Fprintf(&b, "%d:", total)
		for _, thread := range resolved {
			_, _ = fmt.Fprintf(&b, "%t,", boolv(thread["isResolved"]))
		}
		mark.Threads = b.String()
	}
	return mark
}

func countsByState(v any) string {
	counts := nodes(v)
	parts := make([]string, len(counts))
	for i, c := range counts {
		parts[i] = fmt.Sprintf("%s=%d", str(c["state"]), int(num(c["count"])))
	}
	sort.Strings(parts)
	return strings.Join(parts, ",")
}
