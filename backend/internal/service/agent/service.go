package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
	"github.com/aoagents/agent-orchestrator/backend/pkg/agentcreds"
)

var (
	modelCatalogLoadTimeout = 30 * time.Second
	// modelEffortProbeTimeout bounds one selected-model effort probe. The probe
	// is separate from model discovery, so a timeout never affects the model list.
	modelEffortProbeTimeout = 15 * time.Second
	// Retained for compatibility with focused tests that construct an obviously
	// old timestamp; production freshness is calendar-day based below.
	modelCatalogTrustWindow = 6 * time.Hour
	// How long a cached catalog is trusted before AO asks a cache-first client to
	// revalidate in the background. Long, because rediscovery runs an agent CLI:
	// this covers drift a fingerprint cannot see, not routine correctness.
	modelCatalogMonitorInterval = time.Minute
	modelCatalogWakeThreshold   = 3 * time.Minute
	modelCatalogMaxRetries      = 3
	modelCatalogRetryDelays     = [...]time.Duration{time.Minute, 5 * time.Minute, 15 * time.Minute}

	// Claude Code access tokens last about eight hours, so this sees each one while it is valid.
	claudeLoginCheckInterval = 30 * time.Minute
)

// catalogNeedsRevalidation uses the machine's calendar date, not an elapsed
// duration. A catalog remains fresh through the user's local day and becomes
// due after midnight, including after timezone changes or sleep/wake.
func catalogNeedsRevalidation(lastSuccess, now time.Time) bool {
	if lastSuccess.IsZero() {
		return true
	}
	y, m, d := now.Date()
	ly, lm, ld := lastSuccess.In(now.Location()).Date()
	return y != ly || m != lm || d != ld
}

func catalogClockDiscontinuity(previous, now time.Time, previousZone string, previousOffset int) bool {
	zone, offset := now.Zone()
	return catalogNeedsRevalidation(previous, now) || now.Sub(previous) > modelCatalogWakeThreshold || zone != previousZone || offset != previousOffset || now.Before(previous)
}

type modelLoadMode uint8

const (
	modelLoadCached modelLoadMode = iota
	modelLoadRevalidate
	modelLoadRefresh
	// modelLoadSettledRetry is a revalidation a read starts for a catalog whose
	// last failure was settled (signed out): it runs although the retry budget
	// is spent, and keeps the saved catalog visible while it does.
	modelLoadSettledRetry
	modelLoadInvalidated
)

type modelCatalogCall struct {
	done       chan struct{}
	refresh    chan struct{} // closed under modelCallMu when an explicit refresh joins
	polling    bool          // an HTTP refresh returned early; guarded by modelCallMu
	cancel     context.CancelFunc
	catalog    ports.AgentModelCatalog
	err        error
	generation int64
	quieted    bool // the load hid a failure; set under modelCallMu, read after done
	discovered bool // the load reached Discover; read after done
	failure    *modelLoadFailure
}

// modelLoadFailure is a failed discovery, sent once the call stops accepting
// joiners so a refresh that joined late still marks it explicit.
type modelLoadFailure struct {
	harness       domain.AgentHarness
	warningCode   string
	err           error
	staleFallback bool
}

// Service owns normalized harness readiness and the unchanged model catalog.
// Consumers share coordinator checks instead of probing adapters directly.
type Service struct {
	agents    []agentregistry.HarnessAgent
	readiness *readinessCoordinator
	// savedDefaultSignIn reports the sign-in of the saved account new sessions
	// of a harness start on; handled is false when they start on this computer.
	savedDefaultSignIn func(ctx context.Context, harness domain.AgentHarness) (domain.AgentAccountIdentityCheck, bool)
	cache              ports.AgentModelCatalogCache
	discoverer         ports.AgentModelDiscoverer
	modelDiscoveryDir  string
	dataDir            string // the AO data directory local sessions launch from
	sessions           SessionUsageLookup
	resolverMu         map[string]*sync.Mutex
	// settledCatalogs holds the catalogs whose last discovery failed for a
	// reason only the user can change (signed out, no model configuration),
	// with when a read last rediscovered one. Such a failure gets no background
	// retries; a read (a picker opening) rediscovers it instead, at most once a
	// modelCatalogSettledReadFloor, so a sign-in done outside AO shows the next
	// time someone looks.
	settledMu          sync.Mutex
	settledCatalogs    map[string]time.Time
	modelCallMu        sync.Mutex
	modelCalls         map[string]*modelCatalogCall
	modelGeneration    int64
	modelInvalidatedAt map[string]int64
	modelCacheMu       sync.Mutex
	unsavedCatalogs    map[string]ports.CachedAgentModelCatalog
	discoverySlots     chan struct{}

	// observedClaudeLogin is the login last found listed, with the fingerprint of
	// its saved catalog. Only the catalog monitor goroutine uses it.
	observedClaudeLogin string

	savedDefaultLaunchEnv func(ctx context.Context, harness domain.AgentHarness) (map[string]string, error)
	savedDefaultUnusable  func(ctx context.Context, harness domain.AgentHarness) bool

	// inputChecks tracks background credential-input checks for cached
	// catalogs, so a cache read never waits on them.
	inputCheckMu  sync.Mutex
	inputChecks   map[string]catalogInputCheck
	ctx           context.Context
	now           func() time.Time
	codexAccounts *codexAccountManager
	codexSwitches *codexAccountSwitchCoordinator
	logger        *slog.Logger
	// readinessWarm closes once the startup readiness pass finishes. Catalog
	// updates wait for it; reads of the saved catalog never do.
	readinessWarm     chan struct{}
	readinessWarmOnce sync.Once
	// modelGate adjusts every catalog read; see ModelGate.
	modelGate ModelGate
}

// ModelGate adjusts a catalog for facts that change independently of model
// discovery, such as which models the installed agent CLI is too old to use.
// It runs on every read so the durable cache stays the raw discovered list.
type ModelGate func(ctx context.Context, agentID string, catalog ports.AgentModelCatalog) ports.AgentModelCatalog

// Deps contains optional durable dependencies for the agent catalog service.
type Deps struct {
	DataDir                string
	Cache                  ports.AgentModelCatalogCache
	Discoverer             ports.AgentModelDiscoverer
	ModelDiscoveryDir      string
	Sessions               SessionUsageLookup
	Context                context.Context
	Logger                 *slog.Logger
	CodexAccountRoot       string
	CodexPendingRoot       string
	CodexSwitchStagingRoot string
	CodexGlobalHome        string
	CodexAccounts          ports.CodexAccountClientFactory
	CodexAccountSwitches   ports.CodexAccountSwitchStore
	CodexOperationGate     ports.CodexOperationGate
	// Clock overrides time.Now for deterministic account-bootstrap retry tests.
	Clock func() time.Time
	// ModelGate is applied to every catalog Models and ModelCatalog return. Optional.
	ModelGate ModelGate
}

// SessionUsageLookup provides durable session facts used to rank agent choices.
// The SQLite store satisfies this narrow read boundary.
type SessionUsageLookup interface {
	ListHarnessSessionUsage(ctx context.Context, harnesses []domain.AgentHarness) (map[domain.AgentHarness]domain.HarnessSessionUsage, error)
	ListAllSessions(ctx context.Context) ([]domain.SessionRecord, error)
}

// New returns an agent service backed by the daemon's shipped adapter registry.
func New() *Service {
	return NewWithDeps(Deps{})
}

// NewWithDeps returns the production service with in-memory readiness and a
// durable model-catalog cache.
func NewWithDeps(deps Deps) *Service {
	agents := agentregistry.Harnessed()
	svc := newService(agents, deps.Cache, deps.Discoverer)
	svc.modelDiscoveryDir = deps.ModelDiscoveryDir
	svc.dataDir = deps.DataDir
	svc.readinessWarm = make(chan struct{})
	if deps.Logger != nil {
		svc.logger = deps.Logger
	}
	svc.modelGate = deps.ModelGate
	if deps.CodexAccountRoot != "" && deps.CodexGlobalHome != "" {
		svc.codexAccounts = newCodexAccountManager(deps.Context, deps.CodexAccountRoot, deps.CodexPendingRoot, deps.CodexSwitchStagingRoot, deps.CodexGlobalHome, deps.CodexAccounts, deps.Logger, deps.CodexOperationGate)
		svc.codexAccounts.resolveBinary = func(ctx context.Context) (string, error) {
			return svc.ResolveAgentBinary(ctx, string(domain.HarnessCodex))
		}
		if deps.Clock != nil {
			svc.codexAccounts.now = deps.Clock
		}
	}
	svc.readiness = newReadinessCoordinator(readinessCoordinatorConfig{
		Agents: agents, Factory: agentregistry.Harnessed, Context: deps.Context, Logger: deps.Logger,
		DataDir:             deps.DataDir,
		AuthenticationCheck: svc.authenticationOverride,
		// A catalog built while the agent was signed out carries that failure
		// (a rejected-credential warning or bare fallback aliases). A detected
		// login must rediscover it without anyone pressing refresh.
		OnAuthenticationRecovered: svc.InvalidateModelCatalogs,
	})
	if svc.codexAccounts != nil {
		svc.codexAccounts.onAuthenticationChanged = func() {
			svc.readiness.Invalidate(string(domain.HarnessCodex), readinessInvalidateAuthentication)
		}
	}
	if svc.codexAccounts != nil && deps.CodexAccountSwitches != nil && deps.CodexOperationGate != nil {
		svc.codexSwitches = newCodexAccountSwitchCoordinator(
			deps.Context, svc, deps.CodexAccountSwitches, deps.CodexOperationGate,
			deps.Clock, svc.PublishCodexAccounts,
		)
	}
	svc.sessions = deps.Sessions
	if deps.Context != nil {
		svc.ctx = deps.Context
	}
	if deps.Clock != nil {
		svc.now = deps.Clock
	}
	return svc
}

// NewWithAgents returns an agent service over a caller-provided adapter slice.
// It is used by focused tests.
func NewWithAgents(agents []agentregistry.HarnessAgent) *Service {
	svc := newService(agents, nil, nil)
	svc.readiness = newReadinessCoordinator(readinessCoordinatorConfig{Agents: agents})
	return svc
}

func newService(agents []agentregistry.HarnessAgent, cache ports.AgentModelCatalogCache, discoverer ports.AgentModelDiscoverer) *Service {
	resolverMu := make(map[string]*sync.Mutex, len(agents))
	for _, item := range agents {
		resolverMu[string(item.Harness)] = &sync.Mutex{}
	}
	return &Service{agents: agents, readiness: newReadinessCoordinator(readinessCoordinatorConfig{Agents: agents}), cache: cache, discoverer: discoverer, resolverMu: resolverMu, modelCalls: map[string]*modelCatalogCall{}, discoverySlots: make(chan struct{}, 2), ctx: context.Background(), now: time.Now, logger: slog.Default()}
}

// WarmModelCatalogs starts the bounded cache scheduler. Readiness is never held
// up by model discovery; at most two adapter discoveries run at once.
func (s *Service) WarmModelCatalogs(ctx context.Context) {
	if s.cache == nil || s.discoverer == nil {
		return
	}
	go func() {
		s.prefetchModelCatalogs(ctx, false)
		s.monitorModelCatalogFreshness(ctx)
	}()
}

func (s *Service) prefetchModelCatalogs(ctx context.Context, force bool) {
	scopeCache, ok := s.cache.(ports.AgentModelCatalogScopeCache)
	var records []ports.CachedAgentModelCatalog
	var err error
	if ok {
		records, err = scopeCache.ListAgentModelCatalogs(ctx)
	} else {
		for _, item := range s.agents {
			rows, listErr := s.cache.ListAgentModelCatalogsByAgent(ctx, string(item.Harness))
			if listErr != nil {
				err = listErr
				break
			}
			records = append(records, rows...)
		}
	}
	if err != nil || ctx.Err() != nil {
		return
	}
	readiness, err := s.readiness.EnsureInstallation(ctx, nil, domain.AgentReadinessPurposeDisplay)
	if err != nil {
		return
	}
	installed := make(map[string]struct{}, len(readiness))
	for _, item := range readiness {
		if item.Installation.State == domain.AgentInstallationInstalled {
			installed[item.ID] = struct{}{}
		}
	}
	// Retain the newest row for every device and credential scope and seed one
	// device job for installed adapters that have never been discovered.
	latest := make(map[string]ports.CachedAgentModelCatalog, len(records)+len(installed))
	for _, record := range records {
		// Older builds persisted per-project and Settings catalogs. They are no
		// longer read.
		if !activeModelCatalogScope(record.ProjectID) {
			continue
		}
		key := record.AgentID + "\x00" + record.ProjectID
		current, exists := latest[key]
		if !exists || record.FetchedAt.After(current.FetchedAt) {
			latest[key] = record
		}
	}
	records = records[:0]
	for agentID := range installed {
		key := agentID + "\x00"
		if _, exists := latest[key]; !exists {
			latest[key] = ports.CachedAgentModelCatalog{AgentID: agentID}
		}
	}
	for _, record := range latest {
		records = append(records, record)
	}
	sort.SliceStable(records, func(i, j int) bool {
		if records[i].ProjectID == records[j].ProjectID {
			return records[i].AgentID < records[j].AgentID
		}
		return records[i].ProjectID < records[j].ProjectID
	})
	jobs := make(chan ports.CachedAgentModelCatalog, len(records))
	for _, record := range records {
		if _, eligible := installed[record.AgentID]; !eligible {
			continue
		}
		if ctx.Err() != nil {
			return
		}
		if force || catalogNeedsRevalidation(record.LastSuccessAt, s.now()) || record.RefreshState != "idle" {
			jobs <- record
		}
	}
	close(jobs)
	var workers sync.WaitGroup
	for range cap(s.discoverySlots) {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for record := range jobs {
				if ctx.Err() != nil {
					return
				}
				_, _ = s.revalidateModels(ctx, record.AgentID, record.ProjectID)
			}
		}()
	}
	workers.Wait()
}

func (s *Service) monitorModelCatalogFreshness(ctx context.Context) {
	ticker := time.NewTicker(modelCatalogMonitorInterval)
	defer ticker.Stop()
	last := s.now()
	lastZone, lastOffset := last.Zone()
	var lastLoginCheck time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := s.now()
			zone, offset := now.Zone()
			if catalogClockDiscontinuity(last, now, lastZone, lastOffset) {
				s.prefetchModelCatalogs(ctx, true)
			}
			if now.Sub(lastLoginCheck) >= claudeLoginCheckInterval {
				s.listModelsForRenewedClaudeLogin(ctx)
				lastLoginCheck = now
			}
			last, lastZone, lastOffset = now, zone, offset
		}
	}
}

// listModelsForRenewedClaudeLogin saves the model list under a Claude token
// that was renewed since the last look. An expired token cannot list models, so
// a renewal nobody opened a picker for would otherwise leave no usable list.
func (s *Service) listModelsForRenewedClaudeLogin(ctx context.Context) {
	agentID := string(domain.HarnessClaudeCode)
	cached, ok, err := s.cachedCatalog(ctx, agentID, "")
	if err != nil || !ok {
		return
	}
	login, _ := s.currentClaudeLogin(ctx, "")
	if login == "" {
		return
	}
	// Another login's list may have replaced this one's since.
	observed := login + "\x00" + cached.BinaryVersion
	if observed == s.observedClaudeLogin {
		return
	}
	changed, err := s.modelCatalogInputsChanged(ctx, agentID, "", cached.BinaryVersion)
	if err != nil {
		return
	}
	if changed {
		// The next look records the login once its list is saved, or tries again.
		_, _ = s.revalidateModels(ctx, agentID, "")
		return
	}
	s.observedClaudeLogin = observed
}

// currentClaudeLogin reads the stored Claude login without running the CLI.
// avoidCLI reports that timed work must not run it either: the CLI could renew
// a token about to expire and race a session for the single-use refresh token.
func (s *Service) currentClaudeLogin(ctx context.Context, projectID string) (login string, avoidCLI bool) {
	source, ok := s.discoverer.(interface {
		CurrentClaudeLogin(context.Context, ports.AgentModelDiscoveryRequest) (string, bool)
	})
	if !ok {
		return "", false
	}
	// Choosing another account could itself run the CLI on such a login.
	if s.savedDefaultUnusable != nil && s.savedDefaultUnusable(ctx, domain.HarnessClaudeCode) {
		return "", true
	}
	request, err := s.modelDiscoveryRequest(ctx, string(domain.HarnessClaudeCode), projectID, "")
	if err != nil {
		return "", true
	}
	return source.CurrentClaudeLogin(ctx, request)
}

// Models returns one normalized model catalog, stamped with when this user last
// ran each model. Catalogs are device-wide: a project ID is accepted for API
// compatibility and ignored, so every project shares one catalog per agent and
// a picker opened in a new project never waits on discovery. Only a cloud
// credential scope (credentialScopePrefix) caches separately. Cached values
// survive daemon restarts; refresh forces a new documented CLI discovery
// attempt. Discovery failures degrade to the last cached catalog or a custom
// model input.
func (s *Service) Models(ctx context.Context, agentID, scope string, refresh bool) (ports.AgentModelCatalog, error) {
	agentID = s.installedAgentID(agentID)
	catalog, err := s.modelCatalog(ctx, agentID, scope, refresh)
	if err != nil {
		return catalog, err
	}
	return s.gateModels(ctx, agentID, s.withModelUsage(ctx, agentID, catalog)), nil
}

// ProbeModelEfforts probes the reasoning levels one advertised model accepts.
// It reads the model list only for discovery inputs, never overwrites the
// cached catalog, and is bounded by its own timeout so a probe failure or
// timeout leaves the discovered model list intact. Probes are device-local:
// project IDs and cloud credential scopes never apply to them.
func (s *Service) ProbeModelEfforts(ctx context.Context, agentID, model string) (ports.AgentModelEfforts, error) {
	if err := ctx.Err(); err != nil {
		return ports.AgentModelEfforts{}, err
	}
	model = strings.TrimSpace(model)
	if model == "" {
		return ports.AgentModelEfforts{}, apierr.Invalid("MODEL_REQUIRED", "model is required", nil)
	}
	item, ok := s.agent(agentID)
	if !ok {
		return ports.AgentModelEfforts{}, apierr.NotFound("AGENT_NOT_FOUND", "Unknown agent adapter")
	}
	prober, ok := s.discoverer.(ports.AgentModelEffortProber)
	if !ok {
		return ports.AgentModelEfforts{}, apierr.NotImplemented("MODEL_EFFORT_PROBE_UNAVAILABLE", "Model effort probing is unavailable")
	}
	var binary string
	if resolver, ok := item.Agent.(ports.AgentBinaryResolver); ok {
		lock := s.resolverMu[agentID]
		lock.Lock()
		resolved, err := resolver.ResolveBinary(ctx)
		lock.Unlock()
		if err == nil {
			binary = resolved
		}
	}
	// Probes are device-local, so no project or cloud credential scope applies.
	request, err := s.modelDiscoveryRequest(ctx, agentID, "", binary)
	if err != nil {
		return ports.AgentModelEfforts{}, err
	}
	request.Model = model
	probeCtx, cancel := context.WithTimeout(ctx, modelEffortProbeTimeout)
	defer cancel()
	// An effort probe spawns an ACP process like discovery, so it takes one of
	// the same discovery slots and never exceeds the daemon-wide limit.
	select {
	case s.discoverySlots <- struct{}{}:
		defer func() { <-s.discoverySlots }()
	case <-probeCtx.Done():
		return ports.AgentModelEfforts{}, apierr.InternalCause("MODEL_EFFORT_PROBE_FAILED", "Could not read the model's reasoning levels", probeCtx.Err())
	}
	efforts, err := prober.ProbeModelEfforts(probeCtx, request)
	if err != nil {
		if errors.Is(err, ports.ErrModelEffortProbeUnavailable) {
			return ports.AgentModelEfforts{}, apierr.NotImplemented("MODEL_EFFORT_PROBE_UNAVAILABLE", "This agent cannot probe a model's reasoning levels")
		}
		return ports.AgentModelEfforts{}, apierr.InternalCause("MODEL_EFFORT_PROBE_FAILED", "Could not read the model's reasoning levels", err)
	}
	if efforts.Efforts == nil {
		efforts.Efforts = []string{}
	}
	return efforts, nil
}

// ModelCatalog returns the persisted catalog without session-history enrichment.
// Settings reads the same harness-reported catalog as task pickers; recency
// belongs to task pickers. Cached reads never wait for CLI discovery or input
// checks, which run in the background. A scope with no persisted catalog still
// needs its first discovery.
func (s *Service) ModelCatalog(ctx context.Context, agentID, projectID string, refresh bool) (ports.AgentModelCatalog, error) {
	agentID = s.installedAgentID(agentID)
	catalog, err := s.modelCatalog(ctx, agentID, projectID, refresh)
	if err != nil {
		return catalog, err
	}
	return s.gateModels(ctx, agentID, catalog), nil
}

// RefreshModels serves the HTTP refresh operation. OpenCode 2 may still be
// migrating its data store after one REST request's deadline, so return a
// refreshing catalog after the first-load wait and let picker polling observe
// completion. Models and ModelCatalog retain their synchronous refresh contract
// for internal callers that need the completed discovery.
func (s *Service) RefreshModels(ctx context.Context, agentID, scope string, catalogOnly, revalidate bool) (ports.AgentModelCatalog, error) {
	agentID = s.installedAgentID(agentID)
	if agentID != string(domain.HarnessOpenCodeV2) {
		if catalogOnly {
			return s.ModelCatalog(ctx, agentID, scope, true)
		}
		if revalidate {
			return s.RevalidateModels(ctx, agentID, scope)
		}
		return s.Models(ctx, agentID, scope, true)
	}
	if err := ctx.Err(); err != nil {
		return ports.AgentModelCatalog{}, err
	}
	if _, ok := s.agent(agentID); !ok {
		return ports.AgentModelCatalog{}, apierr.NotFound("AGENT_NOT_FOUND", "Unknown agent adapter")
	}
	if s.discoverer == nil {
		return ports.AgentModelCatalog{}, apierr.Internal("MODEL_DISCOVERY_UNAVAILABLE", "Model discovery is unavailable")
	}
	projectID := modelCatalogScope(scope)
	mode := modelLoadRefresh
	if revalidate && !catalogOnly {
		mode = modelLoadRevalidate
	}
	waitCtx, cancel := context.WithTimeout(ctx, modelCatalogFirstLoadWait)
	defer cancel()
	catalog, err := s.coalesceModelLoad(waitCtx, agentID, projectID, mode)
	if err != nil {
		if !errors.Is(waitCtx.Err(), context.DeadlineExceeded) || ctx.Err() != nil {
			return ports.AgentModelCatalog{}, err
		}
		s.modelCallMu.Lock()
		if call := s.modelCalls[agentID+"\x00"+projectID]; call != nil {
			call.polling = true
		}
		invalidatedAt := s.modelInvalidatedAt[agentID]
		s.modelCallMu.Unlock()
		cached, ok, cacheErr := s.cachedCatalog(ctx, agentID, projectID)
		if cacheErr != nil {
			return ports.AgentModelCatalog{}, cacheErr
		}
		policy := s.discoverer.Manual(agentID)
		catalog = policy
		if ok {
			catalog, _ = cached.forRead(policy, invalidatedAt)
		}
		catalog.RefreshState = "refreshing"
		catalog.RefreshError = ""
		catalog.RetryAt = nil
	}
	if !catalogOnly {
		catalog = s.withModelUsage(ctx, agentID, catalog)
	}
	return s.gateModels(ctx, agentID, catalog), nil
}

func (s *Service) gateModels(ctx context.Context, agentID string, catalog ports.AgentModelCatalog) ports.AgentModelCatalog {
	if agentID == string(domain.HarnessClaudeCode) && (catalog.RefreshState == "queued" || catalog.WarningCode == ports.ModelCatalogWarningAuthRequired) {
		// Keep the raw list for a matching expired login, never offer it across a pending switch.
		catalog.Models = []ports.AgentModelInfo{}
		catalog.RunnableModels = nil
		catalog.ModelLoginRevision = ""
		catalog.ModelAccountScope = ""
	}
	if s.modelGate == nil {
		return catalog
	}
	return s.modelGate(ctx, agentID, catalog)
}

func (s *Service) modelCatalog(ctx context.Context, agentID, scope string, refresh bool) (ports.AgentModelCatalog, error) {
	if s.discoverer == nil {
		return ports.AgentModelCatalog{}, apierr.Internal("MODEL_DISCOVERY_UNAVAILABLE", "Model discovery is unavailable")
	}
	projectID := modelCatalogScope(scope)
	if !refresh {
		if _, ok := s.agent(agentID); !ok {
			return ports.AgentModelCatalog{}, apierr.NotFound("AGENT_NOT_FOUND", "Unknown agent adapter")
		}
		// Read the in-flight fact before the saved catalog: completion between
		// these reads must not publish an older idle snapshot and stop polling.
		s.modelCallMu.Lock()
		call := s.modelCalls[agentID+"\x00"+projectID]
		pendingRefresh := call != nil && call.polling
		invalidatedAt := s.modelInvalidatedAt[agentID]
		s.modelCallMu.Unlock()
		cached, ok, err := s.cachedCatalog(ctx, agentID, projectID)
		if err != nil {
			return ports.AgentModelCatalog{}, err
		}
		if ok {
			visible, invalidated := cached.forRead(s.discoverer.Manual(agentID), invalidatedAt)
			if invalidated {
				if call == nil {
					go func() { _, _ = s.coalesceModelLoad(s.ctx, agentID, projectID, modelLoadInvalidated) }()
				}
				return visible, nil
			}
			if agentID == string(domain.HarnessClaudeCode) && projectID == "" && visible.RefreshState != "queued" {
				revision, readErr := s.claudeModelRevision(ctx)
				if readErr != nil && !errors.Is(readErr, ports.ErrAgentAccountDefaultUnusable) {
					return ports.AgentModelCatalog{}, readErr
				}
				if (readErr == nil && revision != visible.ModelLoginRevision) || (readErr != nil && visible.WarningCode != ports.ModelCatalogWarningAuthRequired) {
					if call == nil {
						go func() { _, _ = s.revalidateModels(s.ctx, agentID, projectID) }()
					}
					return queuedCatalog(visible), nil
				}
				if visible.RefreshState == "idle" && visible.WarningCode == ports.ModelCatalogWarningAuthRequired && revision == "" {
					return visible, nil
				}
			}
			cached.Catalog = visible
			// Claude provider model IDs are credential-scoped. The cache is served
			// at once and its local discovery inputs are checked in the background;
			// while that runs the catalog reports itself refreshing, so open views
			// re-read it and pick up the rediscovered catalog when inputs changed.
			inputsChecking := agentID == "claude-code" && (call != nil || s.checkCatalogInputsInBackground(agentID, projectID, cached.BinaryVersion))
			if pendingRefresh {
				cached.Catalog.RefreshState = "refreshing"
				cached.Catalog.RefreshError = ""
				cached.Catalog.RetryAt = nil
			}
			due := catalogNeedsRevalidation(catalogLastSuccess(cached.Catalog), s.now())
			needsRecovery := cached.RefreshState == "refreshing"
			retriesExhausted := modelCatalogRetriesExhausted(cached)
			cached.Catalog.RefreshRecommended = !retriesExhausted && (due || needsRecovery || cached.RefreshState == "error" || cached.RefreshState == "queued")
			if !retriesExhausted && (due || needsRecovery) && (cached.RetryAt.IsZero() || !s.now().Before(cached.RetryAt)) {
				if call == nil {
					go func() { _, _ = s.revalidateModels(s.ctx, agentID, projectID) }()
				}
			} else if retriesExhausted && call == nil && s.claimSettledRediscovery(agentID, projectID, storedFailureIsSettled(cached.Catalog)) {
				go func() { _, _ = s.coalesceModelLoad(s.ctx, agentID, projectID, modelLoadSettledRetry) }()
				// Open views re-read a refreshing catalog, so they pick up the result.
				if cached.Catalog.RefreshState == "" || cached.Catalog.RefreshState == "error" {
					cached.Catalog.RefreshState = "refreshing"
				}
			} else if retriesExhausted {
				// A rediscovery another read started may still be running; keep
				// reporting it so open views poll until its result is saved. The
				// snapshot taken before the saved catalog was read decides, so a
				// run that ends between the two reads is not missed.
				if call != nil && (cached.Catalog.RefreshState == "" || cached.Catalog.RefreshState == "error") {
					cached.Catalog.RefreshState = "refreshing"
				}
				go s.revalidateChangedInputs(agentID, projectID, cached.BinaryVersion)
			} else if !due && agentID != "claude-code" {
				time.AfterFunc(10*time.Millisecond, func() {
					s.revalidateChangedInputs(agentID, projectID, cached.BinaryVersion)
				})
			}
			if inputsChecking && (cached.RefreshState == "" || (cached.RefreshState == "idle" && !cached.LastSuccessAt.IsZero())) {
				cached.Catalog.RefreshState = "refreshing"
			}
			return cached.Catalog, nil
		}
		return s.firstModelCatalog(ctx, agentID, projectID)
	}
	return s.coalesceModelLoad(ctx, agentID, projectID, modelLoadRefresh)
}

// modelUpdateReadinessWait bounds how long a background catalog update waits for the
// startup readiness pass, so a daemon that never warms readiness still updates.
var modelUpdateReadinessWait = 30 * time.Second

// waitForStartupReadiness holds a background load until the startup readiness pass
// finishes, at most modelUpdateReadinessWait. Reads of the saved catalog never
// come here, so the UI lists models without waiting on readiness. It runs
// before the discovery slot and timeout, which keep their full budget. An
// explicit refresh bypasses the wait, including when it joins a background load.
func (s *Service) waitForStartupReadiness(ctx context.Context, refresh <-chan struct{}) {
	if s.readinessWarm == nil {
		return
	}
	timer := time.NewTimer(modelUpdateReadinessWait)
	defer timer.Stop()
	select {
	case <-s.readinessWarm:
	case <-refresh:
	case <-timer.C:
	case <-ctx.Done():
	}
}

// readyForModelUpdate reports whether readiness lets a catalog update discover
// the agent. Only a fresh not-installed observation skips the update; an
// unknown installation still discovers, and sign-in is left to discovery, which
// keeps the saved catalog while an agent is signed out.
func (s *Service) readyForModelUpdate(agentID string) bool {
	if s.readiness == nil {
		return true
	}
	for _, snapshot := range s.readiness.Snapshot() {
		if snapshot.ID == agentID {
			return snapshot.Installation.State != domain.AgentInstallationNotInstalled || snapshot.Installation.Freshness != domain.AgentReadinessFresh
		}
	}
	return true
}

// modelCatalogFirstLoadWait bounds how long a read with no persisted catalog
// waits for its first discovery. Fast adapters answer within it; a slower one
// returns its capability fallback at once while discovery finishes.
var modelCatalogFirstLoadWait = 500 * time.Millisecond

// firstModelCatalog serves a scope that has never been discovered without
// blocking the picker. Discovery runs on the service context, so it completes
// and persists even after the request returns; the placeholder reports itself
// refreshing, so open views re-read and pick up the discovered catalog.
func (s *Service) firstModelCatalog(ctx context.Context, agentID, scope string) (ports.AgentModelCatalog, error) {
	type result struct {
		catalog ports.AgentModelCatalog
		err     error
	}
	done := make(chan result, 1)
	go func() {
		catalog, err := s.coalesceModelLoad(s.ctx, agentID, scope, modelLoadCached)
		done <- result{catalog: catalog, err: err}
	}()
	timer := time.NewTimer(modelCatalogFirstLoadWait)
	defer timer.Stop()
	select {
	case first := <-done:
		return first.catalog, first.err
	case <-ctx.Done():
		return ports.AgentModelCatalog{}, ctx.Err()
	case <-timer.C:
	}
	placeholder := s.discoverer.Manual(agentID)
	placeholder.RefreshState = "refreshing"
	return placeholder, nil
}

// catalogInputCheckTTL is how long a matching input check stands for a cached
// catalog. Logins and logouts invalidate catalogs directly, so this only bounds
// how long an out-of-band credential change goes unnoticed.
const catalogInputCheckTTL = 2 * time.Minute

type catalogInputCheck struct {
	running     bool
	checkedAt   time.Time
	fingerprint string
}

// checkCatalogInputsInBackground starts, at most once at a time and once per
// catalogInputCheckTTL, a check of whether a cached catalog's discovery inputs
// changed, rediscovering the catalog when they did. It reports whether a check
// is in flight.
func (s *Service) checkCatalogInputsInBackground(agentID, projectID, fingerprint string) bool {
	key := agentID + "\x00" + projectID
	s.inputCheckMu.Lock()
	if s.inputChecks == nil {
		s.inputChecks = make(map[string]catalogInputCheck)
	}
	check := s.inputChecks[key]
	if check.running {
		s.inputCheckMu.Unlock()
		return true
	}
	if check.fingerprint == fingerprint && !check.checkedAt.IsZero() && s.now().Sub(check.checkedAt) < catalogInputCheckTTL {
		s.inputCheckMu.Unlock()
		return false
	}
	s.inputChecks[key] = catalogInputCheck{running: true}
	s.inputCheckMu.Unlock()
	go func() {
		current := fingerprint
		changed := false
		if s.ctx.Err() == nil {
			changed, _ = s.modelCatalogInputsChanged(s.ctx, agentID, projectID, fingerprint)
		}
		if changed {
			_, _ = s.revalidateModels(s.ctx, agentID, projectID)
			if cached, ok, err := s.cachedCatalog(s.ctx, agentID, projectID); err == nil && ok {
				current = cached.BinaryVersion
			}
		}
		s.inputCheckMu.Lock()
		s.inputChecks[key] = catalogInputCheck{checkedAt: s.now(), fingerprint: current}
		s.inputCheckMu.Unlock()
	}()
	return true
}

func (s *Service) revalidateChangedInputs(agentID, projectID, cachedFingerprint string) {
	if s.ctx.Err() != nil {
		return
	}
	if changed, _ := s.modelCatalogInputsChanged(s.ctx, agentID, projectID, cachedFingerprint); changed {
		_, _ = s.revalidateModels(s.ctx, agentID, projectID)
	}
}

func (s *Service) modelCatalogInputsChanged(ctx context.Context, agentID, projectID, cachedFingerprint string) (bool, error) {
	item, ok := s.agent(agentID)
	if !ok {
		return false, nil
	}
	var binary string
	if resolver, ok := item.Agent.(ports.AgentBinaryResolver); ok {
		lock := s.resolverMu[agentID]
		lock.Lock()
		resolved, err := resolver.ResolveBinary(ctx)
		lock.Unlock()
		if err != nil {
			return false, err
		}
		binary = resolved
	}
	request, err := s.modelDiscoveryRequest(ctx, agentID, projectID, binary)
	if err != nil {
		return false, err
	}
	return s.discoverer.CatalogFingerprint(ctx, request) != cachedFingerprint, nil
}

// credentialScopePrefix marks a model-catalog scope that is not a project but a
// cloud credential kind. A cloud session has no local project, yet its picker
// must show the models the pushed credential can run; encoding the credential
// type into the scope caches each provider's catalog separately with no schema
// change. '@' and ':' cannot appear in a real project ID (projectIDPattern), so
// the project and credential namespaces never collide.
const credentialScopePrefix = "@cred:"

// credentialTypeFromScope returns the credential type a scope carries, if any.
func credentialTypeFromScope(scope string) (string, bool) {
	rest, ok := strings.CutPrefix(scope, credentialScopePrefix)
	if !ok || strings.TrimSpace(rest) == "" {
		return "", false
	}
	return rest, true
}

func (s *Service) claudeModelRevision(ctx context.Context) (string, error) {
	request, err := s.modelDiscoveryRequest(ctx, string(domain.HarnessClaudeCode), "", "")
	if err != nil {
		return "", err
	}
	return agentcreds.ClaudeLoginRevision(ctx, request.WorkingDir, request.Env), nil
}

// modelCatalogScope maps a caller's scope to the cache scope. A credential scope
// has no backing project and caches under its own key; anything else, including
// a project ID, is the single device scope.
func modelCatalogScope(scope string) string {
	if _, ok := credentialTypeFromScope(scope); ok {
		return scope
	}
	return ""
}

// activeModelCatalogScope reports whether a persisted scope is still read: the
// device scope or a credential scope. Older builds also wrote per-project rows.
func activeModelCatalogScope(scope string) bool {
	return modelCatalogScope(scope) == scope
}

func (s *Service) modelDiscoveryRequest(ctx context.Context, agentID, projectID, binary string) (ports.AgentModelDiscoveryRequest, error) {
	request := ports.AgentModelDiscoveryRequest{AgentID: agentID, Binary: binary}
	// Credential-scoped discovery reflects a cloud session's pushed credential,
	// not a local project: leave WorkingDir/Env empty and let the adapter unlock
	// that provider's models from the credential type alone.
	if credentialType, ok := credentialTypeFromScope(projectID); ok {
		request.CredentialType = credentialType
		return request, nil
	}
	if (agentID == string(domain.HarnessClaudeCode) || agentID == string(domain.HarnessAgy)) && s.savedDefaultLaunchEnv != nil {
		var err error
		request.Env, err = s.savedDefaultLaunchEnv(ctx, domain.AgentHarness(agentID))
		if err != nil {
			return ports.AgentModelDiscoveryRequest{}, err
		}
	}
	if len(request.Env) == 0 {
		request.Env = s.runtimeCredentialEnv(ctx, agentID)
	}
	endpointEnv, err := s.customEndpointEnv(agentID)
	if err != nil {
		return ports.AgentModelDiscoveryRequest{}, err
	}
	if len(endpointEnv) > 0 {
		// Sessions of a harness on a custom endpoint send its base URL and key,
		// not the account's sign-in, so its catalog must come from that endpoint.
		// The endpoint goes on last, as it does at launch: its blank entries hide
		// a competing login the adapter would otherwise list models for.
		env := make(map[string]string, len(request.Env)+len(endpointEnv))
		for key, value := range request.Env {
			env[key] = value
		}
		for key, value := range endpointEnv {
			env[key] = value
		}
		request.Env = env
	}
	return s.globalModelDiscoveryRequest(request)
}

// customEndpointEnv is the saved custom endpoint env sessions of agentID get.
// An endpoint that cannot be used fails discovery, which keeps the cached
// catalog, instead of listing the models of a login no session will use.
func (s *Service) customEndpointEnv(agentID string) (map[string]string, error) {
	if s.dataDir == "" {
		return nil, nil
	}
	env, err := harnessendpoint.ForDataDir(s.dataDir).Env(agentID)
	if err != nil {
		return nil, errors.Errorf("load custom endpoint for %s: %w", agentID, err)
	}
	return env, nil
}

// runtimeCredentialEnv is the credential AO adds to agentID's local sessions
// (a Claude setup token saved through AO's login menu), so the catalog lists
// the models those sessions can run even with no native login on the computer.
func (s *Service) runtimeCredentialEnv(ctx context.Context, agentID string) map[string]string {
	if s.dataDir == "" {
		return nil
	}
	item, ok := s.agent(agentID)
	if !ok {
		return nil
	}
	source, ok := item.Agent.(ports.AgentRuntimeCredentialEnv)
	if !ok {
		return nil
	}
	// Keys AO holds back from this harness's sessions stay out of the
	// discovery its sessions' models come from, and the credential is chosen
	// with them held back, as for a session.
	return source.RuntimeCredentialEnv(s.dataDir, providerkeys.HoldBack(ctx, nil, s.dataDir, agentID))
}

func (s *Service) globalModelDiscoveryRequest(request ports.AgentModelDiscoveryRequest) (ports.AgentModelDiscoveryRequest, error) {
	if s.modelDiscoveryDir == "" {
		return request, nil
	}
	if !filepath.IsAbs(s.modelDiscoveryDir) {
		return ports.AgentModelDiscoveryRequest{}, errors.Errorf("model discovery directory must be absolute: %s", s.modelDiscoveryDir)
	}
	if err := os.MkdirAll(s.modelDiscoveryDir, 0o700); err != nil {
		return ports.AgentModelDiscoveryRequest{}, errors.Errorf("create model discovery directory: %w", err)
	}
	request.WorkingDir = s.modelDiscoveryDir
	return request, nil
}

// RevalidateModels rediscovers a cache-first catalog after the normal read path
// marks it old enough to refresh in the background.
func (s *Service) RevalidateModels(ctx context.Context, agentID, scope string) (ports.AgentModelCatalog, error) {
	catalog, err := s.revalidateModels(ctx, agentID, scope)
	if err != nil {
		return catalog, err
	}
	// Pickers replace their catalog with this response, so it is gated like a
	// read; the durable cache stays the raw discovered list.
	return s.gateModels(ctx, agentID, s.withModelUsage(ctx, agentID, catalog)), nil
}

// revalidateModels is the unstamped variant for background callers that discard
// the catalog and should not pay for a session-history scan.
func (s *Service) revalidateModels(ctx context.Context, agentID, scope string) (ports.AgentModelCatalog, error) {
	return s.coalesceModelLoad(ctx, agentID, modelCatalogScope(scope), modelLoadRevalidate)
}

// InvalidateModelCatalogs marks existing scopes due and schedules cache-first
// revalidation.
func (s *Service) InvalidateModelCatalogs(agentID string) {
	s.modelCallMu.Lock()
	if s.modelInvalidatedAt == nil {
		s.modelInvalidatedAt = make(map[string]int64)
	}
	invalidatedAt := s.nextModelGeneration()
	s.modelInvalidatedAt[agentID] = invalidatedAt
	for key, call := range s.modelCalls {
		if strings.HasPrefix(key, agentID+"\x00") && call.cancel != nil {
			call.cancel()
		}
	}
	s.modelCallMu.Unlock()
	if s.cache == nil {
		return
	}
	go func() {
		records, err := s.cache.ListAgentModelCatalogsByAgent(s.ctx, agentID)
		if err != nil {
			return
		}
		// Persist every affected scope before waiting for a running discovery.
		// Its older generation must not leave an idle record across a restart.
		var scopes []string
		for _, record := range records {
			if record.Generation >= invalidatedAt || !activeModelCatalogScope(record.ProjectID) {
				continue
			}
			if s.ctx.Err() != nil {
				return
			}
			var catalog ports.AgentModelCatalog
			if json.Unmarshal([]byte(record.CatalogJSON), &catalog) == nil {
				_ = s.saveCatalog(s.ctx, record.ProjectID, queuedCatalog(catalog), invalidatedAt, 0)
			}
			scopes = append(scopes, record.ProjectID)
		}
		for _, scope := range scopes {
			if s.ctx.Err() != nil {
				return
			}
			_, _ = s.coalesceModelLoad(s.ctx, agentID, scope, modelLoadInvalidated)
		}
	}()
}

func queuedCatalog(catalog ports.AgentModelCatalog) ports.AgentModelCatalog {
	catalog.RefreshRecommended = true
	catalog.RefreshState = "queued"
	catalog.RefreshError = ""
	// The warning described the inputs being invalidated (for example a
	// rejected login). Clear it so clients stop showing it while the new
	// discovery runs; a repeat failure restores it.
	catalog.Warning = ""
	catalog.WarningCode = ""
	catalog.LastSuccessAt = nil
	catalog.ValidatedAt = time.Time{}
	catalog.RetryAt = nil
	return catalog
}

// modelCatalogLoadBudget returns the wall-clock budget for one discovery run.
// OpenCode 2's first-use migration is a one-time, potentially large copy of the
// user's pre-isolation data store, so it gets readiness's migration budget
// instead of the CLI discovery timeout. Without this, model discovery aborted
// the copy at 30s, discarded the staging directory, and reported an empty
// catalog on every refresh.
func modelCatalogLoadBudget(agentID string) time.Duration {
	if agentID == string(domain.HarnessOpenCodeV2) {
		return opencodeV2MigrationTimeout + modelCatalogLoadTimeout
	}
	return modelCatalogLoadTimeout
}

func (s *Service) coalesceModelLoad(
	ctx context.Context,
	agentID, projectID string,
	mode modelLoadMode,
) (ports.AgentModelCatalog, error) {
	key := agentID + "\x00" + projectID
	s.modelCallMu.Lock()
	if active := s.modelCalls[key]; active != nil {
		if mode == modelLoadRefresh {
			select {
			case <-active.refresh:
			default:
				close(active.refresh)
			}
		}
		s.modelCallMu.Unlock()
		select {
		case <-active.done:
			return active.catalog, active.err
		case <-ctx.Done():
			return ports.AgentModelCatalog{}, ctx.Err()
		}
	}
	call := &modelCatalogCall{done: make(chan struct{}), refresh: make(chan struct{})}
	if mode == modelLoadRefresh {
		close(call.refresh)
	}
	s.modelCalls[key] = call
	s.modelCallMu.Unlock()

	baseCtx := s.ctx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	go func() {
		// Wait for readiness before taking a discovery slot or starting the
		// discovery timeout, so a slow startup neither holds slots nor eats into
		// the discovery's own budget. An explicit refresh also wakes an existing
		// background load so spawn validation does not wait on startup readiness.
		s.waitForStartupReadiness(baseCtx, call.refresh)
		select {
		case s.discoverySlots <- struct{}{}:
			defer func() { <-s.discoverySlots }()
		case <-baseCtx.Done():
			call.err = baseCtx.Err()
			s.modelCallMu.Lock()
			delete(s.modelCalls, key)
			close(call.done)
			s.modelCallMu.Unlock()
			return
		}
		s.modelCallMu.Lock()
		retriedLogin := false
		for {
			invalidatedAt := s.modelInvalidatedAt[agentID]
			call.generation = s.nextModelGeneration()
			if channelClosed(call.refresh) {
				mode = modelLoadRefresh
			}
			loadCtx, cancel := context.WithTimeout(baseCtx, modelCatalogLoadBudget(agentID))
			call.cancel = cancel
			s.modelCallMu.Unlock()

			call.failure = nil
			call.catalog, call.err = s.loadModels(loadCtx, agentID, projectID, mode, call, invalidatedAt)
			cancel()
			s.modelCallMu.Lock()
			if errors.Is(call.err, ports.ErrModelLoginChanged) && !retriedLogin {
				retriedLogin = true
				mode = modelLoadRevalidate
				continue
			}
			// Serve a joined refresh this pass skipped here, independent of its waiter.
			refreshSkipped := mode != modelLoadRefresh && channelClosed(call.refresh) && (!call.discovered || call.quieted)
			if invalidatedAt != s.modelInvalidatedAt[agentID] || refreshSkipped {
				call.discovered, call.quieted = false, false
				continue
			}
			failure, explicit := call.failure, mode == modelLoadRefresh || channelClosed(call.refresh)
			delete(s.modelCalls, key)
			close(call.done)
			s.modelCallMu.Unlock()
			if failure != nil {
				failuretelemetry.Models(failure.harness, failure.warningCode, failure.err, failure.staleFallback, explicit)
			}
			return
		}
	}()

	select {
	case <-call.done:
		return call.catalog, call.err
	case <-ctx.Done():
		return ports.AgentModelCatalog{}, ctx.Err()
	}
}

// nextModelGeneration returns a new cache-write generation; hold modelCallMu.
func (s *Service) nextModelGeneration() int64 {
	s.modelGeneration = max(time.Now().UnixNano(), s.modelGeneration+1)
	return s.modelGeneration
}

func channelClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

func (s *Service) loadModels(ctx context.Context, agentID, projectID string, mode modelLoadMode, call *modelCatalogCall, invalidatedAt int64) (ports.AgentModelCatalog, error) {
	generation := call.generation
	if err := ctx.Err(); err != nil {
		return ports.AgentModelCatalog{}, err
	}
	item, ok := s.agent(agentID)
	if !ok {
		return ports.AgentModelCatalog{}, apierr.NotFound("AGENT_NOT_FOUND", "Unknown agent adapter")
	}
	if s.discoverer == nil {
		return ports.AgentModelCatalog{}, apierr.Internal("MODEL_DISCOVERY_UNAVAILABLE", "Model discovery is unavailable")
	}
	cached, hasCached, err := s.cachedCatalog(ctx, agentID, projectID)
	if err != nil {
		return ports.AgentModelCatalog{}, err
	}
	cached.ProjectID = projectID
	policy := s.discoverer.Manual(agentID)
	if hasCached {
		cached.Catalog = applyCustomModelEntryPolicy(cached.Catalog, policy)
		if cached.Generation < invalidatedAt {
			cached.Catalog = queuedCatalog(cached.Catalog)
			cached.RefreshState = cached.Catalog.RefreshState
			cached.RetryAt = time.Time{}
			_ = s.saveCatalog(s.ctx, projectID, cached.Catalog, generation, 0)
		} else if mode == modelLoadInvalidated && cached.Generation > invalidatedAt {
			return cached.Catalog, nil
		}
	}
	var binary string
	if resolver, ok := item.Agent.(ports.AgentBinaryResolver); ok {
		lock := s.resolverMu[agentID]
		lock.Lock()
		resolved, err := resolver.ResolveBinary(ctx)
		lock.Unlock()
		if err == nil {
			binary = resolved
		}
	}
	persistCtx := s.ctx
	if persistCtx == nil {
		persistCtx = context.Background()
	}
	request, err := s.modelDiscoveryRequest(ctx, agentID, projectID, binary)
	if err != nil {
		if errors.Is(err, ports.ErrAgentAccountDefaultUnusable) {
			return s.keepCatalogUntilSignIn(persistCtx, item.Manifest.Name, cached, hasCached, policy, cached.BinaryVersion, generation), nil
		}
		return ports.AgentModelCatalog{}, err
	}
	// Fingerprints the same inputs the discovery run would read, so a change to
	// either the executable or the configuration behind it invalidates the cache.
	// Read before version and Discover so stored models never pair with newer config.
	claude := agentID == string(domain.HarnessClaudeCode) && projectID == ""
	if claude {
		request.ModelLoginRevision = agentcreds.ClaudeLoginRevision(ctx, request.WorkingDir, request.Env)
	}
	configVersion, hasConfigVersion := s.catalogConfigFingerprint(ctx, request)
	version := s.discoverer.CatalogFingerprint(ctx, request)
	inputsChanged := hasCached && (cached.BinaryVersion != version || cached.Catalog.ModelLoginRevision != request.ModelLoginRevision)
	// Read before a refresh clears RetryAt below: an early or interrupted refresh confirms nothing.
	retryDue := cached.RefreshState != "refreshing" && !s.now().Before(cached.RetryAt)
	explicitlyInvalidated := hasCached && (cached.RefreshState == "queued" || cached.RefreshState == "refreshing")
	if hasCached && mode == modelLoadCached && !explicitlyInvalidated && !inputsChanged {
		// A command-backed catalog can drift without the binary or its config
		// changing (a provider adds a model), which no fingerprint can see. Ask
		// cache-first clients to revalidate in the background once the catalog is
		// old enough, so staleness resolves itself instead of waiting for someone
		// to press a refresh button.
		cached.Catalog.RefreshRecommended = !modelCatalogRetriesExhausted(cached) && catalogNeedsRevalidation(catalogLastSuccess(cached.Catalog), s.now())
		return cached.Catalog, nil
	}

	if mode != modelLoadRefresh && mode != modelLoadSettledRetry && hasCached && !inputsChanged && !explicitlyInvalidated && modelCatalogRetriesExhausted(cached) {
		cached.Catalog.RefreshRecommended = false
		return cached.Catalog, nil
	}
	if mode != modelLoadRefresh && hasCached && !inputsChanged && !explicitlyInvalidated && !cached.RetryAt.IsZero() && s.now().Before(cached.RetryAt) {
		cached.Catalog.RefreshState = "error"
		cached.Catalog.RefreshError = cached.RefreshError
		cached.Catalog.RetryAt = modelCatalogRetryAt(cached.RetryAt)
		cached.Catalog.RefreshRecommended = true
		return cached.Catalog, nil
	}
	if agentID == string(domain.HarnessClaudeCode) && inputsChanged && cached.RefreshState != "queued" {
		cached.Catalog = queuedCatalog(cached.Catalog)
		cached.RefreshState = cached.Catalog.RefreshState
		_ = s.saveCatalog(persistCtx, projectID, cached.Catalog, generation, 0)
	}
	if !s.readyForModelUpdate(agentID) {
		// Readiness found nothing to discover with: keep serving the saved catalog
		// rather than recording a failure over it.
		if hasCached {
			return cached.Catalog, nil
		}
		fallback := policy
		fallback.BinaryVersion = version
		return fallback, nil
	}
	if mode == modelLoadRefresh || inputsChanged || explicitlyInvalidated {
		cached.RetryCount = 0
		cached.RetryAt = time.Time{}
		cached.RefreshError = ""
		cached.Catalog.RetryAt = nil
	}
	// Only an explicit user refresh surfaces a loading state. Automatic daily,
	// wake, and input-change revalidation keeps the last-known-good catalog
	// visible without causing cache subscribers to show a loader.
	if mode == modelLoadRefresh && (agentID != string(domain.HarnessClaudeCode) || cached.RefreshState != "queued") {
		_ = s.persistCatalogState(ctx, cached, hasCached, "refreshing", "", time.Time{}, generation)
	}
	call.discovered = true
	discovered, discoverErr := s.discoverer.Discover(ctx, request)
	if errors.Is(ctx.Err(), context.Canceled) {
		return ports.AgentModelCatalog{}, ctx.Err()
	}
	if claude {
		revision, readErr := s.claudeModelRevision(ctx)
		if readErr != nil || revision != request.ModelLoginRevision || errors.Is(discoverErr, ports.ErrModelLoginChanged) {
			return ports.AgentModelCatalog{}, ports.ErrModelLoginChanged
		}
		discovered.ModelLoginRevision = revision
		policy.ModelLoginRevision = revision
	}
	// A sign-in or account change clears the last success, so its first listing is taken as is.
	if discoverErr == nil && confirmsShortListings(agentID) && hasCached && !inputsChanged && !catalogLastSuccess(cached.Catalog).IsZero() {
		omitted := omittedModelIDs(discovered.Models, cached.Catalog.Models)
		pending, held := unconfirmedOmissions(cached.Catalog)
		if retryDue {
			cached.Catalog.Models, omitted = dropConfirmedOmissions(cached.Catalog.Models, pending, omitted)
		}
		if len(omitted) > 0 {
			discoverErr = errShortListingUnconfirmed
			if !held {
				// Earlier discovery failures must not use up the confirming retry.
				cached.RetryCount = 0
			} else if slices.ContainsFunc(omitted, func(id string) bool { return !slices.Contains(pending, id) }) {
				// One more retry, at the longest delay: a listing that keeps changing must not run agy every minute.
				cached.RetryCount = min(cached.RetryCount, int64(modelCatalogMaxRetries)-1)
			}
			cached.Catalog.Metadata = withUnconfirmedOmissions(cached.Catalog.Metadata, omitted)
		}
	}
	discovered = applyCustomModelEntryPolicy(discovered, policy)
	discovered.BinaryVersion = version
	if errors.Is(discoverErr, ports.ErrAgentModelDiscoverySignInRequired) {
		if claude && cached.Catalog.ModelLoginRevision != request.ModelLoginRevision {
			hasCached = false
		}
		return s.keepCatalogUntilSignIn(persistCtx, item.Manifest.Name, cached, hasCached, policy, version, generation), nil
	}
	if discoverErr != nil {
		warningCode := modelCatalogWarningCode(discoverErr)
		settledFailure := modelCatalogFailureIsSettled(discoverErr)
		// Discovery failures are not sent to Sentry: a missing, outdated or
		// misconfigured agent CLI (exec_exit included) is user setup state.
		// Provider model IDs are credential-scoped. Reuse a cached catalog only
		// when it was produced from the same discovery inputs; otherwise a revoked
		// key or provider switch could leave invalid IDs in the picker.
		// A CLI self-update alone leaves the credential-scoped models valid.
		binaryOnlyChange := inputsChanged && cached.Catalog.ModelLoginRevision == request.ModelLoginRevision && onlyBinaryChanged(cached.Catalog, configVersion, hasConfigVersion)
		cacheMatchesInputs := hasCached && (!inputsChanged || binaryOnlyChange)
		call.failure = &modelLoadFailure{harness: item.Harness, warningCode: warningCode, err: discoverErr, staleFallback: cacheMatchesInputs && len(cached.Catalog.Models) > 0}
		if cacheMatchesInputs && len(cached.Catalog.Models) > 0 {
			// Build the stale catalog on a copy: saveFailedCatalog reads the
			// previous failure (its warning code) from cached.
			stale := cached.Catalog
			// Adopt the current fingerprint so retries follow the normal budget.
			stale.BinaryVersion = version
			stale.Stale = true
			stale.Warning = discoverErr.Error()
			stale.WarningCode = warningCode
			stale.RefreshRecommended = true
			if quietBackgroundFailure(mode, cached, binaryOnlyChange, warningCode, settledFailure) {
				s.modelCallMu.Lock()
				call.quieted = !channelClosed(call.refresh)
				s.modelCallMu.Unlock()
				if call.quieted {
					// Still RefreshState "error", so it spends the retry budget.
					stale.Warning = ""
				}
			}
			if err := s.saveFailedCatalog(persistCtx, cached, stale, generation, settledFailure); err != nil {
				stale.Warning = appendCacheWarning(stale.Warning)
			} else if updated, ok, _ := s.cachedCatalog(persistCtx, agentID, projectID); ok {
				return updated.Catalog, nil
			}
			return stale, nil
		}
		if len(discovered.Models) > 0 {
			discovered.Stale = true
			discovered.Warning = discoverErr.Error()
			discovered.WarningCode = warningCode
			discovered.RefreshRecommended = true
			previous := cached
			if !cacheMatchesInputs {
				previous.Catalog.LastSuccessAt = nil
				previous.Catalog.Metadata = catalogMetadata(request)
			} else {
				// previous shares cached's map; copy before adding a key.
				previous.Catalog.Metadata = maps.Clone(previous.Catalog.Metadata)
				if previous.Catalog.Metadata == nil {
					previous.Catalog.Metadata = catalogMetadata(request)
				}
			}
			// Partial models come from the current inputs whether or not the cache matched.
			if hasConfigVersion {
				previous.Catalog.Metadata[catalogConfigFingerprintKey] = configVersion
			}
			if err := s.saveFailedCatalog(persistCtx, previous, discovered, generation, settledFailure); err != nil {
				discovered.Warning = appendCacheWarning(discovered.Warning)
			} else if updated, ok, _ := s.cachedCatalog(persistCtx, agentID, projectID); ok {
				return updated.Catalog, nil
			}
			return discovered, nil
		}
		fallback := policy
		fallback.BinaryVersion = version
		fallback.Stale = true
		fallback.Warning = discoverErr.Error()
		fallback.WarningCode = warningCode
		fallback.RefreshRecommended = true
		// An empty catalog still carries retry history. Preserve it for the same
		// inputs so cold discovery failures eventually exhaust their retry budget.
		previous := cached
		if !cacheMatchesInputs {
			previous = decodedCatalog{Catalog: fallback, ProjectID: projectID}
			previous.Catalog.Metadata = catalogMetadata(request)
		}
		if err := s.saveFailedCatalog(persistCtx, previous, fallback, generation, settledFailure); err == nil {
			if updated, found, _ := s.cachedCatalog(persistCtx, agentID, projectID); found {
				return updated.Catalog, nil
			}
		}
		return fallback, nil
	}
	// A partial FX refresh updates successful connections and keeps only the
	// unavailable connections' previous models in the shared catalog.
	if agentID == "fx" && hasCached {
		unavailable := strings.Split(discovered.Metadata["unavailableProviders"], ",")
		for _, model := range cached.Catalog.Models {
			for _, provider := range unavailable {
				if provider != "" && model.Provider == provider {
					discovered.Models = append(discovered.Models, model)
					break
				}
			}
		}
	}
	now := s.now().UTC()
	discovered.ValidatedAt = now
	discovered.LastSuccessAt = &now
	discovered.InputFingerprint = version
	discovered.Metadata = catalogMetadata(request)
	if hasConfigVersion {
		discovered.Metadata[catalogConfigFingerprintKey] = configVersion
	}
	discovered.RefreshState = "idle"
	discovered.RefreshError = ""
	discovered.RetryAt = nil
	discovered.RefreshRecommended = false
	if err := s.saveCatalog(persistCtx, projectID, discovered, generation, 0); err != nil {
		discovered.Warning = appendCacheWarning(discovered.Warning)
	}
	return discovered, nil
}

// errShortListingUnconfirmed marks a listing that dropped models from the
// last good catalog and is waiting for a later listing to confirm it.
var errShortListingUnconfirmed = errors.New("model listing omitted models from the last good catalog; keeping them until the next listing confirms")

// confirmsShortListings names agents whose listing command can succeed with an
// incomplete catalog. `agy models` was reported to answer with a shortened
// list while its backend was still loading or signing in (#10031); how long
// that lasts is unknown, so confirmation waits for the scheduled retry rather
// than listing again at once.
func confirmsShortListings(agentID string) bool {
	return agentID == "agy"
}

// unconfirmedOmissionsKey is the metadata key for the model IDs the last short
// listing omitted. It outlives failed retries; a successful listing drops it.
const unconfirmedOmissionsKey = "unconfirmedOmissions"

func unconfirmedOmissions(catalog ports.AgentModelCatalog) ([]string, bool) {
	stored, ok := catalog.Metadata[unconfirmedOmissionsKey]
	return strings.Split(stored, "\n"), ok
}

func withUnconfirmedOmissions(metadata map[string]string, omitted []string) map[string]string {
	updated := make(map[string]string, len(metadata)+1)
	maps.Copy(updated, metadata)
	updated[unconfirmedOmissionsKey] = strings.Join(omitted, "\n")
	return updated
}

func omittedModelIDs(listed, previous []ports.AgentModelInfo) []string {
	ids := make(map[string]struct{}, len(listed))
	for _, model := range listed {
		ids[model.ID] = struct{}{}
	}
	var omitted []string
	for _, model := range previous {
		if _, ok := ids[model.ID]; !ok {
			omitted = append(omitted, model.ID)
		}
	}
	return omitted
}

// dropConfirmedOmissions removes the models both listings omitted and returns the IDs only the latest one did.
func dropConfirmedOmissions(models []ports.AgentModelInfo, pending, omitted []string) ([]ports.AgentModelInfo, []string) {
	var kept []ports.AgentModelInfo
	var unconfirmed []string
	for _, model := range models {
		missing := slices.Contains(omitted, model.ID)
		if missing && slices.Contains(pending, model.ID) {
			continue
		}
		kept = append(kept, model)
		if missing {
			unconfirmed = append(unconfirmed, model.ID)
		}
	}
	return kept, unconfirmed
}

// keepCatalogUntilSignIn handles discovery skipped because the agent is
// clearly signed out. That is not a failure: no retry budget is spent and no
// retry timer is set. A cached catalog keeps its models but loses any earlier
// failure marker, and a first load stores an idle placeholder. Both carry the
// sign-in warning, so cache-first reads show it too. The record's validation
// times are cleared so it is due for revalidation regardless of when it last
// loaded: a sign-in made outside AO (for example from a terminal) is picked up
// by the next picker read or daemon start, not only by AO's own auth probe.
// The refresh state stays idle because the picker shows a spinner for queued.
func (s *Service) keepCatalogUntilSignIn(ctx context.Context, agentName string, cached decodedCatalog, hasCached bool, policy ports.AgentModelCatalog, version string, generation int64) ports.AgentModelCatalog {
	catalog := cached.Catalog
	if !hasCached {
		catalog = policy
		catalog.BinaryVersion = version
		catalog.InputFingerprint = version
	}
	catalog.ValidatedAt = time.Time{}
	catalog.LastSuccessAt = nil
	catalog.Stale = false
	catalog.Warning = agentName + " is not signed in; sign in to load its models"
	catalog.WarningCode = ports.ModelCatalogWarningAuthRequired
	catalog.RefreshState = "idle"
	catalog.RefreshError = ""
	catalog.RetryAt = nil
	catalog.RefreshRecommended = false
	if err := s.saveCatalog(ctx, cached.ProjectID, catalog, generation, 0); err != nil {
		catalog.Warning = appendCacheWarning(catalog.Warning)
	}
	return catalog
}

// modelCatalogWarningCode classifies a discovery failure that clients can
// resolve with the agent's own login.
func modelCatalogWarningCode(err error) string {
	switch {
	case errors.Is(err, ports.ErrAgentModelDiscoveryCredentialExpired):
		return ports.ModelCatalogWarningAuthExpired
	case errors.Is(err, ports.ErrAgentModelDiscoveryCredentialRejected),
		errors.Is(err, ports.ErrAgentModelDiscoverySignInRequired):
		return ports.ModelCatalogWarningAuthRequired
	default:
		return ""
	}
}

func applyCustomModelEntryPolicy(catalog, policy ports.AgentModelCatalog) ports.AgentModelCatalog {
	entryMode := policy.CustomModelEntry
	if entryMode == "" {
		if policy.AllowCustom {
			entryMode = ports.CustomModelEntryDirect
		} else {
			entryMode = ports.CustomModelEntryNone
		}
	}
	catalog.CustomModelEntry = entryMode
	catalog.AllowCustom = entryMode == ports.CustomModelEntryDirect
	return catalog
}

func appendCacheWarning(current string) string {
	const next = "Models loaded, but Orchestrator could not update the model cache."
	if strings.Contains(current, next) {
		return current
	}
	if current == "" {
		return next
	}
	return current + " " + next
}

type decodedCatalog struct {
	Catalog       ports.AgentModelCatalog
	ProjectID     string
	BinaryVersion string
	LastSuccessAt time.Time
	RefreshState  string
	RefreshError  string
	RetryCount    int64
	RetryAt       time.Time
	Generation    int64
}

// Both a normal read and a timed-out refresh can beat the durable queue write.
func (cached decodedCatalog) forRead(policy ports.AgentModelCatalog, invalidatedAt int64) (ports.AgentModelCatalog, bool) {
	catalog := applyCustomModelEntryPolicy(cached.Catalog, policy)
	if cached.Generation < invalidatedAt {
		return queuedCatalog(catalog), true
	}
	return catalog, false
}

func (s *Service) cachedCatalog(ctx context.Context, agentID, projectID string) (decodedCatalog, bool, error) {
	if s.cache == nil {
		return decodedCatalog{}, false, nil
	}
	record, ok, err := s.cache.GetAgentModelCatalog(ctx, agentID, projectID)
	if agentID == string(domain.HarnessOpenCodeV2) {
		if ctx.Err() != nil {
			return decodedCatalog{}, false, ctx.Err()
		}
		key := agentID + "\x00" + projectID
		s.modelCacheMu.Lock()
		if unsaved, found := s.unsavedCatalogs[key]; found {
			if err != nil || !ok || unsaved.Generation >= record.Generation {
				record, ok, err = unsaved, true, nil
			} else {
				delete(s.unsavedCatalogs, key)
			}
		}
		s.modelCacheMu.Unlock()
	}
	if err != nil || !ok {
		return decodedCatalog{}, ok, err
	}
	var catalog ports.AgentModelCatalog
	if err := json.Unmarshal([]byte(record.CatalogJSON), &catalog); err != nil {
		return decodedCatalog{}, false, errors.Errorf("decode cached model catalog for %s: %w", agentID, err)
	}
	if catalog.Models == nil {
		catalog.Models = []ports.AgentModelInfo{}
	}
	if catalog.LastSuccessAt == nil || catalog.LastSuccessAt.IsZero() {
		lastSuccess := record.LastSuccessAt
		if lastSuccess.IsZero() {
			lastSuccess = catalog.ValidatedAt
		}
		if !lastSuccess.IsZero() {
			catalog.LastSuccessAt = &lastSuccess
		}
	}
	catalog.RefreshState = record.RefreshState
	catalog.RefreshError = record.RefreshError
	catalog.RetryAt = modelCatalogRetryAt(record.RetryAt)
	return decodedCatalog{Catalog: catalog, ProjectID: record.ProjectID, BinaryVersion: record.BinaryVersion, LastSuccessAt: catalogLastSuccess(catalog), RefreshState: record.RefreshState, RefreshError: record.RefreshError, RetryCount: record.RetryCount, RetryAt: record.RetryAt, Generation: record.Generation}, true, nil
}

func catalogLastSuccess(catalog ports.AgentModelCatalog) time.Time {
	if catalog.LastSuccessAt == nil {
		return time.Time{}
	}
	return *catalog.LastSuccessAt
}

func (s *Service) saveCatalog(ctx context.Context, projectID string, catalog ports.AgentModelCatalog, generation, retryCount int64) error {
	if s.cache == nil {
		return nil
	}
	data, err := json.Marshal(catalog)
	if err != nil {
		return errors.Errorf("encode model catalog for %s: %w", catalog.AgentID, err)
	}
	metadata, _ := json.Marshal(catalog.Metadata)
	record := ports.CachedAgentModelCatalog{
		AgentID:          catalog.AgentID,
		ProjectID:        projectID,
		BinaryVersion:    catalog.BinaryVersion,
		CatalogJSON:      string(data),
		Source:           catalog.Source,
		FetchedAt:        catalog.FetchedAt,
		MetadataJSON:     string(metadata),
		InputFingerprint: catalog.InputFingerprint,
		LastSuccessAt:    catalogLastSuccess(catalog),
		RefreshState:     catalog.RefreshState,
		RefreshError:     catalog.RefreshError,
		RetryCount:       retryCount,
		RetryAt:          catalogRetryTime(catalog.RetryAt),
		Generation:       generation,
	}
	err = s.cache.UpsertAgentModelCatalog(ctx, record)
	if catalog.AgentID == string(domain.HarnessOpenCodeV2) {
		// Refresh requests return before migration finishes. Polling must still
		// receive its result if the final cache write fails, rather than the old
		// idle catalog or a permanent refreshing state. Keep all retry metadata.
		key := catalog.AgentID + "\x00" + projectID
		s.modelCacheMu.Lock()
		defer s.modelCacheMu.Unlock()
		if previous, ok := s.unsavedCatalogs[key]; !ok || previous.Generation <= generation {
			if err == nil {
				delete(s.unsavedCatalogs, key)
			} else {
				catalog.Warning = appendCacheWarning(catalog.Warning)
				data, _ = json.Marshal(catalog) // This catalog was successfully encoded above.
				record.CatalogJSON = string(data)
				if s.unsavedCatalogs == nil {
					s.unsavedCatalogs = make(map[string]ports.CachedAgentModelCatalog)
				}
				s.unsavedCatalogs[key] = record
			}
		}
	}
	return err
}

// catalogConfigFingerprintKey is the metadata key for the binary-less discovery fingerprint.
const catalogConfigFingerprintKey = "configFingerprint"

// catalogConfigFingerprintVersion keeps an empty fingerprint (cursor, agy) distinct from none.
const catalogConfigFingerprintVersion = "v1:"

// catalogConfigFingerprint skips claude-code, whose provider is only known by running the binary.
func (s *Service) catalogConfigFingerprint(ctx context.Context, request ports.AgentModelDiscoveryRequest) (string, bool) {
	if request.AgentID == string(domain.HarnessClaudeCode) {
		return "", false
	}
	request.Binary = ""
	return catalogConfigFingerprintVersion + s.discoverer.CatalogFingerprint(ctx, request), true
}

// quietBackgroundFailure hides transient automatic failures after a CLI self-update until retries run out.
func quietBackgroundFailure(mode modelLoadMode, cached decodedCatalog, binaryOnlyChange bool, warningCode string, settled bool) bool {
	if mode == modelLoadRefresh || warningCode != "" || settled {
		return false
	}
	// saveFailedCatalog stores this failure as attempt RetryCount+1.
	if cached.RetryCount+1 > int64(modelCatalogMaxRetries) {
		return false
	}
	previouslyQuiet := cached.RefreshState == "error" && cached.RefreshError == ""
	return binaryOnlyChange || previouslyQuiet
}

// onlyBinaryChanged reports whether only the executable changed since the catalog was saved.
func onlyBinaryChanged(cached ports.AgentModelCatalog, configVersion string, hasConfigVersion bool) bool {
	stored, recorded := cached.Metadata[catalogConfigFingerprintKey]
	return recorded && hasConfigVersion && stored == configVersion
}

func catalogMetadata(request ports.AgentModelDiscoveryRequest) map[string]string {
	metadata := map[string]string{"scope": "global"}
	if request.WorkingDir != "" {
		metadata["scope"] = "project"
	}
	if request.Binary != "" {
		metadata["binary"] = request.Binary
	}
	return metadata
}

func (s *Service) persistCatalogState(ctx context.Context, cached decodedCatalog, hasCached bool, state, message string, retryAt time.Time, generation int64) error {
	if !hasCached {
		return nil
	}
	catalog := cached.Catalog
	catalog.RefreshState = state
	catalog.RefreshError = message
	catalog.RetryAt = modelCatalogRetryAt(retryAt)
	return s.saveCatalog(ctx, cached.ProjectID, catalog, generation, cached.RetryCount)
}

func (s *Service) saveFailedCatalog(ctx context.Context, previous decodedCatalog, catalog ports.AgentModelCatalog, generation int64, settled bool) error {
	retryCount := previous.RetryCount + 1
	if !settled && storedFailureIsSettled(previous.Catalog) {
		// A settled failure spent the budget at once. A different failure after
		// it (a rediscovery that timed out, say) gets the normal retries again.
		retryCount = 1
	}
	s.markSettledCatalog(catalog.AgentID, previous.ProjectID, settled)
	if settled && retryCount <= int64(modelCatalogMaxRetries) {
		// Spend the retry budget at once: no background retries. A read
		// rediscovers it instead (claimSettledRediscovery).
		retryCount = int64(modelCatalogMaxRetries) + 1
	}
	catalog.LastSuccessAt = previous.Catalog.LastSuccessAt
	catalog.RefreshState = "error"
	catalog.RefreshError = catalog.Warning
	catalog.InputFingerprint = catalog.BinaryVersion
	catalog.Metadata = previous.Catalog.Metadata
	catalog.RetryAt = nil
	catalog.RefreshRecommended = retryCount <= int64(modelCatalogMaxRetries)
	var retryDelay time.Duration
	if retryCount <= int64(modelCatalogMaxRetries) {
		retryDelay = modelCatalogRetryDelays[retryCount-1]
		retryAt := s.now().Add(retryDelay).UTC()
		catalog.RetryAt = &retryAt
	}
	if err := s.saveCatalog(ctx, previous.ProjectID, catalog, generation, retryCount); err != nil {
		return err
	}
	if catalog.RetryAt != nil && s.cache != nil {
		retryAt := *catalog.RetryAt
		time.AfterFunc(retryDelay, func() {
			if s.ctx.Err() != nil {
				return
			}
			record, ok, err := s.cache.GetAgentModelCatalog(s.ctx, catalog.AgentID, previous.ProjectID)
			if err != nil || !ok || record.Generation != generation || record.RefreshState != "error" || !record.RetryAt.Equal(retryAt) {
				return
			}
			// A renewed login is listed by the monitor; any other catalog by its next read.
			if catalog.AgentID == string(domain.HarnessClaudeCode) {
				if _, avoidCLI := s.currentClaudeLogin(s.ctx, previous.ProjectID); avoidCLI {
					return
				}
			}
			_, _ = s.revalidateModels(s.ctx, catalog.AgentID, previous.ProjectID)
		})
	}
	return nil
}

func modelCatalogRetriesExhausted(cached decodedCatalog) bool {
	return cached.RefreshState == "error" && cached.RetryCount > int64(modelCatalogMaxRetries)
}

func modelCatalogRetryAt(value time.Time) *time.Time {
	if value.IsZero() {
		return nil
	}
	value = value.UTC()
	return &value
}

func catalogRetryTime(value *time.Time) time.Time {
	if value == nil {
		return time.Time{}
	}
	return value.UTC()
}

func (s *Service) agent(agentID string) (agentregistry.HarnessAgent, bool) {
	for _, item := range s.agents {
		if string(item.Harness) == agentID {
			return item, true
		}
	}
	return agentregistry.HarnessAgent{}, false
}

// ResolveAgentBinary resolves one harness through its shipped adapter. This is
// the shared boundary for features that must launch the same executable normal
// session startup recognizes, including managed locations outside PATH.
func (s *Service) ResolveAgentBinary(ctx context.Context, agentID string) (string, error) {
	item, ok := s.agent(agentID)
	if !ok {
		return "", apierr.Invalid("AGENT_UNKNOWN", fmt.Sprintf("unknown agent %q", agentID), nil)
	}
	resolver, ok := item.Agent.(ports.AgentBinaryResolver)
	if !ok {
		return "", errors.Errorf("agent %s: %w", agentID, ports.ErrAgentBinaryNotFound)
	}
	lock := s.resolverMu[agentID]
	lock.Lock()
	defer lock.Unlock()
	return resolver.ResolveBinary(ctx)
}

// modelCatalogSettledReadFloor is the least time between the end of one
// rediscovery a read started for a catalog that failed for a settled reason
// and the start of the next. Measured from the end, a run slower than the
// views' poll interval cannot be followed at once by another started by the
// poll that sees its result.
const modelCatalogSettledReadFloor = 10 * time.Second

func settledCatalogKey(agentID, projectID string) string { return agentID + "\x00" + projectID }

// markSettledCatalog records whether the catalog's latest failure was settled.
// A settled failure saved after a read started a rediscovery restarts the
// floor from now, the end of that run. The first settled failure leaves the
// floor open, so the next read rediscovers at once.
func (s *Service) markSettledCatalog(agentID, projectID string, settled bool) {
	s.settledMu.Lock()
	defer s.settledMu.Unlock()
	key := settledCatalogKey(agentID, projectID)
	if !settled {
		delete(s.settledCatalogs, key)
		return
	}
	if s.settledCatalogs == nil {
		s.settledCatalogs = make(map[string]time.Time)
	}
	if last, ok := s.settledCatalogs[key]; !ok {
		s.settledCatalogs[key] = time.Time{}
	} else if !last.IsZero() {
		s.settledCatalogs[key] = s.now()
	}
}

// claimSettledRediscovery reports whether a read should rediscover a catalog
// whose last failure was settled, and records that it does. storedSettled is
// what the saved catalog says, so a settled failure saved before a daemon
// restart is still rediscovered by the next read.
func (s *Service) claimSettledRediscovery(agentID, projectID string, storedSettled bool) bool {
	s.settledMu.Lock()
	defer s.settledMu.Unlock()
	key := settledCatalogKey(agentID, projectID)
	last, ok := s.settledCatalogs[key]
	if !ok && !storedSettled {
		return false
	}
	if s.settledCatalogs == nil {
		s.settledCatalogs = make(map[string]time.Time)
	}
	now := s.now()
	if !last.IsZero() && now.Sub(last) < modelCatalogSettledReadFloor {
		return false
	}
	s.settledCatalogs[key] = now
	return true
}

// modelCatalogFailureIsSettled reports a discovery failure that only the user
// can change: no model configuration, a rejected or expired credential, or a
// CLI that says it is not signed in. Retrying it on a timer runs the CLI again
// for the same answer, so it waits for the next real request instead: a read
// (a picker opening, see claimSettledRediscovery), a refresh, a binary change.
// An expired login is not a sign-out (the CLI renews it on its next run), but
// a timer would only repeat the same failed listing; the next read's
// rediscovery picks up the renewal.
func modelCatalogFailureIsSettled(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ports.ErrAgentModelConfigurationMissing) ||
		errors.Is(err, ports.ErrAgentModelDiscoveryCredentialRejected) ||
		errors.Is(err, ports.ErrAgentModelDiscoveryCredentialExpired) {
		return true
	}
	// A proxy asking for its own credentials is not the agent's sign-in.
	text := strings.ReplaceAll(strings.ToLower(err.Error()), "proxy authentication required", "")
	// A failure read back from a saved catalog is only its text.
	for _, sentinel := range []error{ports.ErrAgentModelConfigurationMissing, ports.ErrAgentModelDiscoveryCredentialRejected, ports.ErrAgentModelDiscoveryCredentialExpired} {
		if strings.Contains(text, strings.ToLower(sentinel.Error())) {
			return true
		}
	}
	// A gateway or server error that mentions sign-in is the service failing,
	// not the agent signed out: it keeps the timed retries.
	if modelCatalogServerFailure.MatchString(text) {
		return false
	}
	for _, phrase := range []string{"not logged in", "not currently logged in", "authentication required", "set an auth method", "please log in", "please sign in", "not signed in"} {
		if strings.Contains(text, phrase) {
			return true
		}
	}
	return false
}

// modelCatalogServerFailure matches failure text from a gateway or an HTTP
// server error (5xx).
var modelCatalogServerFailure = regexp.MustCompile(`gateway|\b(?:http|status)[ :]*5\d\d\b|\b5\d\d (?:internal|bad|service|gateway)`)

// storedFailureIsSettled reports whether a saved catalog's last discovery
// failed for a settled reason, from the failure text it keeps.
func storedFailureIsSettled(catalog ports.AgentModelCatalog) bool {
	if catalog.RefreshState != "error" {
		return false
	}
	// A sign-in failure keeps its code; its saved text may be provider wording
	// (an expired Claude Code login, say) that no phrase below matches.
	if catalog.WarningCode != "" {
		return true
	}
	text := catalog.RefreshError
	if text == "" {
		text = catalog.Warning
	}
	return text != "" && modelCatalogFailureIsSettled(errors.New(text))
}
