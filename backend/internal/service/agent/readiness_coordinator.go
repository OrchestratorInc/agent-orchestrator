package agent

import (
	"context"
	"fmt"
	"log/slog"
	"runtime"
	"slices"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencodev2"
	agentregistry "github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/observe/failuretelemetry"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

const (
	defaultDisplayReadinessTTL  = 5 * time.Minute
	defaultLaunchReadinessTTL   = 30 * time.Second
	defaultInstallCheckTimeout  = 2 * time.Second
	opencodeInstallCheckTimeout = 12 * time.Second
	// Gemini's --version probe runs Node through the npm launcher; the adapter
	// allows it 10s, and on Windows a warm probe alone takes several seconds.
	geminiInstallCheckTimeout = 12 * time.Second
	// Hermes is a Python CLI: a warm --version identity probe takes about two
	// seconds, and the first run after an install compiles its bytecode.
	hermesInstallCheckTimeout = 60 * time.Second
	// The Hermes auth check resolves the binary, then runs `hermes status`,
	// which inspects every provider and takes several seconds even when warm.
	hermesAuthCheckTimeout = 45 * time.Second
	// The Docker Agent auth check runs `docker-agent doctor`, then asks the
	// provider to list models with the key; each has its own bound.
	dockerAgentAuthCheckTimeout = 30 * time.Second
	// Limit reuse when a plugin changes its connections outside the local store.
	opencodeV2DisplayAuthTTL   = time.Hour
	opencodeV2MigrationTimeout = 30 * time.Minute
	defaultAuthCheckTimeout    = 10 * time.Second
	defaultReadinessWorkers    = 4
)

var defaultReadinessRetryDelays = []time.Duration{15 * time.Second, time.Minute, 5 * time.Minute}

type readinessInvalidation uint8

const (
	readinessInvalidateInstallation readinessInvalidation = 1 << iota
	readinessInvalidateAuthentication
	readinessRecheckAuthentication
	readinessForce
	readinessInvalidateAll = readinessInvalidateInstallation | readinessInvalidateAuthentication
)

type readinessCoordinatorConfig struct {
	DataDir             string
	Agents              []agentregistry.HarnessAgent
	Factory             func() []agentregistry.HarnessAgent
	Context             context.Context
	Logger              *slog.Logger
	Now                 func() time.Time
	DisplayTTL          time.Duration
	LaunchTTL           time.Duration
	InstallTimeout      time.Duration
	AuthTimeout         time.Duration
	RetryDelays         []time.Duration
	Workers             int
	AuthenticationCheck func(context.Context, string, domain.AgentReadinessPurpose) (domain.AgentAuthenticationObservation, bool)
	// OnAuthenticationRecovered runs (asynchronously) when a check observes an
	// agent that was signed out become signed in or configured, however the
	// login happened: AO's login terminal, the agent's own CLI, or a renewed
	// token. Caches derived from the signed-out state hook in here.
	OnAuthenticationRecovered func(agentID string)
}

type authInputs struct {
	environment, config, store string
}

func (inputs authInputs) matches(observed authInputs) bool {
	return inputs.environment != "" && inputs.config != "" && inputs.store != "" && inputs == observed
}

type readinessEntry struct {
	snapshot        domain.AgentReadinessSnapshot
	invalidated     readinessInvalidation
	checking        readinessInvalidation
	installVersion  uint64
	authVersion     uint64
	attemptVersion  uint64
	changedVersion  uint64
	knownInputs     authInputs
	observedInputs  authInputs
	preparingAuth   bool
	failures        int
	authFailures    int
	nextRetryAt     time.Time
	retryGeneration uint64
	// installAssumed marks an installed result from a presence pass, which never ran the binary.
	installAssumed bool
	// versionRejected marks a full check that found the binary too old, which a presence pass cannot disprove.
	versionRejected bool
	// credentialRemoved stops a failed check from keeping a sign-in that the removed key may have provided.
	credentialRemoved bool
}

type readinessCall struct {
	key            readinessCallKey
	done           chan struct{}
	checks         readinessInvalidation
	installVersion uint64
	authVersion    uint64
	inputs         authInputs
}

type readinessCallKey struct {
	id           string
	presenceOnly bool
}

type readinessCoordinator struct {
	dataDir             string
	ctx                 context.Context
	factory             func() []agentregistry.HarnessAgent
	logger              *slog.Logger
	now                 func() time.Time
	displayTTL          time.Duration
	launchTTL           time.Duration
	installTimeout      time.Duration
	authTimeout         time.Duration
	retryDelays         []time.Duration
	workers             int
	storeFingerprint    func(context.Context) string
	authenticationCheck func(context.Context, string, domain.AgentReadinessPurpose) (domain.AgentAuthenticationObservation, bool)
	onAuthRecovered     func(agentID string)

	mu      sync.Mutex
	entries map[string]*readinessEntry
	calls   map[readinessCallKey]*readinessCall
}

type unsupportedAgentError struct{ id string }

func (e unsupportedAgentError) Error() string { return fmt.Sprintf("unsupported agent %q", e.id) }

func newReadinessCoordinator(cfg readinessCoordinatorConfig) *readinessCoordinator {
	if cfg.Context == nil {
		cfg.Context = context.Background()
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.Now == nil {
		cfg.Now = func() time.Time { return time.Now().UTC() }
	}
	if cfg.DisplayTTL <= 0 {
		cfg.DisplayTTL = defaultDisplayReadinessTTL
	}
	if cfg.LaunchTTL <= 0 {
		cfg.LaunchTTL = defaultLaunchReadinessTTL
	}
	if cfg.InstallTimeout <= 0 {
		cfg.InstallTimeout = defaultInstallCheckTimeout
	}
	if cfg.AuthTimeout <= 0 {
		cfg.AuthTimeout = defaultAuthCheckTimeout
	}
	if len(cfg.RetryDelays) == 0 {
		cfg.RetryDelays = append([]time.Duration(nil), defaultReadinessRetryDelays...)
	} else {
		cfg.RetryDelays = append([]time.Duration(nil), cfg.RetryDelays...)
	}
	if cfg.Workers <= 0 {
		cfg.Workers = defaultReadinessWorkers
	}
	if cfg.Factory == nil {
		stable := append([]agentregistry.HarnessAgent(nil), cfg.Agents...)
		cfg.Factory = func() []agentregistry.HarnessAgent {
			return append([]agentregistry.HarnessAgent(nil), stable...)
		}
	}
	c := &readinessCoordinator{
		dataDir: cfg.DataDir,
		ctx:     cfg.Context, factory: cfg.Factory, logger: cfg.Logger, now: cfg.Now,
		displayTTL: cfg.DisplayTTL, launchTTL: cfg.LaunchTTL,
		installTimeout: cfg.InstallTimeout, authTimeout: cfg.AuthTimeout,
		retryDelays: cfg.RetryDelays, workers: cfg.Workers,
		authenticationCheck: cfg.AuthenticationCheck,
		storeFingerprint:    opencodev2.AuthStoreFingerprint,
		onAuthRecovered:     cfg.OnAuthenticationRecovered,
		entries:             make(map[string]*readinessEntry, len(cfg.Agents)), calls: make(map[readinessCallKey]*readinessCall),
	}
	for _, item := range cfg.Agents {
		id := string(item.Harness)
		label := item.Manifest.Name
		if label == "" {
			label = id
		}
		interrupt, canInterrupt := item.Agent.(ports.TurnInterruptKey)
		canInterrupt = canInterrupt && interrupt.InterruptKey() != ""
		c.entries[id] = &readinessEntry{snapshot: domain.AgentReadinessSnapshot{
			ID: id, Label: label, CanStopTurn: canInterrupt, BuiltIn: item.Harness.BuiltInOn(runtime.GOOS),
			Installation: domain.AgentInstallationObservation{
				State: domain.AgentInstallationUnknown, Freshness: domain.AgentReadinessStale,
				ReasonCode: domain.AgentReadinessReasonNotChecked, Reason: "Installation has not been checked yet.",
			},
			Authentication: uncheckedAuthentication(),
		}}
	}
	return c
}

func (c *readinessCoordinator) Snapshot() []domain.AgentReadinessSnapshot {
	c.mu.Lock()
	defer c.mu.Unlock()
	ids := c.sortedIDsLocked()
	out := make([]domain.AgentReadinessSnapshot, 0, len(ids))
	for _, id := range ids {
		out = append(out, c.snapshotLocked(c.entries[id], domain.AgentReadinessPurposeDisplay))
	}
	return out
}

func (c *readinessCoordinator) Ensure(ctx context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose) ([]domain.AgentReadinessSnapshot, error) {
	return c.ensure(ctx, agentIDs, purpose, readinessInvalidateAll)
}

func (c *readinessCoordinator) EnsureInstallation(ctx context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose) ([]domain.AgentReadinessSnapshot, error) {
	return c.ensure(ctx, agentIDs, purpose, readinessInvalidateInstallation)
}

// Force invalidates the requested observations before ensuring them. It is
// reserved for explicit refresh actions; ordinary callers should use Ensure so
// they benefit from the coordinator's freshness policy.
func (c *readinessCoordinator) Force(ctx context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose) ([]domain.AgentReadinessSnapshot, error) {
	return c.ensure(ctx, agentIDs, purpose, readinessInvalidateAll|readinessForce)
}

// FindInstalled returns as soon as one bounded installation-only ensure
// confirms a harness. Compatible checks already in progress remain shared and
// continue under the daemon context after this caller stops waiting; presence
// checks never inherit an execution-enabled identity probe.
//
// It reports PresenceMissing only when every check finished with a definite
// answer and none found an agent. A check that is still running when ctx ends,
// timed out, or failed proves nothing, so the result is PresenceUnconfirmed.
func (c *readinessCoordinator) FindInstalled(ctx context.Context, purpose domain.AgentReadinessPurpose) (domain.AgentReadinessSnapshot, Presence) {
	if err := ctx.Err(); err != nil || !purpose.Valid() {
		return domain.AgentReadinessSnapshot{}, PresenceUnconfirmed
	}
	ids, err := c.normalizeIDs(nil)
	if err != nil {
		return domain.AgentReadinessSnapshot{}, PresenceUnconfirmed
	}
	if len(ids) == 0 {
		return domain.AgentReadinessSnapshot{}, PresenceMissing
	}
	waitCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	matches := make(chan domain.AgentReadinessSnapshot, 1)
	done := make(chan struct{})
	var unconfirmed atomic.Bool
	var wg sync.WaitGroup
	wg.Add(len(ids))
	for _, id := range ids {
		go func(id string) {
			defer wg.Done()
			snapshot, ensureErr := c.ensureOne(waitCtx, id, purpose, readinessInvalidateInstallation, true, false)
			if ensureErr != nil {
				unconfirmed.Store(true)
				return
			}
			if snapshot.Installation.State != domain.AgentInstallationInstalled {
				if !installationSettled(snapshot.Installation) {
					unconfirmed.Store(true)
				}
				return
			}
			select {
			case matches <- snapshot:
				cancel()
			case <-waitCtx.Done():
			}
		}(id)
	}
	go func() {
		wg.Wait()
		close(done)
	}()
	select {
	case snapshot := <-matches:
		return snapshot, PresenceFound
	case <-done:
		select {
		case snapshot := <-matches:
			return snapshot, PresenceFound
		default:
			if unconfirmed.Load() {
				return domain.AgentReadinessSnapshot{}, PresenceUnconfirmed
			}
			return domain.AgentReadinessSnapshot{}, PresenceMissing
		}
	case <-ctx.Done():
		return domain.AgentReadinessSnapshot{}, PresenceUnconfirmed
	}
}

// installationSettled reports whether an installation observation is a
// definite answer for the startup search. Only a fresh, completed check
// counts: a failed, stale, or still-running check can show the state an
// earlier check recorded, which proves nothing now. An executable whose
// identity is not confirmed yet is present but unverified, not absent. So the
// definite answers are a fresh installed or not-installed result, plus a
// harness with no installation check, which can never answer.
func installationSettled(installation domain.AgentInstallationObservation) bool {
	if installation.Freshness != domain.AgentReadinessFresh || isReadinessFailureCode(installation.ReasonCode) {
		return false
	}
	switch installation.State {
	case domain.AgentInstallationInstalled, domain.AgentInstallationNotInstalled:
		return true
	}
	return installation.ReasonCode == domain.AgentReadinessReasonInstallCheckUnsupported
}

func (c *readinessCoordinator) ensure(ctx context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose, requested readinessInvalidation) ([]domain.AgentReadinessSnapshot, error) {
	return c.ensureMode(ctx, agentIDs, purpose, requested, false)
}

func (c *readinessCoordinator) ensureMode(ctx context.Context, agentIDs []string, purpose domain.AgentReadinessPurpose, requested readinessInvalidation, presenceOnly bool) ([]domain.AgentReadinessSnapshot, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !purpose.Valid() {
		return nil, errors.Errorf("invalid readiness purpose %q", purpose)
	}
	ids, err := c.normalizeIDs(agentIDs)
	if err != nil {
		return nil, err
	}
	type result struct {
		index int
		item  domain.AgentReadinessSnapshot
		err   error
	}
	results := make(chan result, len(ids))
	semaphore := make(chan struct{}, c.workers)
	for index, id := range ids {
		go func(index int, id string) {
			if requested&readinessForce != 0 {
				c.invalidate(ctx, id, readinessInvalidateAll)
			}
			select {
			case semaphore <- struct{}{}:
				defer func() { <-semaphore }()
			case <-ctx.Done():
				results <- result{index: index, err: ctx.Err()}
				return
			}
			passive := len(agentIDs) == 0 && purpose == domain.AgentReadinessPurposeDisplay && requested&readinessForce == 0
			item, err := c.ensureOne(ctx, id, purpose, requested, presenceOnly, passive)
			for err == nil && id == string(domain.HarnessOpenCodeV2) && requested&readinessRecheckAuthentication != 0 {
				c.mu.Lock()
				entry := c.entries[id]
				replaced := entry.authVersion != 0 && entry.authVersion == entry.changedVersion
				done := entry.attemptVersion == entry.authVersion
				if replaced && done {
					item = c.snapshotLocked(entry, purpose)
				}
				c.mu.Unlock()
				if !replaced || done {
					break
				}
				item, err = c.ensureOne(ctx, id, purpose, requested, presenceOnly, passive)
			}
			results <- result{index: index, item: item, err: err}
		}(index, id)
	}
	out := make([]domain.AgentReadinessSnapshot, len(ids))
	for range ids {
		res := <-results
		if res.err != nil {
			return nil, res.err
		}
		out[res.index] = res.item
	}
	if purpose == domain.AgentReadinessPurposeDisplay && requested&readinessInvalidateAuthentication != 0 {
		if i, ok := slices.BinarySearch(ids, string(domain.HarnessOpenCodeV2)); ok {
			c.mu.Lock()
			if call := c.calls[readinessCallKey{id: ids[i]}]; len(ids) > 1 && call != nil && call.checks&readinessInvalidateAuthentication != 0 {
				c.mu.Unlock()
				select {
				case <-call.done:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
				c.mu.Lock()
			}
			// A later check must not leave the renderer caching a transient checking state.
			completed := *c.entries[ids[i]]
			completed.checking = 0
			out[i] = c.snapshotLocked(&completed, purpose)
			c.mu.Unlock()
		}
	}
	return out, nil
}

func (c *readinessCoordinator) ensureOne(ctx context.Context, id string, purpose domain.AgentReadinessPurpose, requested readinessInvalidation, presenceOnly, passive bool) (domain.AgentReadinessSnapshot, error) {
	if err := ctx.Err(); err != nil {
		return domain.AgentReadinessSnapshot{}, err
	}
	trackAuth := id == string(domain.HarnessOpenCodeV2) && requested&readinessInvalidateAuthentication != 0
	c.mu.Lock()
	entry := c.entries[id]
	if entry == nil {
		c.mu.Unlock()
		return domain.AgentReadinessSnapshot{}, unsupportedAgentError{id: id}
	}
	var inputs authInputs
	for trackAuth {
		version, generation, previous := entry.authVersion, entry.retryGeneration, entry.knownInputs
		c.mu.Unlock()
		inputs.environment, inputs.config = opencodev2.AuthConfigFingerprint(ctx)
		inputs.store = c.storeFingerprint(ctx)
		if err := ctx.Err(); err != nil {
			return domain.AgentReadinessSnapshot{}, err
		}
		c.mu.Lock()
		if version == entry.authVersion && generation == entry.retryGeneration && previous == entry.knownInputs {
			break
		}
	}
	if trackAuth {
		envChanged := recordAuthFingerprint(&entry.knownInputs.environment, inputs.environment)
		configChanged := recordAuthFingerprint(&entry.knownInputs.config, inputs.config)
		storeChanged := !entry.preparingAuth && recordAuthFingerprint(&entry.knownInputs.store, inputs.store)
		if (envChanged || configChanged || storeChanged) &&
			(entry.checking&readinessInvalidateAuthentication != 0 || entry.snapshot.Authentication.AttemptedAt != nil) {
			entry.invalidate(readinessInvalidateAuthentication)
			entry.changedVersion = entry.authVersion
		}
	}
	needed := c.neededChecksLocked(entry, purpose) & requested
	auth := entry.snapshot.Authentication
	if passive && inputs.matches(entry.observedInputs) &&
		entry.invalidated == 0 && auth.CheckedAt != nil &&
		(auth.ReasonCode == domain.AgentReadinessReasonAuthorized || auth.ReasonCode == domain.AgentReadinessReasonAuthNoConnections) &&
		auth.Freshness == domain.AgentReadinessFresh && c.now().Sub(*auth.CheckedAt) < opencodeV2DisplayAuthTTL {
		needed &^= readinessInvalidateAuthentication
	}
	joiningAuth := trackAuth && entry.checking&readinessInvalidateAuthentication != 0
	verificationDone := trackAuth && requested&readinessRecheckAuthentication != 0 && entry.attemptVersion == entry.authVersion
	if !joiningAuth && (needed == 0 || verificationDone) {
		snapshot := c.snapshotLocked(entry, purpose)
		c.mu.Unlock()
		c.logDecision(id, purpose, "cache_hit", 0, snapshot, "", time.Time{})
		return snapshot, nil
	}
	if !joiningAuth && purpose == domain.AgentReadinessPurposeDisplay && !entry.nextRetryAt.IsZero() && c.now().Before(entry.nextRetryAt) {
		snapshot := c.snapshotLocked(entry, purpose)
		nextRetry := entry.nextRetryAt
		c.mu.Unlock()
		c.logDecision(id, purpose, "retry_delayed", 0, snapshot, readinessFailureCategory(snapshot), nextRetry)
		return snapshot, nil
	}
	key := readinessCallKey{id: id, presenceOnly: presenceOnly}
	if call := c.calls[key]; call != nil {
		joinedAt := c.now()
		joinedChecks := call.checks
		joinedInstallVersion := call.installVersion
		joinedAuthVersion := call.authVersion
		wantedInstallVersion := entry.installVersion
		wantedAuthVersion := entry.authVersion
		c.mu.Unlock()
		select {
		case <-call.done:
			c.mu.Lock()
			entry = c.entries[id]
			snapshot := c.snapshotLocked(entry, purpose)
			nextRetry := entry.nextRetryAt
			remaining := c.neededChecksLocked(entry, purpose) & requested
			c.mu.Unlock()
			c.logDecision(id, purpose, "join", c.now().Sub(joinedAt), snapshot, readinessFailureCategory(snapshot), nextRetry)
			installMissed := remaining&readinessInvalidateInstallation != 0 && (joinedChecks&readinessInvalidateInstallation == 0 || joinedInstallVersion < wantedInstallVersion)
			authMissed := remaining&readinessInvalidateAuthentication != 0 && (joinedChecks&readinessInvalidateAuthentication == 0 || joinedAuthVersion < wantedAuthVersion)
			if installMissed || authMissed {
				return c.ensureOne(ctx, id, purpose, requested, presenceOnly, passive)
			}
			return snapshot, nil
		case <-ctx.Done():
			return domain.AgentReadinessSnapshot{}, ctx.Err()
		}
	}
	if presenceOnly {
		if call := c.calls[readinessCallKey{id: id}]; call != nil {
			snapshot := c.snapshotLocked(entry, purpose)
			// A prior installed state is not proof while an execution-enabled
			// refresh is still replacing it. Presence callers must not inherit
			// that in-flight call or report the stale state as installed.
			snapshot.Installation.State = domain.AgentInstallationUnknown
			snapshot.EffectiveReadiness = domain.EffectiveAgentReadiness(snapshot.Installation.State, snapshot.Authentication.State)
			c.mu.Unlock()
			c.logDecision(id, purpose, "presence_in_flight_execution", 0, snapshot, "", time.Time{})
			return snapshot, nil
		}
	} else if call := c.calls[readinessCallKey{id: id, presenceOnly: true}]; call != nil {
		// Presence and identity checks have different guarantees. Let a normal
		// caller wait for the process-free pass to finish, then retry so an
		// identity-pending result cannot satisfy the normal check from cache.
		c.mu.Unlock()
		select {
		case <-call.done:
			return c.ensureOne(ctx, id, purpose, requested, false, passive)
		case <-ctx.Done():
			return domain.AgentReadinessSnapshot{}, ctx.Err()
		}
	}
	if !presenceOnly && requested&readinessInvalidateAuthentication != 0 && needed&readinessInvalidateInstallation != 0 &&
		entry.snapshot.Installation.State != domain.AgentInstallationInstalled {
		needed |= readinessInvalidateAuthentication
	}
	call := &readinessCall{
		key:            key,
		done:           make(chan struct{}),
		checks:         needed | (requested & readinessRecheckAuthentication),
		installVersion: entry.installVersion,
		authVersion:    entry.authVersion,
	}
	c.calls[key] = call
	if trackAuth && needed&readinessInvalidateAuthentication != 0 {
		entry.preparingAuth = true
		call.inputs = inputs
	}
	entry.checking = needed
	started := c.now()
	c.mu.Unlock()
	go c.runCheck(id, purpose, needed, presenceOnly, call, started)

	select {
	case <-call.done:
		c.mu.Lock()
		snapshot := c.snapshotLocked(c.entries[id], purpose)
		c.mu.Unlock()
		return snapshot, nil
	case <-ctx.Done():
		return domain.AgentReadinessSnapshot{}, ctx.Err()
	}
}

func readinessFailureCategory(snapshot domain.AgentReadinessSnapshot) string {
	if isReadinessFailureCode(snapshot.Installation.ReasonCode) {
		return snapshot.Installation.ReasonCode
	}
	if isReadinessFailureCode(snapshot.Authentication.ReasonCode) {
		return snapshot.Authentication.ReasonCode
	}
	return ""
}

// reportAuthenticationFailure counts a check that could not finish, or a
// signed-in CLI whose provider rejected the login. Signed out is not a failure,
// and callers skip a check the daemon's shutdown cancelled.
func reportAuthenticationFailure(harness domain.AgentHarness, auth domain.AgentAuthenticationObservation, failed bool) {
	if failed {
		failuretelemetry.Check(harness, "auth", auth.ReasonCode)
		return
	}
	for _, step := range auth.Diagnostics {
		if step.Code == "native_login_rejected" {
			failuretelemetry.Check(harness, "auth", step.Code)
			return
		}
	}
}

func isReadinessFailureCode(code string) bool {
	switch code {
	case domain.AgentReadinessReasonInstallCheckTimeout,
		domain.AgentReadinessReasonInstallCheckFailed,
		domain.AgentReadinessReasonAuthCheckInconclusive,
		domain.AgentReadinessReasonAuthCheckTimeout,
		domain.AgentReadinessReasonAuthCheckFailed:
		return true
	default:
		return false
	}
}

func (c *readinessCoordinator) runCheck(id string, purpose domain.AgentReadinessPurpose, needed readinessInvalidation, presenceOnly bool, call *readinessCall, started time.Time) {
	item, ok := c.freshAgent(id)
	openCodeV2 := id == string(domain.HarnessOpenCodeV2)
	install := domain.AgentInstallationObservation{}
	auth := domain.AgentAuthenticationObservation{}
	installFailed := false
	installAssumed := false
	versionRejected := false
	authFailed := false
	if !ok {
		now := c.now()
		install = failedInstallation(now, domain.AgentReadinessReasonInstallCheckFailed, "Installation check failed.")
		installFailed = true
	} else {
		if needed&readinessInvalidateInstallation != 0 {
			install, versionRejected, installFailed = c.checkInstallation(item, presenceOnly)
			_, resolvesPresence := item.Agent.(ports.AgentBinaryPresenceResolver)
			installAssumed = presenceOnly && resolvesPresence
			if installFailed && c.ctx.Err() == nil {
				failuretelemetry.Check(item.Harness, "install", install.ReasonCode)
			}
		}
		if !installFailed {
			state := install.State
			if needed&readinessInvalidateInstallation == 0 {
				c.mu.Lock()
				state = c.entries[id].snapshot.Installation.State
				installAssumed = c.entries[id].installAssumed
				c.mu.Unlock()
			}
			switch state {
			case domain.AgentInstallationInstalled:
				if needed&readinessInvalidateAuthentication != 0 {
					auth, authFailed = c.checkAuthentication(item, purpose)
					if auth.ReasonCode == domain.AgentReadinessReasonAuthCheckFailed && installAssumed {
						install, versionRejected, installFailed = c.checkInstallation(item, false)
						installAssumed = installFailed
						needed |= readinessInvalidateInstallation
						if install.State == domain.AgentInstallationNotInstalled {
							auth, authFailed = skippedAuthentication(c.now()), false
						}
					}
					if c.ctx.Err() == nil {
						if installFailed {
							failuretelemetry.Check(item.Harness, "install", install.ReasonCode)
						} else {
							reportAuthenticationFailure(item.Harness, auth, authFailed)
						}
					}
				}
			case domain.AgentInstallationNotInstalled:
				auth = skippedAuthentication(c.now())
			case domain.AgentInstallationUnknown:
				auth = inconclusiveAuthentication(c.now())
			}
		}
	}

	recovered := false
	c.mu.Lock()
	entry := c.entries[id]
	if needed&readinessInvalidateInstallation != 0 {
		if installFailed {
			preserveInstallationFailure(&entry.snapshot.Installation, install)
			if installAssumed {
				entry.invalidated |= readinessInvalidateInstallation
			}
		} else if entry.versionRejected && installAssumed && install.State == domain.AgentInstallationInstalled {
			entry.invalidated |= readinessInvalidateInstallation
		} else {
			entry.snapshot.Installation = install
			entry.installAssumed = installAssumed
			entry.versionRejected = versionRejected
			if entry.installVersion == call.installVersion &&
				(!presenceOnly || install.ReasonCode != domain.AgentReadinessReasonInstallIdentityPending) {
				entry.invalidated &^= readinessInvalidateInstallation
			}
		}
	}
	// Removing a key cannot sign an agent in, so a known sign-out still holds.
	signInRemoved := entry.credentialRemoved && entry.snapshot.Authentication.State != domain.AgentAuthenticationUnauthorized
	if installFailed {
		if signInRemoved {
			entry.snapshot.Authentication = inconclusiveAuthentication(c.now())
		}
		entry.snapshot.Authentication.Freshness = domain.AgentReadinessStale
	} else if openCodeV2 && entry.authVersion != call.authVersion {
		authFailed = false
	} else if auth.ReasonCode != "" {
		if authFailed {
			if openCodeV2 {
				entry.invalidated |= readinessInvalidateAuthentication
			}
			if !signInRemoved && (!openCodeV2 || call.inputs.matches(entry.observedInputs)) {
				preserveAuthenticationFailure(&entry.snapshot.Authentication, auth)
			} else {
				entry.snapshot.Authentication = auth
			}
		} else {
			recovered = entry.snapshot.Authentication.State == domain.AgentAuthenticationUnauthorized &&
				(auth.State == domain.AgentAuthenticationAuthorized || auth.State == domain.AgentAuthenticationConfigured)
			entry.snapshot.Authentication = auth
			entry.observedInputs = call.inputs
			if entry.authVersion == call.authVersion {
				entry.invalidated &^= readinessInvalidateAuthentication
			}
		}
		if entry.authVersion == call.authVersion {
			entry.credentialRemoved = false
		}
	}
	if openCodeV2 && call.checks&readinessInvalidateAuthentication != 0 && call.authVersion == entry.authVersion {
		entry.attemptVersion = call.authVersion
	}
	entry.checking = 0
	entry.preparingAuth = false
	failureCode := ""
	if installFailed || authFailed {
		var failures int
		if openCodeV2 && authFailed {
			entry.failures = 0
			entry.authFailures++
			failures = entry.authFailures
		} else {
			entry.failures++
			failures = entry.failures
		}
		delay := c.retryDelays[min(failures-1, len(c.retryDelays)-1)]
		entry.nextRetryAt = c.now().Add(delay)
		entry.retryGeneration++
		generation := entry.retryGeneration
		if installFailed {
			failureCode = entry.snapshot.Installation.ReasonCode
		} else {
			failureCode = entry.snapshot.Authentication.ReasonCode
		}
		if !authFailed || !openCodeV2 || failures <= len(c.retryDelays) {
			go c.scheduleRetry(id, generation, delay)
		}
	} else {
		entry.failures = 0
		if auth.ReasonCode != "" {
			entry.authFailures = 0
		}
		entry.nextRetryAt = time.Time{}
		entry.retryGeneration++
	}
	snapshot := c.snapshotLocked(entry, purpose)
	nextRetry := entry.nextRetryAt
	duration := c.now().Sub(started)
	delete(c.calls, call.key)
	close(call.done)
	c.mu.Unlock()
	c.logDecision(id, purpose, "new_check", duration, snapshot, failureCode, nextRetry)
	if recovered && c.onAuthRecovered != nil {
		go c.onAuthRecovered(id)
	}
}

func (c *readinessCoordinator) checkInstallation(item agentregistry.HarnessAgent, presenceOnly bool) (observation domain.AgentInstallationObservation, versionRejected, failed bool) {
	attempted := c.now()
	timeout := c.installTimeout
	if timeout == defaultInstallCheckTimeout {
		switch item.Harness {
		case domain.HarnessOpenCode, domain.HarnessOpenCodeV2:
			timeout = opencodeInstallCheckTimeout
		case domain.HarnessGemini:
			timeout = geminiInstallCheckTimeout
		case domain.HarnessHermes:
			timeout = hermesInstallCheckTimeout
		}
	}
	ctx, cancel := context.WithTimeout(c.ctx, timeout)
	defer cancel()
	var path string
	var err error
	if resolver, ok := item.Agent.(ports.AgentBinaryPresenceResolver); presenceOnly && ok {
		path, err = resolver.ResolveBinaryPresence(ctx)
	} else if resolver, ok := item.Agent.(ports.AgentBinaryResolver); ok {
		path, err = resolver.ResolveBinary(ctx)
	} else {
		return successfulInstallation(attempted, domain.AgentInstallationUnknown, domain.AgentReadinessReasonInstallCheckUnsupported, "Installation checks are not supported for this harness."), false, false
	}
	if errors.Is(err, ports.ErrAgentBinaryIdentityUnknown) {
		return successfulInstallation(attempted, domain.AgentInstallationUnknown, domain.AgentReadinessReasonInstallIdentityPending, item.Manifest.Name+" is present but its identity has not been confirmed."), false, false
	}
	if err == nil && path != "" {
		if item.Harness.BuiltInOn(runtime.GOOS) {
			return successfulInstallation(attempted, domain.AgentInstallationInstalled, domain.AgentReadinessReasonInstalled, item.Manifest.Name+" is built into Orchestrator."), false, false
		}
		return successfulInstallation(attempted, domain.AgentInstallationInstalled, domain.AgentReadinessReasonInstalled, item.Manifest.Name+" is installed."), false, false
	}
	if errors.Is(err, ports.ErrAgentBinaryNotFound) {
		return successfulInstallation(attempted, domain.AgentInstallationNotInstalled, domain.AgentReadinessReasonNotInstalled, item.Manifest.Name+" is not installed."), false, false
	}
	var incompatibleVersion *opencode.IncompatibleVersionError
	if errors.As(err, &incompatibleVersion) {
		message := item.Manifest.Name + " is not installed."
		if replaced := incompatibleVersion.ReplacedOpenCode1Message(); replaced != "" {
			message = replaced
		}
		return successfulInstallation(attempted, domain.AgentInstallationNotInstalled, domain.AgentReadinessReasonNotInstalled, message), false, false
	}
	var unsupportedVersion *ports.AgentVersionUnsupportedError
	if errors.As(err, &unsupportedVersion) {
		message := fmt.Sprintf("%s %s is too old. Orchestrator needs version %s or newer.", item.Manifest.Name, unsupportedVersion.Installed, unsupportedVersion.Minimum)
		return successfulInstallation(attempted, domain.AgentInstallationNotInstalled, domain.AgentReadinessReasonNotInstalled, message), true, false
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return failedInstallation(attempted, domain.AgentReadinessReasonInstallCheckTimeout, "Installation check timed out."), false, true
	}
	return failedInstallation(attempted, domain.AgentReadinessReasonInstallCheckFailed, "Installation check failed."), false, true
}

func (c *readinessCoordinator) checkAuthentication(item agentregistry.HarnessAgent, purpose domain.AgentReadinessPurpose) (observation domain.AgentAuthenticationObservation, failed bool) {
	var diagnostics []domain.AgentAuthDiagnostic
	evidenceCtx, evidence := ports.WithAuthEvidence(c.ctx)
	if c.dataDir != "" {
		// AO exports every saved provider key to itself; the probe sees only
		// what this harness's sessions receive, so status and sessions agree.
		evidenceCtx = ports.WithAuthEnvironment(evidenceCtx, providerkeys.Withheld(c.dataDir, string(item.Harness)))
	}
	defer func() {
		if item.Harness == domain.HarnessOpenCodeV2 && !failed && observation.CheckedAt != nil {
			observation.CheckedAt = timePtr(c.now())
		}
		observation.Diagnostics = append(observation.Diagnostics, diagnostics...)
		observation.Diagnostics = append(observation.Diagnostics, evidence.Diagnostics()...)
		if source := evidence.Identity().Sanitized(); source != nil && source.Source != "" {
			step := domain.NewAgentAuthDiagnostic("selected_credential", "credential_present")
			step.Source, step.Provider = source.Source, source.Provider
			observation.Diagnostics = append(observation.Diagnostics, step)
		}
		completeAuthenticationDiagnostics(&observation)
	}()
	attempted := c.now()
	if c.authenticationCheck != nil {
		ctx, cancel := context.WithTimeout(evidenceCtx, c.authTimeout)
		observation, handled := c.authenticationCheck(ctx, string(item.Harness), purpose)
		cancel()
		if handled {
			failed := isReadinessFailureCode(observation.ReasonCode)
			return observation, failed
		}
	}
	checker, ok := item.Agent.(ports.AgentAuthChecker)
	if !ok {
		return successfulAuthentication(attempted, domain.AgentAuthenticationUnknown, domain.AgentReadinessReasonAuthCheckUnsupported, "Authentication checks are not supported for this harness."), false
	}
	timeout := c.authTimeout
	if timeout == defaultAuthCheckTimeout {
		switch item.Harness {
		case domain.HarnessOpenCodeV2:
			// First-use migration needs its own budget; the adapter bounds its auth CLI separately.
			timeout = opencodeV2MigrationTimeout
		case domain.HarnessHermes:
			timeout = hermesAuthCheckTimeout
		case domain.HarnessDockerAgent:
			// `docker-agent doctor` (15s) then the provider key check (10s).
			timeout = dockerAgentAuthCheckTimeout
		case domain.HarnessMiMoCode:
			// Allow separate credential detection (40s) and verification (20s) budgets.
			timeout = 60 * time.Second
		case domain.HarnessMiniMaxCode:
			// `mcode provider list` has its own 20-second budget after the
			// binary is resolved and its version probed.
			timeout = 40 * time.Second
		}
	}
	ctx, cancel := context.WithTimeout(evidenceCtx, timeout)
	defer cancel()
	var status ports.AgentAuthStatus
	var account domain.AgentAccountIdentity
	var err error
	plugin, usesStore := checker.(*opencodev2.Plugin)
	if item.Harness == domain.HarnessOpenCodeV2 && !usesStore {
		c.mu.Lock()
		c.entries[string(item.Harness)].preparingAuth = false
		c.mu.Unlock()
	}
	if usesStore {
		c.mu.Lock()
		entry := c.entries[string(item.Harness)]
		call := c.calls[readinessCallKey{id: string(item.Harness)}]
		c.mu.Unlock()
		status, err = plugin.AuthStatusWithStore(ctx, func() {
			store := c.storeFingerprint(ctx)
			c.mu.Lock()
			if call != nil && entry.authVersion == call.authVersion {
				call.inputs.store = store
				if recordAuthFingerprint(&entry.knownInputs.store, store) {
					entry.snapshot.Authentication = uncheckedAuthentication()
				}
			}
			entry.preparingAuth = false
			c.mu.Unlock()
		})
	} else if runtimeChecker, ok := item.Agent.(ports.AgentRuntimeAuthChecker); ok && c.dataDir != "" {
		// Verify the credential local session launch will use, including a
		// login AO saved itself (Claude's setup token).
		status, account, diagnostics, err = runtimeChecker.AuthStatusForRuntime(ctx, c.dataDir)
	} else if authChecker, ok := item.Agent.(ports.AgentAuthDiagnosticsChecker); ok {
		status, account, diagnostics, err = authChecker.AuthStatusWithDiagnostics(ctx)
	} else {
		status, err = checker.AuthStatus(ctx)
	}
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return failedAuthentication(attempted, domain.AgentReadinessReasonAuthCheckTimeout, "Authentication check timed out."), true
		}
		return failedAuthentication(attempted, domain.AgentReadinessReasonAuthCheckFailed, "Authentication check failed."), true
	}
	// What the adapter reported about the account, completed by the evidence
	// it recorded for the decision (an environment variable, file or command).
	account = account.Merge(evidence.Identity())
	switch status {
	case ports.AgentAuthStatusAuthorized:
		observation := successfulAuthentication(attempted, domain.AgentAuthenticationAuthorized, domain.AgentReadinessReasonAuthorized, item.Manifest.Name+" appears signed in.")
		observation.Account = account.Sanitized()
		return observation, false
	case ports.AgentAuthStatusUnauthorized:
		return successfulAuthentication(attempted, domain.AgentAuthenticationUnauthorized, domain.AgentReadinessReasonUnauthorized, item.Manifest.Name+" needs authentication."), false
	case ports.AgentAuthStatusConfigured:
		// A definite observation — a credential exists — but not a verified
		// one. It is recorded as a success so the coordinator does not retry
		// it as a failure, and it derives to unknown readiness, not ready.
		reason := item.Manifest.Name + " has credentials configured, but Orchestrator could not verify them."
		if slices.ContainsFunc(diagnostics, func(d domain.AgentAuthDiagnostic) bool { return d.Code == "token_renewal_pending" }) {
			reason = item.Manifest.Name + " is signed in; its access token renews the next time it runs."
		}
		observation := successfulAuthentication(attempted, domain.AgentAuthenticationConfigured, domain.AgentReadinessReasonAuthConfigured, reason)
		observation.Account = account.Sanitized()
		return observation, false
	default:
		if item.Harness == domain.HarnessOpenCodeV2 && status == ports.AgentAuthStatusUnknown {
			return successfulAuthentication(attempted, domain.AgentAuthenticationUnknown, domain.AgentReadinessReasonAuthNoConnections, "OpenCode 2 reported no connections."), false
		}
		return failedAuthentication(attempted, domain.AgentReadinessReasonAuthCheckInconclusive, "Authentication check was inconclusive."), true
	}
}

func (c *readinessCoordinator) Invalidate(agentID string, invalidation readinessInvalidation) {
	c.invalidate(c.ctx, agentID, invalidation)
}

func (c *readinessCoordinator) invalidate(ctx context.Context, agentID string, invalidation readinessInvalidation) {
	c.mu.Lock()
	entry := c.entries[agentID]
	if entry == nil {
		c.mu.Unlock()
		return
	}
	if agentID == string(domain.HarnessOpenCodeV2) && (invalidation == readinessRecheckAuthentication || invalidation == readinessInvalidateAll) {
		call := c.calls[readinessCallKey{id: agentID}]
		if call != nil && call.authVersion == entry.authVersion && call.checks&readinessInvalidateAuthentication != 0 {
			share := entry.preparingAuth || (invalidation == readinessRecheckAuthentication && call.checks&readinessRecheckAuthentication != 0)
			if invalidation == readinessInvalidateAll {
				entry.invalidate(readinessInvalidateInstallation)
				invalidation = readinessRecheckAuthentication
			}
			c.mu.Unlock()
			if share {
				return
			}
			select {
			case <-ctx.Done():
				return
			case <-call.done:
			}
			c.mu.Lock()
			if entry.authVersion != call.authVersion || ctx.Err() != nil {
				c.mu.Unlock()
				return
			}
		}
	}
	entry.invalidate(invalidation)
	c.mu.Unlock()
}

// CredentialRemoved makes every agent prove its sign-in again: any adapter may
// read any provider variable, not only the ones its sign-in panel offers.
func (c *readinessCoordinator) CredentialRemoved() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, entry := range c.entries {
		mode := readinessInvalidateAuthentication
		if entry.snapshot.Authentication.State == domain.AgentAuthenticationUnauthorized {
			mode = readinessRecheckAuthentication
		}
		entry.invalidate(mode)
		entry.credentialRemoved = true
	}
}

func recordAuthFingerprint(previous *string, sample string) bool {
	if sample == "" {
		return false
	}
	changed := *previous != "" && *previous != sample
	*previous = sample
	return changed
}

func (entry *readinessEntry) invalidate(invalidation readinessInvalidation) {
	resetAuth := invalidation == readinessInvalidateAuthentication
	if invalidation == readinessRecheckAuthentication {
		invalidation = readinessInvalidateAuthentication
	}
	entry.invalidated |= invalidation
	if invalidation&readinessInvalidateInstallation != 0 {
		entry.installVersion++
		entry.snapshot.Installation.Freshness = domain.AgentReadinessStale
	}
	if invalidation&readinessInvalidateAuthentication != 0 {
		entry.authVersion++
		if entry.snapshot.ID == string(domain.HarnessOpenCodeV2) {
			entry.authFailures = 0
			if resetAuth {
				entry.snapshot.Authentication = uncheckedAuthentication()
			}
		}
		entry.snapshot.Authentication.Freshness = domain.AgentReadinessStale
	}
	entry.nextRetryAt = time.Time{}
}

func (c *readinessCoordinator) Warm() <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		// Warm installation through the process-free capability first. Goose's
		// normal resolver validates identity by running --help, so startup must
		// not accidentally turn this background cache fill into an execution
		// probe. Adapters without a presence capability retain their existing
		// installation check behavior.
		_, _ = c.ensureMode(c.ctx, nil, domain.AgentReadinessPurposeDisplay, readinessInvalidateInstallation, true)
		// Preserve the warm authentication pass without asking adapters to
		// resolve installation again. An identity-pending installation yields an
		// inconclusive auth observation until an explicit normal refresh.
		_, _ = c.ensureMode(c.ctx, nil, domain.AgentReadinessPurposeDisplay, readinessInvalidateAuthentication, false)
	}()
	return done
}

func (c *readinessCoordinator) normalizeIDs(ids []string) ([]string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(ids) == 0 {
		return c.sortedIDsLocked(), nil
	}
	seen := make(map[string]struct{}, len(ids))
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if _, ok := c.entries[id]; !ok {
			return nil, unsupportedAgentError{id: id}
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	sort.Strings(out)
	return out, nil
}

func (c *readinessCoordinator) sortedIDsLocked() []string {
	ids := make([]string, 0, len(c.entries))
	for id := range c.entries {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func (c *readinessCoordinator) neededChecksLocked(entry *readinessEntry, purpose domain.AgentReadinessPurpose) readinessInvalidation {
	ttl := c.displayTTL
	if purpose == domain.AgentReadinessPurposeLaunch {
		ttl = c.launchTTL
	}
	now := c.now()
	needed := entry.invalidated
	if entry.snapshot.Installation.CheckedAt == nil || now.Sub(*entry.snapshot.Installation.CheckedAt) >= ttl {
		needed |= readinessInvalidateInstallation
	}
	if entry.snapshot.Authentication.CheckedAt == nil || now.Sub(*entry.snapshot.Authentication.CheckedAt) >= ttl {
		needed |= readinessInvalidateAuthentication
	}
	return needed
}

func (c *readinessCoordinator) snapshotLocked(entry *readinessEntry, purpose domain.AgentReadinessPurpose) domain.AgentReadinessSnapshot {
	snapshot := entry.snapshot
	needed := c.neededChecksLocked(entry, purpose)
	if needed&readinessInvalidateInstallation != 0 {
		snapshot.Installation.Freshness = domain.AgentReadinessStale
	}
	if needed&readinessInvalidateAuthentication != 0 {
		snapshot.Authentication.Freshness = domain.AgentReadinessStale
	}
	if entry.checking&readinessInvalidateInstallation != 0 {
		snapshot.Installation.Freshness = domain.AgentReadinessChecking
		snapshot.Installation.ReasonCode = domain.AgentReadinessReasonChecking
		snapshot.Installation.Reason = "Installation is being checked."
	}
	if entry.checking&readinessInvalidateAuthentication != 0 {
		snapshot.Authentication.Freshness = domain.AgentReadinessChecking
		snapshot.Authentication.ReasonCode = domain.AgentReadinessReasonChecking
		snapshot.Authentication.Reason = "Authentication is being checked."
	}
	snapshot.EffectiveReadiness = domain.EffectiveAgentReadiness(snapshot.Installation.State, snapshot.Authentication.State)
	return snapshot
}

func (c *readinessCoordinator) freshAgent(id string) (agentregistry.HarnessAgent, bool) {
	for _, item := range c.factory() {
		if string(item.Harness) == id {
			return item, true
		}
	}
	return agentregistry.HarnessAgent{}, false
}

func (c *readinessCoordinator) scheduleRetry(id string, generation uint64, delay time.Duration) {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-c.ctx.Done():
		return
	}
	c.mu.Lock()
	entry := c.entries[id]
	valid := entry != nil && entry.retryGeneration == generation && !entry.nextRetryAt.IsZero()
	if valid {
		entry.nextRetryAt = time.Time{}
	}
	c.mu.Unlock()
	if valid {
		_, _ = c.Ensure(c.ctx, []string{id}, domain.AgentReadinessPurposeDisplay)
	}
}

func (c *readinessCoordinator) logDecision(id string, purpose domain.AgentReadinessPurpose, decision string, duration time.Duration, snapshot domain.AgentReadinessSnapshot, failureCategory string, nextRetry time.Time) {
	args := []any{
		"harness", id, "purpose", purpose, "decision", decision,
		"duration_ms", duration.Milliseconds(), "outcome", snapshot.EffectiveReadiness,
	}
	if failureCategory != "" {
		args = append(args, "failure_category", failureCategory)
	}
	if !nextRetry.IsZero() {
		args = append(args, "next_retry", nextRetry)
	}
	c.logger.Debug("agent readiness check", args...)
}

func successfulInstallation(at time.Time, state domain.AgentInstallationState, code, reason string) domain.AgentInstallationObservation {
	return domain.AgentInstallationObservation{State: state, Freshness: domain.AgentReadinessFresh, CheckedAt: timePtr(at), AttemptedAt: timePtr(at), ReasonCode: code, Reason: reason}
}

func failedInstallation(at time.Time, code, reason string) domain.AgentInstallationObservation {
	return domain.AgentInstallationObservation{State: domain.AgentInstallationUnknown, Freshness: domain.AgentReadinessStale, AttemptedAt: timePtr(at), ReasonCode: code, Reason: reason}
}

func successfulAuthentication(at time.Time, state domain.AgentAuthenticationState, code, reason string) domain.AgentAuthenticationObservation {
	return domain.AgentAuthenticationObservation{State: state, Freshness: domain.AgentReadinessFresh, CheckedAt: timePtr(at), AttemptedAt: timePtr(at), ReasonCode: code, Reason: reason}
}

func failedAuthentication(at time.Time, code, reason string) domain.AgentAuthenticationObservation {
	return domain.AgentAuthenticationObservation{State: domain.AgentAuthenticationUnknown, Freshness: domain.AgentReadinessStale, AttemptedAt: timePtr(at), ReasonCode: code, Reason: reason}
}

func skippedAuthentication(at time.Time) domain.AgentAuthenticationObservation {
	return successfulAuthentication(at, domain.AgentAuthenticationUnknown, domain.AgentReadinessReasonAuthSkippedNotInstalled, "Authentication was skipped because the harness is not installed.")
}

func inconclusiveAuthentication(at time.Time) domain.AgentAuthenticationObservation {
	return successfulAuthentication(at, domain.AgentAuthenticationUnknown, domain.AgentReadinessReasonAuthCheckInconclusive, "Authentication could not be checked until installation is known.")
}

func preserveInstallationFailure(current *domain.AgentInstallationObservation, failure domain.AgentInstallationObservation) {
	state, checkedAt := current.State, current.CheckedAt
	*current = failure
	current.State = state
	current.CheckedAt = checkedAt
}

func preserveAuthenticationFailure(current *domain.AgentAuthenticationObservation, failure domain.AgentAuthenticationObservation) {
	state, checkedAt := current.State, current.CheckedAt
	*current = failure
	current.State = state
	current.CheckedAt = checkedAt
}

func timePtr(value time.Time) *time.Time {
	copied := value
	return &copied
}
