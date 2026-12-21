package agent

import (
	"context"
	"sort"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// startupBinaryProbeTimeout bounds the first-render prerequisite check. It
// only resolves executable paths; it never starts an agent CLI or probes
// authentication.
var startupBinaryProbeTimeout = 500 * time.Millisecond

// ProbeResult describes launch-fresh readiness for one supported agent.
type ProbeResult struct {
	Agent     Info `json:"agent"`
	Supported bool `json:"supported"`
	Installed bool `json:"installed"`
}

// Info is the legacy user-facing identity for an agent adapter.
type Info struct {
	ID         string                `json:"id"`
	Label      string                `json:"label"`
	AuthStatus ports.AgentAuthStatus `json:"authStatus,omitempty" enum:"authorized,unauthorized,unknown,configured" description:"Auth probe result. authorized means a provider round-trip accepted the credential; configured means a credential exists locally but was never validated, and must not be presented as ready; spawn remains the authoritative validation point."`
	UsageCount int                   `json:"usageCount,omitempty" description:"Number of retained sessions currently attributed to this agent."`
	LastUsedAt *time.Time            `json:"lastUsedAt,omitempty" format:"date-time" description:"Creation time of the newest retained session currently attributed to this agent."`
}

// Inventory is the compatibility projection consumed by older clients.
type Inventory struct {
	Supported  []Info `json:"supported" description:"Agents supported by this daemon build."`
	Installed  []Info `json:"installed" description:"Agents whose binary resolved during the latest best-effort local catalog probe."`
	Authorized []Info `json:"authorized" description:"Compatibility list of installed agents whose local auth probe recently returned authorized. Advisory and stale-prone; spawn may still fail."`
}

// Readiness is the normalized, daemon-owned readiness response.
type Readiness struct {
	Agents []domain.AgentReadinessSnapshot `json:"agents"`
}

// CachedReadiness returns the current in-memory snapshots without native work.
func (s *Service) CachedReadiness(ctx context.Context) (Readiness, error) {
	if err := ctx.Err(); err != nil {
		return Readiness{}, err
	}
	return s.withReadinessUsage(ctx, s.readiness.Snapshot())
}

// EnsureReadiness waits for the checks required by purpose. Empty agentIDs
// selects all supported harnesses.
func (s *Service) EnsureReadiness(ctx context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose) (Readiness, error) {
	return s.ensureReadiness(ctx, agentIDs, purpose, readinessInvalidateAll)
}

func (s *Service) ensureReadiness(ctx context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose, requested readinessInvalidation) (Readiness, error) {
	items, err := s.readiness.ensure(ctx, agentIDs, purpose, requested)
	if err != nil {
		var unsupported unsupportedAgentError
		if errors.As(err, &unsupported) {
			return Readiness{}, apierr.Invalid("UNKNOWN_AGENT_ID", "Unknown agent adapter: "+unsupported.id, map[string]any{"agentId": unsupported.id})
		}
		if !purpose.Valid() {
			return Readiness{}, apierr.Invalid("INVALID_READINESS_PURPOSE", "Purpose must be display or launch", map[string]any{"purpose": purpose})
		}
		return Readiness{}, err
	}
	return s.withReadinessUsage(ctx, items)
}

// EnsureChangedReadiness re-checks only the agents among agentIDs whose
// binary or sign-in file changed since their last check, and returns their
// snapshots. A return to the app uses it for unused, signed-in agents.
func (s *Service) EnsureChangedReadiness(ctx context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose) (Readiness, error) {
	items, err := s.readiness.EnsureIfChanged(ctx, agentIDs, purpose)
	if err != nil {
		var unsupported unsupportedAgentError
		if errors.As(err, &unsupported) {
			return Readiness{}, apierr.Invalid("UNKNOWN_AGENT_ID", "Unknown agent adapter: "+unsupported.id, map[string]any{"agentId": unsupported.id})
		}
		if !purpose.Valid() {
			return Readiness{}, apierr.Invalid("INVALID_READINESS_PURPOSE", "Purpose must be display or launch", map[string]any{"purpose": purpose})
		}
		return Readiness{}, err
	}
	return s.withReadinessUsage(ctx, items)
}

// EnsureInstallationReadiness refreshes installation observations older than
// the display policy, without authentication checks, and returns every
// snapshot. Periodic work uses it so a harness installed outside AO since the
// last observation is seen without anyone opening a page.
func (s *Service) EnsureInstallationReadiness(ctx context.Context) (Readiness, error) {
	items, err := s.readiness.EnsureInstallation(ctx, nil, domain.AgentReadinessPurposeDisplay)
	if err != nil {
		return Readiness{}, err
	}
	return s.withReadinessUsage(ctx, items)
}

// EnsureAgentReadiness is the narrow service boundary used by launch paths.
func (s *Service) EnsureAgentReadiness(ctx context.Context, agentID string, purpose domain.AgentReadinessPurpose) (domain.AgentReadinessSnapshot, error) {
	result, err := s.EnsureReadiness(ctx, []string{agentID}, purpose)
	if err != nil {
		return domain.AgentReadinessSnapshot{}, err
	}
	return result.Agents[0], nil
}

// InvalidateAgentInstallation marks an agent's installation observation stale.
func (s *Service) InvalidateAgentInstallation(agentID string) {
	s.readiness.Invalidate(agentID, readinessInvalidateInstallation)
	if item, ok := s.agent(agentID); ok {
		if invalidator, ok := item.Agent.(ports.AgentBinaryResolutionInvalidator); ok {
			invalidator.InvalidateBinaryResolution()
		}
	}
	s.InvalidateModelCatalogs(agentID)
}

// InvalidateAgentAuthentication marks an agent's authentication observation stale.
func (s *Service) InvalidateAgentAuthentication(agentID string) {
	s.invalidateAgentAuthentication(s.readiness.ctx, agentID, readinessInvalidateAuthentication)
}

func (s *Service) invalidateAgentAuthentication(ctx context.Context, agentID string, mode readinessInvalidation) {
	if item, ok := s.agent(agentID); ok {
		if cache, ok := item.Agent.(ports.AgentAuthCacheInvalidator); ok {
			cache.InvalidateAuthCache()
		}
	}
	s.readiness.invalidate(ctx, agentID, mode)
	s.InvalidateModelCatalogs(agentID)
	if agentID == string(domain.HarnessCodex) && s.codexAccounts != nil {
		if accountID := s.codexAccounts.activeAccountID(); accountID != "" {
			s.codexAccounts.invalidate(accountID)
		}
	}
}

// RecheckAgent schedules a non-blocking display readiness ensure.
func (s *Service) RecheckAgent(agentID string) {
	go func() {
		if _, err := s.readiness.Ensure(s.readiness.ctx, []string{agentID}, domain.AgentReadinessPurposeDisplay); err != nil {
			s.logger.Warn("agent readiness recheck failed", "agent", agentID, "err", err)
		}
	}()
}

// WarmReadiness starts the coordinator's bounded asynchronous warm-up and
// signals after its installation and authentication passes finish. Model
// catalog updates wait for the first pass; the saved catalog is served before it.
// It returns at once: the daemon calls it while starting, and listing the
// sessions to choose the harnesses to sign-in check reads every record.
func (s *Service) WarmReadiness() <-chan struct{} {
	out := make(chan struct{})
	go func() {
		<-s.warmReadiness()
		if s.readinessWarm != nil {
			s.readinessWarmOnce.Do(func() { close(s.readinessWarm) })
		}
		close(out)
	}()
	return out
}

// warmReadiness checks sign-in at launch only for the harnesses this install
// has sessions for, or for every harness when the sessions cannot be read.
func (s *Service) warmReadiness() <-chan struct{} {
	if used, ok := s.usedHarnesses(s.readiness.ctx); ok {
		return s.readiness.WarmUsed(used)
	}
	return s.readiness.Warm()
}

func (s *Service) withReadinessUsage(ctx context.Context, snapshots []domain.AgentReadinessSnapshot) (Readiness, error) {
	if s.sessions == nil {
		return Readiness{Agents: snapshots}, nil
	}
	records, err := s.sessions.ListAllSessions(ctx)
	if err != nil {
		return Readiness{}, errors.Errorf("list sessions for agent usage: %w", err)
	}
	usageByAgent := make(map[string]sessionUsage)
	for _, record := range records {
		if record.Harness == "" {
			continue
		}
		usage := usageByAgent[string(record.Harness)]
		usage.count++
		if record.CreatedAt.After(usage.lastUsedAt) {
			usage.lastUsedAt = record.CreatedAt
		}
		usageByAgent[string(record.Harness)] = usage
	}
	for i := range snapshots {
		usage := usageByAgent[snapshots[i].ID]
		snapshots[i].UsageCount = usage.count
		if !usage.lastUsedAt.IsZero() {
			lastUsedAt := usage.lastUsedAt
			snapshots[i].LastUsedAt = &lastUsedAt
		}
	}
	return Readiness{Agents: snapshots}, nil
}

// List is the legacy projection of the cached readiness snapshot. It never
// performs native work.
func (s *Service) List(ctx context.Context) (Inventory, error) {
	readiness, err := s.CachedReadiness(ctx)
	if err != nil {
		return Inventory{}, err
	}
	return projectInventory(readiness.Agents), nil
}

// Refresh is the legacy projection of an explicit forced display refresh.
func (s *Service) Refresh(ctx context.Context) (Inventory, error) {
	items, err := s.readiness.Force(ctx, nil, domain.AgentReadinessPurposeDisplay)
	if err != nil {
		return Inventory{}, err
	}
	readiness, err := s.withReadinessUsage(ctx, items)
	if err != nil {
		return Inventory{}, err
	}
	return projectInventory(readiness.Agents), nil
}

// RefreshFresh is retained for the system-check compatibility boundary.
func (s *Service) RefreshFresh(ctx context.Context) (Inventory, error) {
	return s.Refresh(ctx)
}

// Presence says how a startup search for an installed agent CLI ended.
type Presence uint8

const (
	// PresenceFound means a supported agent CLI is installed.
	PresenceFound Presence = iota + 1
	// PresenceMissing means every installation check finished and none found an
	// agent CLI. Only this result proves that the machine has no agent.
	PresenceMissing
	// PresenceUnconfirmed means no agent was confirmed, but at least one check
	// timed out, failed, or was still running when the wait ended, so the
	// absence of an agent is not proven.
	PresenceUnconfirmed
)

// FindInstalledBinary returns one installed agent CLI without running any
// agent process or authentication probe. It is used by the desktop's startup
// prerequisite gate.
func (s *Service) FindInstalledBinary(ctx context.Context) (Info, Presence) {
	if ctx.Err() != nil {
		return Info{}, PresenceUnconfirmed
	}
	waitCtx, cancel := context.WithTimeout(ctx, startupBinaryProbeTimeout)
	defer cancel()
	snapshot, search := s.readiness.FindInstalled(waitCtx, domain.AgentReadinessPurposeLaunch)
	if search != PresenceFound {
		return Info{}, search
	}
	return readinessInfo(snapshot), PresenceFound
}

type sessionUsage struct {
	count      int
	lastUsedAt time.Time
}

// Probe is the legacy projection of a targeted launch ensure. Explicit probes
// always invalidate authentication first so a user checking immediately after
// login cannot receive the cached pre-login observation.
func (s *Service) Probe(ctx context.Context, agentID string) (ProbeResult, error) {
	if err := ctx.Err(); err != nil {
		return ProbeResult{}, err
	}
	if _, ok := s.agent(agentID); !ok {
		return ProbeResult{Agent: Info{ID: agentID}, Supported: false, Installed: false}, nil
	}
	if agentID == string(domain.HarnessCodex) {
		s.reconcileCodexDeviceCredentialForRecheck(ctx)
	}
	s.invalidateAgentAuthentication(ctx, agentID, readinessRecheckAuthentication)
	readiness, err := s.ensureReadiness(ctx, []string{agentID}, domain.AgentReadinessPurposeLaunch, readinessInvalidateAll|readinessRecheckAuthentication)
	if err != nil {
		return ProbeResult{}, err
	}
	snapshot := readiness.Agents[0]
	if agentID == string(domain.HarnessOpenCodeV2) && snapshot.Authentication.Freshness != domain.AgentReadinessFresh {
		snapshot.Authentication.State = domain.AgentAuthenticationUnknown
	}
	return ProbeResult{
		Agent: readinessInfo(snapshot), Supported: true,
		// Compatibility clients historically interpreted false as definitely
		// missing. Unknown must remain advisory under the normalized contract.
		Installed: snapshot.Installation.State != domain.AgentInstallationNotInstalled,
	}, nil
}

func projectInventory(snapshots []domain.AgentReadinessSnapshot) Inventory {
	inventory := Inventory{Supported: make([]Info, 0, len(snapshots)), Installed: []Info{}, Authorized: []Info{}}
	for _, snapshot := range snapshots {
		info := readinessInfo(snapshot)
		inventory.Supported = append(inventory.Supported, info)
		if snapshot.Installation.State == domain.AgentInstallationInstalled {
			inventory.Installed = append(inventory.Installed, info)
		}
		if snapshot.Authentication.State == domain.AgentAuthenticationAuthorized || snapshot.Authentication.State == domain.AgentAuthenticationNotApplicable {
			inventory.Authorized = append(inventory.Authorized, info)
		}
	}
	sortInfosByUsage(inventory.Supported)
	sortInfosByUsage(inventory.Installed)
	sortInfosByUsage(inventory.Authorized)
	return inventory
}

func sortInfosByUsage(infos []Info) {
	sort.SliceStable(infos, func(i, j int) bool {
		if infos[i].UsageCount != infos[j].UsageCount {
			return infos[i].UsageCount > infos[j].UsageCount
		}
		var left, right time.Time
		if infos[i].LastUsedAt != nil {
			left = *infos[i].LastUsedAt
		}
		if infos[j].LastUsedAt != nil {
			right = *infos[j].LastUsedAt
		}
		if !left.Equal(right) {
			return left.After(right)
		}
		if infos[i].Label != infos[j].Label {
			return infos[i].Label < infos[j].Label
		}
		return infos[i].ID < infos[j].ID
	})
}

func readinessInfo(snapshot domain.AgentReadinessSnapshot) Info {
	status := ports.AgentAuthStatusUnknown
	switch snapshot.Authentication.State {
	case domain.AgentAuthenticationAuthorized, domain.AgentAuthenticationNotApplicable:
		status = ports.AgentAuthStatusAuthorized
	case domain.AgentAuthenticationConfigured:
		status = ports.AgentAuthStatusConfigured
	case domain.AgentAuthenticationUnauthorized:
		status = ports.AgentAuthStatusUnauthorized
	}
	return Info{
		ID: snapshot.ID, Label: snapshot.Label, AuthStatus: status,
		UsageCount: snapshot.UsageCount, LastUsedAt: snapshot.LastUsedAt,
	}
}

// usedHarnesses lists the harnesses this install has sessions for. ok is false
// when there is no session store or it cannot be read, and callers then keep
// the warm-everything behavior.
func (s *Service) usedHarnesses(ctx context.Context) ([]string, bool) {
	if s.sessions == nil {
		return nil, false
	}
	records, err := s.sessions.ListAllSessions(ctx)
	if err != nil {
		return nil, false
	}
	seen := map[string]bool{}
	var used []string
	for _, record := range records {
		id := string(record.Harness)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		used = append(used, id)
	}
	return used, true
}
