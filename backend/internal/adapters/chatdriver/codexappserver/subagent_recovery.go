package codexappserver

import (
	"context"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexreader"
)

// After a live reattach, a thread no launch names may be a child whose launch went
// out before the detach. Its launch chain is read back from the provider, at most
// maxSubagentDepth launches up, for at most maxSubagentRecoveries threads, each
// within subagentRecoveryWait. Recovery is best effort: a thread it cannot place
// goes out unfiled, as any thread no launch names does.
const (
	maxSubagentDepth      = 8
	maxSubagentRecoveries = 64
	subagentRecoveryWait  = 10 * time.Second
)

// recoverLaunchChain reads back the launches that lead to thread, which spoke
// after a live reattach with no launch naming it. A reconnect gets only what the
// host buffered while AO was away, so a launch delivered before the detach never
// comes again. It walks up the thread's ancestry to the root or to a thread already
// placed, then down, taking from each parent the newest launch that named the
// thread below. It runs off the pump, which holds the thread's events meanwhile,
// and always answers, with whatever it found.
func (c *conversation) recoverLaunchChain(thread string, placed map[string]bool, out chan<- codexreader.Recovery) {
	found := codexreader.Recovery{Thread: thread}
	defer func() {
		select {
		case out <- found:
		case <-c.pumpDone:
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), subagentRecoveryWait)
	defer cancel()

	chain := []string{thread}
	for {
		parent, err := c.parentThread(ctx, chain[len(chain)-1])
		if err != nil {
			c.log.Debug("codex subagent launch not recovered", "thread", thread, "error", err)
			return
		}
		if parent == "" || len(chain) > maxSubagentDepth {
			// Not a subagent, such as a provider-internal thread, or too deep to follow.
			return
		}
		chain = append(chain, parent)
		if parent == c.threadID || placed[parent] {
			break
		}
	}
	for i := len(chain) - 1; i > 0; i-- {
		parent, child := chain[i], chain[i-1]
		launch, err := c.launchNaming(ctx, parent, child)
		if err != nil || launch == "" {
			c.log.Debug("codex subagent launch not recovered", "thread", child, "parent", parent, "error", err)
			return
		}
		found.Placements = append(found.Placements, codexreader.Placement{Child: child, Launch: launch, Parent: parent})
	}
}

// parentThread is the thread that started thread, or "" for one no launch started.
func (c *conversation) parentThread(ctx context.Context, thread string) (string, error) {
	var resp codexproto.ThreadReadResponse
	if err := c.conn.request(ctx, codexproto.MethodThreadRead, codexproto.ThreadReadParams{ThreadID: thread}, &resp); err != nil {
		return "", err
	}
	return deref(resp.Thread.ParentThreadID), nil
}

// launchIndex is the newest launch on one parent thread naming each child, read
// once. mu is held across the read, so recoveries that need the same parent wait
// for that one read rather than each reading its whole history.
type launchIndex struct {
	mu       sync.Mutex
	launches map[string]string
}

// launchNaming is the newest launch on parent that names child. The parent's
// history is read once per reattach and shared by every child recovering under it;
// a read that fails is not kept, so a later recovery reads again.
func (c *conversation) launchNaming(ctx context.Context, parent, child string) (string, error) {
	c.launchIndexMu.Lock()
	if c.launchIndexes == nil {
		c.launchIndexes = map[string]*launchIndex{}
	}
	index := c.launchIndexes[parent]
	if index == nil {
		index = &launchIndex{}
		c.launchIndexes[parent] = index
	}
	c.launchIndexMu.Unlock()

	index.mu.Lock()
	defer index.mu.Unlock()
	if index.launches == nil {
		launches, err := c.readLaunches(ctx, parent)
		if err != nil {
			return "", err
		}
		index.launches = launches
	}
	return index.launches[child], nil
}

// readLaunches reads parent's history and indexes, for each child a launch named,
// the newest launch that named it.
func (c *conversation) readLaunches(ctx context.Context, parent string) (map[string]string, error) {
	includeTurns := true
	var resp struct {
		Thread struct {
			Turns []struct {
				Items []codexreader.ThreadItem `json:"items"`
			} `json:"turns"`
		} `json:"thread"`
	}
	if err := c.conn.request(ctx, codexproto.MethodThreadRead,
		codexproto.ThreadReadParams{ThreadID: parent, IncludeTurns: &includeTurns}, &resp); err != nil {
		return nil, err
	}
	launches := map[string]string{}
	// Oldest first, so a later launch naming the same child replaces an earlier one.
	for _, turn := range resp.Thread.Turns {
		for _, it := range turn.Items {
			for _, child := range codexreader.NamedChildren(it) {
				launches[child] = it.ItemID()
			}
		}
	}
	return launches, nil
}
