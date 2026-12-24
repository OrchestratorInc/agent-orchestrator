package conpty

import (
	"context"
	goruntime "runtime"
	"sort"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

func treeIdentities() func(context.Context) (map[int]procmem.Identity, error) {
	if goruntime.GOOS != "windows" {
		return nil
	}
	return procmem.Identities
}

// recordTree remembers the host and every process below it before Destroy
// stops the host. A tree recorded by an earlier failed Destroy is kept.
func (r *Runtime) recordTree(ctx context.Context, sess *hostSession) error {
	if r.identities == nil || sess.pid <= 0 {
		return nil
	}
	table, err := r.identities(ctx)
	if err != nil {
		return err
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if sess.tree == nil {
		sess.tree = map[int]procmem.Identity{}
	}
	host, ok := table[sess.pid]
	reused := !sess.startedBy.IsZero() && host.StartedAt.After(sess.startedBy)
	if ok && host.Known() && !reused {
		sess.tree[sess.pid] = host
	}
	growTree(sess.tree, table)
	return nil
}

// endTree confirms that every recorded process, and anything it started since,
// is gone. It kills survivors, which a failed or timed-out taskkill leaves, and
// reports an error when one stays.
func (r *Runtime) endTree(ctx context.Context, sess *hostSession) error {
	if r.identities == nil {
		return nil
	}
	poll := max(r.destroyPoll, time.Millisecond)
	deadline := time.Now().Add(r.destroyWait)
	var killErrs map[int]error
	for {
		table, err := r.identities(ctx)
		if err != nil {
			return errors.Errorf("conpty: confirm the agent processes exited: %w", err)
		}
		r.mu.Lock()
		growTree(sess.tree, table)
		survivors := liveTree(sess.tree, table)
		r.mu.Unlock()
		if len(survivors) == 0 {
			return nil
		}
		if killErrs != nil && !time.Now().Before(deadline) {
			failures := []error{errors.Errorf("conpty: agent processes %v are still alive after teardown", survivors)}
			for _, pid := range survivors {
				failures = append(failures, killErrs[pid])
			}
			return errors.Join(failures...)
		}
		killErrs = map[int]error{}
		for _, pid := range survivors {
			killErrs[pid] = r.killPID(pid)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(poll):
		}
	}
}

func (r *Runtime) killPID(pid int) error {
	process, err := r.processFinder(pid)
	if err != nil {
		return errors.Errorf("find agent process %d: %w", pid, err)
	}
	if err := process.Kill(); err != nil {
		return errors.Errorf("kill agent process %d: %w", pid, err)
	}
	return nil
}

// growTree adds every descendant of a recorded process to tree. Windows keeps a
// dead parent's pid on its children, so this also finds children of recorded
// processes that already exited. Start times keep out processes whose parent
// pid belonged to another process before or after the recorded one.
func growTree(tree, table map[int]procmem.Identity) {
	for grown := true; grown; {
		grown = false
		for pid, process := range table {
			parent, ok := tree[process.PPID]
			if !ok || !process.Known() || process.StartedAt.Before(parent.StartedAt) || tree[pid].Start == process.Start {
				continue
			}
			if now, live := table[process.PPID]; live && now.Start != parent.Start && !process.StartedAt.Before(now.StartedAt) {
				continue
			}
			tree[pid] = process
			grown = true
		}
	}
}

func liveTree(tree, table map[int]procmem.Identity) []int {
	var live []int
	for pid, process := range tree {
		if now, ok := table[pid]; ok && (!now.Known() || now.Start == process.Start) {
			live = append(live, pid)
		}
	}
	sort.Ints(live)
	return live
}
