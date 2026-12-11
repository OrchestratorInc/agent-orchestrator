package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
)

// A project's worker host pool (domain.ProjectConfig.WorkerHosts) lets one
// orchestrator spread its workers over the account's machines. The CLI does
// the placement because only the CLI holds the account sign-in that reaches
// other machines' daemons; each daemon still owns its own sessions.

const (
	workerHostLocal = "local"
	workerHostAuto  = "auto"
	// workerHostProbeTimeout bounds one machine's answer during placement, so
	// one slow machine cannot hold up a spawn on the others.
	workerHostProbeTimeout = 20 * time.Second
)

// parseWorkerHostFlags turns repeated --worker-host NAME[:MAX_WORKERS] values
// into the pool. A single empty value clears it.
func parseWorkerHostFlags(values []string) ([]workerHostConfig, error) {
	if len(values) == 1 && strings.TrimSpace(values[0]) == "" {
		return nil, nil
	}
	hosts := make([]workerHostConfig, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" {
			return nil, usageError{errors.New("--worker-host: an empty value clears the pool and cannot be combined with hosts")}
		}
		host := workerHostConfig{Host: value}
		if name, limit, ok := strings.Cut(value, ":"); ok {
			n, err := strconv.Atoi(limit)
			if err != nil || n < 0 {
				return nil, usageError{fmt.Errorf("--worker-host %q: MAX_WORKERS after the colon must be a whole number (0 for no cap)", value)}
			}
			host = workerHostConfig{Host: strings.TrimSpace(name), MaxWorkers: n}
		}
		hosts = append(hosts, host)
	}
	return hosts, nil
}

// mergeWorkerHostProjects keeps each host's project id from the saved pool:
// --worker-host has no way to name it, so replacing the pool must not lose it.
func mergeWorkerHostProjects(next, saved []workerHostConfig) []workerHostConfig {
	for i := range next {
		for _, old := range saved {
			if strings.EqualFold(old.Host, next[i].Host) {
				next[i].Project = old.Project
				break
			}
		}
	}
	return next
}

func isLocalWorkerHost(name string) bool {
	return strings.EqualFold(strings.TrimSpace(name), workerHostLocal)
}

// workerHostCandidate is one pool machine as placement found it.
type workerHostCandidate struct {
	entry workerHostConfig
	// liveWorkers counts the machine's live worker sessions in every project.
	liveWorkers int
	project     projectDetails
	err         error
}

// pickWorkerHost returns the index of the reachable candidate with the fewest
// live workers that is under its cap, the earlier one on a tie, so the pool
// order is the preference order. It explains every machine it passed over
// when none is left.
func pickWorkerHost(candidates []workerHostCandidate) (int, error) {
	best := -1
	reasons := make([]string, 0, len(candidates))
	for i, cand := range candidates {
		switch {
		case cand.err != nil:
			reasons = append(reasons, cand.entry.Host+": "+cand.err.Error())
		case cand.entry.MaxWorkers > 0 && cand.liveWorkers >= cand.entry.MaxWorkers:
			reasons = append(reasons, fmt.Sprintf("%s: full (%d of %d workers)", cand.entry.Host, cand.liveWorkers, cand.entry.MaxWorkers))
		case best == -1 || cand.liveWorkers < candidates[best].liveWorkers:
			best = i
		}
	}
	if best == -1 {
		if len(reasons) == 0 {
			return -1, errors.New("the project's worker host pool is empty")
		}
		return -1, fmt.Errorf("no machine in the project's worker host pool can take a worker:\n  %s", strings.Join(reasons, "\n  "))
	}
	return best, nil
}

// onWorkerHost returns a command context whose daemon calls go to the named
// machine, or to this one for local.
func (c *commandContext) onWorkerHost(name string) *commandContext {
	if isLocalWorkerHost(name) {
		return &commandContext{deps: c.deps}
	}
	return &commandContext{deps: c.deps, host: name}
}

// probeWorkerHost reads whether the machine has the project and how many
// worker sessions it runs now.
func (c *commandContext) probeWorkerHost(ctx context.Context, entry workerHostConfig, projectID string) workerHostCandidate {
	cand := workerHostCandidate{entry: entry}
	ctx, cancel := context.WithTimeout(ctx, workerHostProbeTimeout)
	defer cancel()
	on := c.onWorkerHost(entry.Host)
	id := cmp.Or(entry.Project, projectID)
	var got projectGetResult
	if err := on.getJSON(ctx, "projects/"+url.PathEscape(id), &got); err != nil {
		var apiErr apiResponseError
		if errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound {
			cand.err = fmt.Errorf("has no project %s; add the repository there with `ao project add` or set its project id in workerHosts", id)
			return cand
		}
		cand.err = err
		return cand
	}
	if got.Status == "degraded" {
		cand.err = fmt.Errorf("project %s is degraded there (%s)", id, got.Project.ResolveError)
		return cand
	}
	cand.project = got.Project
	var list sessionListResponse
	if err := on.getJSON(ctx, apiPath("sessions", url.Values{"active": {"true"}}), &list); err != nil {
		cand.err = err
		return cand
	}
	for _, sess := range list.Sessions {
		// Counted as the daemon's worker cap counts: not orchestrators, and
		// not a bot's home session.
		if sess.Kind != "orchestrator" && sess.Kind != "bot" && !sess.IsTerminated {
			cand.liveWorkers++
		}
	}
	return cand
}

// workerPlacement is where a spawn runs. A zero placement is this machine
// with no pool, which is what every spawn did before pools.
type workerPlacement struct {
	// host is the pool entry's name, "local" for this machine, or "" with no
	// pool and no --host.
	host    string
	on      *commandContext
	project projectDetails
	// maxWorkers is the machine's cap from the pool, which its daemon enforces
	// at creation; zero for none.
	maxWorkers int
	// unlock ends the placement lock; nil when none is held.
	unlock func()
}

func (p workerPlacement) remote() bool { return p.host != "" && !isLocalWorkerHost(p.host) }

// release ends the placement lock. It is safe to call more than once.
func (p *workerPlacement) release() {
	if p.unlock != nil {
		p.unlock()
		p.unlock = nil
	}
}

// workerPlacementLockWait bounds the wait for another spawn on this machine
// to finish placing its worker; a placement holds the lock only until the
// daemon has created the session, not while it starts.
const workerPlacementLockWait = 2 * time.Minute

// lockWorkerPlacement serializes placements made from this machine, from the
// load probe until the session exists, so concurrent spawns of one
// orchestrator spread over the pool instead of all picking the same machine.
// The cap itself is enforced by the worker's daemon (maxLiveWorkers), which
// also covers spawns placed from other machines.
func lockWorkerPlacement(ctx context.Context) (func(), error) {
	cfg, err := config.Load()
	if err != nil {
		return nil, err
	}
	lock, err := datadirlock.AcquireNamed(ctx, cfg.DataDir, "worker-placement.lock", workerPlacementLockWait)
	switch {
	case errors.Is(err, datadirlock.ErrUnsupported):
		return func() {}, nil
	case errors.Is(err, datadirlock.ErrLocked):
		return nil, errors.New("another ao spawn on this machine is still placing its worker; try again")
	case err != nil:
		return nil, err
	}
	return func() { _ = lock.Release() }, nil
}

// errTokenRemotePlacement refuses a worker on another machine to an agent
// token caller. A --host call runs as the signed-in account, so it would not
// run as the token.
var errTokenRemotePlacement = exitError{code: exitRefused, err: errors.New("starting a worker on another machine is refused while " + agentTokenEnv + " is set: it would run as your signed-in account, not as the token")}

// placeWorker picks the machine a new worker starts on. requested is --host:
// empty or auto uses the project's pool, local keeps it here, and a name
// picks that machine whether or not the pool lists it.
func (c *commandContext) placeWorker(ctx context.Context, warn io.Writer, requested string, project projectDetails) (workerPlacement, error) {
	here := workerPlacement{on: c, project: project}
	var pool []workerHostConfig
	if project.Config != nil {
		pool = project.Config.WorkerHosts
	}
	requested = strings.TrimSpace(requested)
	switch {
	case isLocalWorkerHost(requested):
		// No probe, but the pool's cap for this machine still goes to its
		// daemon, which enforces it.
		here.host = workerHostLocal
		entry, err := c.poolEntry(ctx, pool, workerHostLocal)
		if err != nil {
			return workerPlacement{}, err
		}
		here.maxWorkers = entry.MaxWorkers
		return here, nil
	case requested == "" && len(pool) == 0:
		return here, nil
	case requested == "" || strings.EqualFold(requested, workerHostAuto):
		if len(pool) == 0 {
			return workerPlacement{}, usageError{fmt.Errorf("--host auto: project %s has no worker host pool; set one with `ao project set-config %s --worker-host <name>`", project.ID, project.ID)}
		}
	default:
		// Refused before resolving the name: no account read can make it
		// allowed.
		if os.Getenv(agentTokenEnv) != "" {
			return workerPlacement{}, errTokenRemotePlacement
		}
		entry, err := c.poolEntry(ctx, pool, requested)
		if err != nil {
			return workerPlacement{}, fmt.Errorf("--host %s: %w", requested, err)
		}
		pool = []workerHostConfig{entry}
	}
	// An agent token caller may only place on this machine.
	if os.Getenv(agentTokenEnv) != "" {
		local := make([]workerHostConfig, 0, 1)
		for _, entry := range pool {
			if isLocalWorkerHost(entry.Host) {
				local = append(local, entry)
			}
		}
		if len(local) == 0 {
			return workerPlacement{}, errTokenRemotePlacement
		}
		pool = local
	}
	unlock, err := lockWorkerPlacement(ctx)
	if err != nil {
		return workerPlacement{}, err
	}
	placed := false
	defer func() {
		if !placed {
			unlock()
		}
	}()
	candidates := make([]workerHostCandidate, len(pool))
	var wg sync.WaitGroup
	for i, entry := range pool {
		wg.Go(func() { candidates[i] = c.probeWorkerHost(ctx, entry, project.ID) })
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return workerPlacement{}, err
	}
	pick, err := pickWorkerHost(candidates)
	if err != nil {
		return workerPlacement{}, err
	}
	for i, cand := range candidates {
		if i != pick && cand.err != nil {
			_, _ = fmt.Fprintf(warn, "skipped %s: %v\n", cand.entry.Host, cand.err)
		}
	}
	chosen := candidates[pick]
	placed = true
	return workerPlacement{host: chosen.entry.Host, on: c.onWorkerHost(chosen.entry.Host), project: chosen.project, maxWorkers: chosen.entry.MaxWorkers, unlock: unlock}, nil
}

// poolEntry is the pool's entry for name, so its project id and cap apply,
// or a bare entry for a machine the pool does not list. The pool and --host
// may each name a machine by its name or its id. When the saved account list
// cannot tie them together, --host is resolved the way the call to it will
// be, reading the account again if needed, so a machine added since sign-in
// still gets its own entry. A name that cannot be resolved is an error: a
// bare entry would drop the pool's project and cap if a later read found it.
func (c *commandContext) poolEntry(ctx context.Context, pool []workerHostConfig, name string) (workerHostConfig, error) {
	var hosts []accountHost
	if login, err := readCLILogin(); err == nil && login != nil {
		hosts = login.Hosts
	}
	if entry, ok := matchPoolEntry(pool, name, hosts); ok {
		return entry, nil
	}
	if isLocalWorkerHost(name) {
		return workerHostConfig{Host: name}, nil
	}
	resolved, err := c.onWorkerHost(name).resolveHost(ctx, false)
	if err != nil {
		return workerHostConfig{}, err
	}
	if entry, ok := matchPoolEntry(pool, name, []accountHost{resolved}); ok {
		return entry, nil
	}
	return workerHostConfig{Host: name}, nil
}

func matchPoolEntry(pool []workerHostConfig, name string, hosts []accountHost) (workerHostConfig, bool) {
	for _, entry := range pool {
		if sameAccountHost(entry.Host, name, hosts) {
			entry.Host = name
			return entry, true
		}
	}
	return workerHostConfig{}, false
}

// sameAccountHost reports whether a and b name the same machine: equal
// ignoring case, or one is the id and the other the name of one machine.
func sameAccountHost(a, b string, hosts []accountHost) bool {
	if strings.EqualFold(a, b) {
		return true
	}
	for _, host := range hosts {
		if (host.HostID == a && strings.EqualFold(host.Label, b)) || (host.HostID == b && strings.EqualFold(host.Label, a)) {
			return true
		}
	}
	return false
}

// remoteWorkerBrief tells a worker on another machine how to reach the
// orchestrator that started it. The daemon there has no parent session to
// name, so the spawn prompt carries the route.
func (c *commandContext) remoteWorkerBrief(ctx context.Context, warn io.Writer, placedOn string) string {
	parent := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if parent == "" {
		return ""
	}
	var status remoteHostStatus
	if err := c.getJSON(ctx, "mobile/status", &status); err != nil || status.HostID == "" || !status.AccountLinked {
		_, _ = fmt.Fprintf(warn, "this machine is not on your account, so the worker on %s cannot message %s; run `ao remote on` here to let it\n", placedOn, parent)
		return ""
	}
	return fmt.Sprintf("\n\n## Reaching your orchestrator\n\n"+
		"Orchestrator session %[1]s on another machine (id %[2]s) started you, so `ao send --session %[1]s` here cannot reach it. "+
		"Message it with `ao send --host %[2]s --session %[1]s --message \"[from %[3]s on $AO_SESSION_ID] <your message>\"`, "+
		"only for true blockers, cross-session coordination, or decisions you cannot resolve yourself.", parent, status.HostID, placedOn)
}

// remoteSessionList is one other machine's part of `ao session ls --json`.
type remoteSessionList struct {
	Host    string             `json:"host"`
	Project string             `json:"project"`
	Data    []sessionListEntry `json:"data"`
	Error   string             `json:"error,omitempty"`
}

// remoteWorkerHosts is the project's pool without this machine, or nothing
// when the list is not of one project on this machine.
func (c *commandContext) remoteWorkerHosts(ctx context.Context, projectID string) []workerHostConfig {
	if projectID == "" || c.host != "" {
		return nil
	}
	var got projectGetResult
	if err := c.getJSON(ctx, "projects/"+url.PathEscape(projectID), &got); err != nil || got.Project.Config == nil {
		return nil
	}
	remote := make([]workerHostConfig, 0, len(got.Project.Config.WorkerHosts))
	for _, entry := range got.Project.Config.WorkerHosts {
		if !isLocalWorkerHost(entry.Host) {
			remote = append(remote, entry)
		}
	}
	return remote
}

// listPoolSessions reads the project's sessions on each other pool machine at
// once. A machine that does not answer is reported, not fatal: the list is
// still useful without it.
func (c *commandContext) listPoolSessions(ctx context.Context, pool []workerHostConfig, projectID string, opts sessionListOptions, agent string) ([]remoteSessionList, [][]sessionDTO, []map[string][]sessionPRSummaryDTO) {
	lists := make([]remoteSessionList, len(pool))
	sessions := make([][]sessionDTO, len(pool))
	summaries := make([]map[string][]sessionPRSummaryDTO, len(pool))
	var wg sync.WaitGroup
	for i, entry := range pool {
		wg.Go(func() {
			probeCtx, cancel := context.WithTimeout(ctx, workerHostProbeTimeout)
			defer cancel()
			on := c.onWorkerHost(entry.Host)
			id := cmp.Or(entry.Project, projectID)
			lists[i] = remoteSessionList{Host: entry.Host, Project: id, Data: []sessionListEntry{}}
			params := sessionListParams(id, "")
			if !opts.includeTerminated {
				params.Set("active", "true")
			}
			var res sessionListResponse
			if err := on.getJSON(probeCtx, apiPath("sessions", params), &res); err != nil {
				lists[i].Error = err.Error()
				return
			}
			found := filterAndSortSessions(res.Sessions, opts.all)
			if agent != "" {
				found = slices.DeleteFunc(found, func(sess sessionDTO) bool { return sess.Harness != agent })
			}
			prs, err := on.listSessionPRSummaries(probeCtx, found)
			if err != nil {
				prs = nil
			}
			sessions[i], summaries[i] = found, prs
			lists[i].Data = sessionListEntries(found, prs)
		})
	}
	wg.Wait()
	return lists, sessions, summaries
}

// writePoolSessionLists prints each other machine's sessions under its name,
// after this machine's list.
func writePoolSessionLists(cmd *cobra.Command, lists []remoteSessionList, sessions [][]sessionDTO, summaries []map[string][]sessionPRSummaryDTO, now time.Time) error {
	out := cmd.OutOrStdout()
	for i, list := range lists {
		if _, err := fmt.Fprintf(out, "\non %s (add --host %s to manage these):\n", list.Host, list.Host); err != nil {
			return err
		}
		if list.Error != "" {
			if _, err := fmt.Fprintf(out, "  unavailable: %s\n", list.Error); err != nil {
				return err
			}
			continue
		}
		if err := writeSessionList(cmd, sessions[i], summaries[i], 0, 0, 0, now); err != nil {
			return err
		}
	}
	return nil
}

// projectWorkerPermission is the permission the project sets for its workers,
// the role's own setting before the project-wide one, or "" when it sets none.
func projectWorkerPermission(project projectDetails) string {
	if project.Config == nil {
		return ""
	}
	return cmp.Or(strings.TrimSpace(project.Config.Worker.AgentConfig.Permissions), strings.TrimSpace(project.Config.AgentConfig.Permissions))
}

// permissionModesStrictestFirst mirrors ports.PermissionModesStrictestFirst.
var permissionModesStrictestFirst = []string{"default", "accept-edits", "auto", "bypass-permissions"}

// permissionExceeds reports whether requested asks less often than ceiling.
// An unknown mode is left to the daemon, which refuses it.
func permissionExceeds(requested, ceiling string) bool {
	r, c := slices.Index(permissionModesStrictestFirst, requested), slices.Index(permissionModesStrictestFirst, ceiling)
	return r >= 0 && c >= 0 && r > c
}
