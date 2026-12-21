package memoryguard

import (
	"context"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/procmem"
)

// Reasons a live session is left out of the census.
const (
	SkipOrchestrator    = "orchestrator"
	SkipSubagent        = "subagent"
	SkipNoFence         = "no_launch_fence"
	SkipNoDedicatedHost = "no_dedicated_provider_host"
	SkipProbeFailed     = "root_probe_failed"
	SkipNoRoots         = "no_live_process_roots"
	SkipIdentityUnknown = "root_identity_unknown"
	SkipPIDReused       = "root_pid_reused"
	SkipOverlap         = "tree_shared_with_another_session"
	SkipProtected       = "tree_holds_protected_process"
)

const rootStartSlack = 2 * time.Second

// Skip is a live session the census could not attribute.
type Skip struct {
	SessionID domain.SessionID
	Reason    string
	Bytes     uint64
}

// Census is one attribution pass over every live session.
type Census struct {
	Candidates []Candidate
	Skips      []Skip
}

// Find returns the candidate for id, if the census attributed it.
func (c Census) Find(id domain.SessionID) (Candidate, bool) {
	for _, cand := range c.Candidates {
		if cand.SessionID == id {
			return cand, true
		}
	}
	return Candidate{}, false
}

// CensusDeps are the reads one census makes.
type CensusDeps struct {
	ListSessions  func(context.Context) ([]domain.SessionRecord, error)
	TerminalRoots func(context.Context, ports.RuntimeHandle) ([]ports.ProcessRoot, error)
	ChatHost      func(domain.SessionID) (pid int, startedBy time.Time, dedicated bool)
	Identities    func(context.Context) (map[int]procmem.Identity, error)
	Footprint     func(pid int) (uint64, error)
	Protected     []int
}

type measured struct {
	rec   domain.SessionRecord
	fence Fence
	roots []ProcessIdentity
	tree  []int
	bytes uint64
	skip  string
}

// TakeCensus attributes each live session's process tree to that session alone, or to no one.
func TakeCensus(ctx context.Context, deps CensusDeps) (Census, error) {
	recs, err := deps.ListSessions(ctx)
	if err != nil {
		return Census{}, errors.Errorf("list sessions: %w", err)
	}
	identities, err := deps.Identities(ctx)
	if err != nil {
		return Census{}, errors.Errorf("read process identities: %w", err)
	}
	children := map[int][]int{}
	for pid, identity := range identities {
		children[identity.PPID] = append(children[identity.PPID], pid)
	}
	var sessions []measured
	owners := map[int]int{}
	for _, rec := range recs {
		m, live := measure(ctx, deps, rec, identities, children)
		if !live {
			continue
		}
		for _, pid := range m.tree {
			owners[pid]++
			if held, err := deps.Footprint(pid); err == nil {
				m.bytes += held
			}
		}
		sessions = append(sessions, m)
	}
	protected := map[int]bool{}
	for _, pid := range deps.Protected {
		protected[pid] = true
	}
	var out Census
	for _, m := range sessions {
		if m.skip == "" {
			m.skip = exclusivity(m.tree, owners, protected)
		}
		if m.skip != "" {
			out.Skips = append(out.Skips, Skip{SessionID: m.rec.ID, Reason: m.skip, Bytes: m.bytes})
			continue
		}
		out.Candidates = append(out.Candidates, Candidate{
			SessionID: m.rec.ID,
			Fence:     m.fence,
			Idle:      domain.NormalizeSessionMode(m.rec.Mode) == domain.SessionModeChat && m.rec.Activity.State == domain.ActivityIdle,
			Bytes:     m.bytes,
			Roots:     m.roots,
			Processes: captured(m.tree, identities),
		})
	}
	return out, nil
}

func measure(ctx context.Context, deps CensusDeps, rec domain.SessionRecord, identities map[int]procmem.Identity, children map[int][]int) (m measured, live bool) {
	if rec.IsTerminated || rec.IsTaskPreparation || rec.HibernatedAt != nil || rec.MovedTo != nil ||
		rec.ProvisionState.WithDefault() != domain.SessionProvisionReady || rec.Activity.State == domain.ActivityExited {
		return measured{}, false
	}
	m = measured{rec: rec}
	var roots []ports.ProcessRoot
	if domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat {
		m.fence.ControllerGeneration = strings.TrimSpace(rec.Metadata.ControllerGeneration)
		m.skip = SkipNoDedicatedHost
		if pid, startedBy, dedicated := deps.ChatHost(rec.ID); pid > 0 {
			roots = []ports.ProcessRoot{{PID: pid, StartedBy: startedBy}}
			if dedicated {
				m.skip = ""
			}
		}
	} else {
		handle := strings.TrimSpace(rec.Metadata.RuntimeHandleID)
		m.fence.RuntimeLaunchID = strings.TrimSpace(rec.Metadata.RuntimeLaunchID)
		if handle == "" || deps.TerminalRoots == nil {
			m.skip = SkipNoRoots
		} else if found, err := deps.TerminalRoots(ctx, ports.RuntimeHandle{ID: handle}); err != nil {
			m.skip = SkipProbeFailed
		} else {
			roots = found
		}
		if m.skip == "" && len(roots) == 0 {
			m.skip = SkipNoRoots
		}
	}
	// An unverified tree still counts toward overlap, so doubt never makes another session look exclusive.
	m.tree = processTree(roots, identities, children)
	if m.skip != "" {
		return m, true
	}
	m.roots, m.skip = verifyRoots(roots, identities)
	switch {
	case m.skip != "":
		return m, true
	case rec.Kind == domain.KindOrchestrator:
		m.skip = SkipOrchestrator
	case rec.Kind == domain.KindSubagent:
		m.skip = SkipSubagent
	case m.fence == (Fence{}):
		m.skip = SkipNoFence
	}
	return m, true
}

func processTree(roots []ports.ProcessRoot, identities map[int]procmem.Identity, children map[int][]int) []int {
	seen := map[int]bool{}
	var tree, queue []int
	for _, root := range roots {
		queue = append(queue, root.PID)
	}
	for ; len(queue) > 0; queue = queue[1:] {
		pid := queue[0]
		if _, alive := identities[pid]; !alive || seen[pid] {
			continue
		}
		seen[pid] = true
		tree = append(tree, pid)
		queue = append(queue, children[pid]...)
	}
	return tree
}

func verifyRoots(roots []ports.ProcessRoot, identities map[int]procmem.Identity) ([]ProcessIdentity, string) {
	out := make([]ProcessIdentity, 0, len(roots))
	for _, root := range roots {
		identity, ok := identities[root.PID]
		switch {
		case !ok:
			return nil, SkipNoRoots
		case !identity.Known():
			return nil, SkipIdentityUnknown
		case !root.StartedBy.IsZero() && (identity.StartedAt.IsZero() || identity.StartedAt.After(root.StartedBy.Add(rootStartSlack))):
			return nil, SkipPIDReused
		}
		out = append(out, ProcessIdentity{PID: root.PID, Start: identity.Start})
	}
	return out, ""
}

func exclusivity(tree []int, owners map[int]int, protected map[int]bool) string {
	for _, pid := range tree {
		if pid <= 1 || protected[pid] {
			return SkipProtected
		}
		if owners[pid] > 1 {
			return SkipOverlap
		}
	}
	return ""
}

func captured(tree []int, identities map[int]procmem.Identity) []ProcessIdentity {
	out := make([]ProcessIdentity, 0, len(tree))
	for _, pid := range tree {
		if identity := identities[pid]; identity.Known() {
			out = append(out, ProcessIdentity{PID: pid, Start: identity.Start})
		}
	}
	return out
}

// Survivors counts the processes that are still the exact ones captured.
func Survivors(identities map[int]procmem.Identity, procs []ProcessIdentity) int {
	n := 0
	for _, proc := range procs {
		if identity, ok := identities[proc.PID]; ok && identity.Start == proc.Start {
			n++
		}
	}
	return n
}
