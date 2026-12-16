package agent

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/modelcatalog"
	agentregistry "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/registry"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// binaryAwareDiscoverer fingerprints the executable and the configuration
// separately, like the real discoverer: a self-updated agent CLI changes only
// the binary part.
type binaryAwareDiscoverer struct {
	*fakeModelDiscoverer
	binaryVersion string
	configVersion string
}

func (d *binaryAwareDiscoverer) CatalogFingerprint(ctx context.Context, request ports.AgentModelDiscoveryRequest) string {
	_ = d.fakeModelDiscoverer.CatalogFingerprint(ctx, request)
	if request.Binary == "" {
		return d.configVersion
	}
	return d.configVersion + "|" + d.binaryVersion
}

func newBinaryAwareService(t *testing.T) (*Service, *fakeModelCache, *binaryAwareDiscoverer) {
	t.Helper()
	cache := &fakeModelCache{}
	discoverer := &binaryAwareDiscoverer{
		fakeModelDiscoverer: successfulModelDiscoverer(),
		binaryVersion:       "cursor-1",
		configVersion:       "signed-in",
	}
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("cursor", "Cursor", nil)}, cache, discoverer)
	if _, err := svc.Models(context.Background(), "cursor", "", true); err != nil {
		t.Fatal(err)
	}
	return svc, cache, discoverer
}

func storedModelIDs(t *testing.T, cache *fakeModelCache) ([]string, ports.CachedAgentModelCatalog) {
	t.Helper()
	record, ok, err := cache.GetAgentModelCatalog(context.Background(), "cursor", "")
	if err != nil || !ok {
		t.Fatalf("stored catalog ok=%v err=%v", ok, err)
	}
	var catalog ports.AgentModelCatalog
	if err := json.Unmarshal([]byte(record.CatalogJSON), &catalog); err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, len(catalog.Models))
	for _, model := range catalog.Models {
		ids = append(ids, model.ID)
	}
	return ids, record
}

func TestFailedUpdateAfterAgentSelfUpdateKeepsSavedModels(t *testing.T) {
	svc, cache, discoverer := newBinaryAwareService(t)

	// The agent CLI updated itself and its model command now fails.
	discoverer.binaryVersion = "cursor-2"
	discoverer.err = errors.New("cursor model discovery timed out after 20s")
	discoverer.catalog.Models = nil

	got, err := svc.RevalidateModels(context.Background(), "cursor", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 1 || got.Models[0].ID != "model-one" || !got.Stale {
		t.Fatalf("catalog = %#v, want the saved models kept and marked stale", got)
	}
	ids, record := storedModelIDs(t, cache)
	if len(ids) != 1 || ids[0] != "model-one" {
		t.Fatalf("stored models = %v, want the saved models kept", ids)
	}
	if record.BinaryVersion != "signed-in|cursor-2" {
		t.Fatalf("stored fingerprint = %q, want the current one so retries follow the normal budget", record.BinaryVersion)
	}
	if record.RetryCount != 1 {
		t.Fatalf("retry count = %d, want one retry spent", record.RetryCount)
	}
	// A transient failure of an automatic update after a self-update is not
	// shown beside the still-valid models.
	if got.Warning != "" || got.RefreshError != "" || record.RefreshError != "" || record.RefreshState != "error" {
		t.Fatalf("catalog warning=%q refreshError=%q, record state=%q error=%q; want a quiet error state",
			got.Warning, got.RefreshError, record.RefreshState, record.RefreshError)
	}
}

func TestFailedUpdateAfterConfigChangeDropsSavedModels(t *testing.T) {
	svc, cache, discoverer := newBinaryAwareService(t)

	// A credential or configuration change can invalidate provider model IDs,
	// so the saved list must not survive a failed rediscovery.
	discoverer.binaryVersion = "cursor-2"
	discoverer.configVersion = "signed-in-other-account"
	discoverer.err = errors.New("cursor model discovery: exit status 1")
	discoverer.catalog.Models = nil

	got, err := svc.RevalidateModels(context.Background(), "cursor", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 0 {
		t.Fatalf("catalog = %#v, want no models carried over from other credentials", got)
	}
	if ids, _ := storedModelIDs(t, cache); len(ids) != 0 {
		t.Fatalf("stored models = %v, want none carried over from other credentials", ids)
	}
}

// realFingerprintDiscoverer fakes the model command but fingerprints with the
// production discoverer, so the test sees cursor's real (binary-only) inputs.
type realFingerprintDiscoverer struct {
	*fakeModelDiscoverer
}

func (d *realFingerprintDiscoverer) CatalogFingerprint(ctx context.Context, request ports.AgentModelDiscoveryRequest) string {
	return modelcatalog.Discoverer{}.CatalogFingerprint(ctx, request)
}

// executableAgent resolves to a real file, so the production fingerprint can
// stat it.
type executableAgent struct {
	fakeAgent
	path string
}

func (a executableAgent) ResolveBinary(context.Context) (string, error) { return a.path, nil }

func writeExecutable(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil { //nolint:gosec // test executable
		t.Fatal(err)
	}
}

func TestFailedUpdateAfterCursorSelfUpdateKeepsSavedModelsWithRealFingerprint(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "cursor-agent")
	writeExecutable(t, binary, "#!/bin/sh\n# cursor 1\n")
	cache := &fakeModelCache{}
	discoverer := &realFingerprintDiscoverer{fakeModelDiscoverer: successfulModelDiscoverer()}
	svc := newService([]agentregistry.HarnessAgent{{
		Harness:  domain.AgentHarness("cursor"),
		Manifest: adapters.Manifest{ID: "cursor", Name: "Cursor"},
		Agent:    executableAgent{path: binary},
	}}, cache, discoverer)
	if _, err := svc.Models(context.Background(), "cursor", "", true); err != nil {
		t.Fatal(err)
	}
	_, before := storedModelIDs(t, cache)

	// cursor's catalog depends on the executable alone, so its configuration
	// fingerprint is empty; it must still be recorded as present.
	writeExecutable(t, binary, "#!/bin/sh\n# cursor 2, a larger self-updated build\n")
	discoverer.err = errors.New("cursor model discovery timed out after 20s")
	discoverer.catalog.Models = nil

	got, err := svc.RevalidateModels(context.Background(), "cursor", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 1 || got.Models[0].ID != "model-one" || !got.Stale {
		t.Fatalf("catalog = %#v, want the saved models kept and marked stale", got)
	}
	ids, after := storedModelIDs(t, cache)
	if len(ids) != 1 || ids[0] != "model-one" {
		t.Fatalf("stored models = %v, want the saved models kept", ids)
	}
	if after.BinaryVersion == before.BinaryVersion {
		t.Fatal("self-update did not change the stored fingerprint; the test exercised nothing")
	}
}

func TestClaudeCodeNeverReusesModelsAcrossBinaryChanges(t *testing.T) {
	svc := newService(nil, &fakeModelCache{}, successfulModelDiscoverer())
	if _, ok := svc.catalogConfigFingerprint(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "claude-code", Binary: "claude"}); ok {
		t.Fatal("claude-code reads its provider through the binary; a binary-less fingerprint must not be trusted")
	}
	configVersion, ok := svc.catalogConfigFingerprint(context.Background(), ports.AgentModelDiscoveryRequest{AgentID: "claude-code", Binary: "claude"})
	cached := ports.AgentModelCatalog{Metadata: map[string]string{catalogConfigFingerprintKey: configVersion}}
	if onlyBinaryChanged(cached, configVersion, ok) {
		t.Fatal("claude-code catalog treated as binary-only change")
	}
}

func TestPartialDiscoveryRecordsConfigFingerprintForLaterSelfUpdate(t *testing.T) {
	cache := &fakeModelCache{}
	discoverer := &binaryAwareDiscoverer{
		fakeModelDiscoverer: successfulModelDiscoverer(),
		binaryVersion:       "cursor-1",
		configVersion:       "signed-in",
	}
	// The first discovery returns models together with an error (a partial
	// catalog), so it is saved through the failure path.
	discoverer.err = errors.New("cursor model discovery: partial output")
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("cursor", "Cursor", nil)}, cache, discoverer)
	if _, err := svc.Models(context.Background(), "cursor", "", true); err != nil {
		t.Fatal(err)
	}
	if ids, _ := storedModelIDs(t, cache); len(ids) != 1 || ids[0] != "model-one" {
		t.Fatalf("stored models = %v, want the partial catalog saved", ids)
	}

	discoverer.binaryVersion = "cursor-2"
	discoverer.err = errors.New("cursor model discovery timed out after 20s")
	discoverer.catalog.Models = nil
	got, err := svc.RevalidateModels(context.Background(), "cursor", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 1 || got.Models[0].ID != "model-one" {
		t.Fatalf("catalog = %#v, want the partial catalog kept across the self-update", got)
	}
}

// switchingDiscoverer changes the account while a discovery is running, as a
// sign-in or provider switch can during a model command that takes seconds.
type switchingDiscoverer struct {
	*binaryAwareDiscoverer
	duringDiscover func()
}

func (d *switchingDiscoverer) Discover(ctx context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelCatalog, error) {
	catalog, err := d.binaryAwareDiscoverer.Discover(ctx, request)
	if d.duringDiscover != nil {
		d.duringDiscover()
		d.duringDiscover = nil
	}
	return catalog, err
}

func TestConfigChangeDuringDiscoveryNeverPairsModelsWithTheNewAccount(t *testing.T) {
	cache := &fakeModelCache{}
	discoverer := &switchingDiscoverer{binaryAwareDiscoverer: &binaryAwareDiscoverer{
		fakeModelDiscoverer: successfulModelDiscoverer(),
		binaryVersion:       "opencode-1",
		configVersion:       "account-a",
	}}
	// Account A's models are discovered while the user switches to account B.
	discoverer.duringDiscover = func() { discoverer.configVersion = "account-b" }
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("opencode", "OpenCode", nil)}, cache, discoverer)
	if _, err := svc.Models(context.Background(), "opencode", "", true); err != nil {
		t.Fatal(err)
	}

	// Rediscovery under account B fails. Account A's models must not be kept:
	// only the configuration changed, not the binary alone.
	discoverer.err = errors.New("opencode model discovery: exit status 1")
	discoverer.catalog.Models = nil
	got, err := svc.RevalidateModels(context.Background(), "opencode", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 0 {
		t.Fatalf("catalog = %#v, want account A's models dropped under account B", got)
	}
}

func TestPartialRetryAfterColdFailureRecordsConfigFingerprint(t *testing.T) {
	cache := &fakeModelCache{}
	discoverer := &binaryAwareDiscoverer{
		fakeModelDiscoverer: successfulModelDiscoverer(),
		binaryVersion:       "cursor-1",
		configVersion:       "signed-in",
	}
	// A cold discovery fails outright: the empty fallback is saved without the
	// configuration fingerprint.
	discoverer.err = errors.New("cursor model discovery timed out after 20s")
	discoverer.catalog.Models = nil
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("cursor", "Cursor", nil)}, cache, discoverer)
	if _, err := svc.Models(context.Background(), "cursor", "", true); err != nil {
		t.Fatal(err)
	}

	// A retry with the same inputs returns partial models.
	discoverer.err = errors.New("cursor model discovery: partial output")
	discoverer.catalog.Models = []ports.AgentModelInfo{{ID: "model-one", Label: "Model One"}}
	if _, err := svc.Models(context.Background(), "cursor", "", true); err != nil {
		t.Fatal(err)
	}
	if ids, _ := storedModelIDs(t, cache); len(ids) != 1 || ids[0] != "model-one" {
		t.Fatalf("stored models = %v, want the partial catalog saved", ids)
	}

	// The CLI updates itself and discovery fails: the partial models stay.
	discoverer.binaryVersion = "cursor-2"
	discoverer.err = errors.New("cursor model discovery timed out after 20s")
	discoverer.catalog.Models = nil
	got, err := svc.RevalidateModels(context.Background(), "cursor", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 1 || got.Models[0].ID != "model-one" {
		t.Fatalf("catalog = %#v, want the partial catalog kept across the self-update", got)
	}
}

func selfUpdatedFailingCursor(t *testing.T, failure error) (*Service, *binaryAwareDiscoverer) {
	t.Helper()
	svc, _, discoverer := newBinaryAwareService(t)
	discoverer.binaryVersion = "cursor-2"
	discoverer.err = failure
	discoverer.catalog.Models = nil
	return svc, discoverer
}

func TestQuietSelfUpdateFailureStaysQuietOnAutomaticRetries(t *testing.T) {
	svc, discoverer := selfUpdatedFailingCursor(t, errors.New("cursor model discovery timed out after 20s"))
	if _, err := svc.RevalidateModels(context.Background(), "cursor", ""); err != nil {
		t.Fatal(err)
	}
	// The retry runs once its backoff has passed. The adopted fingerprint makes
	// it a same-input failure, which must stay quiet as well.
	svc.now = func() time.Time { return time.Now().Add(time.Hour) }
	calls := discoverer.discoverCalls.Load()
	got, err := svc.RevalidateModels(context.Background(), "cursor", "")
	if err != nil {
		t.Fatal(err)
	}
	if discoverer.discoverCalls.Load() != calls+1 {
		t.Fatal("automatic retry did not run discovery")
	}
	if len(got.Models) != 1 || got.Warning != "" || got.RefreshError != "" {
		t.Fatalf("catalog = %#v, want saved models and no error on the retry", got)
	}
}

func TestExplicitRefreshReportsSelfUpdateFailure(t *testing.T) {
	svc, _ := selfUpdatedFailingCursor(t, errors.New("cursor model discovery timed out after 20s"))
	if _, err := svc.RevalidateModels(context.Background(), "cursor", ""); err != nil {
		t.Fatal(err)
	}
	got, err := svc.Models(context.Background(), "cursor", "", true)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 1 || got.RefreshError == "" {
		t.Fatalf("catalog = %#v, want saved models with the refresh error reported", got)
	}
}

func TestSelfUpdateSignInFailureStillShown(t *testing.T) {
	svc, _ := selfUpdatedFailingCursor(t, ports.ErrAgentModelDiscoveryCredentialExpired)
	got, err := svc.RevalidateModels(context.Background(), "cursor", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Models) != 1 || got.Warning == "" || got.WarningCode == "" {
		t.Fatalf("catalog = %#v, want saved models with the sign-in problem shown", got)
	}
}

// blockingDiscoverer holds discovery open until released, so a test can join
// an explicit refresh to an automatic update that is already running.
type blockingDiscoverer struct {
	*binaryAwareDiscoverer
	started chan struct{}
	release chan struct{}
}

func (d *blockingDiscoverer) Discover(ctx context.Context, request ports.AgentModelDiscoveryRequest) (ports.AgentModelCatalog, error) {
	if d.started != nil {
		close(d.started)
		d.started = nil
		<-d.release
	}
	return d.binaryAwareDiscoverer.Discover(ctx, request)
}

func TestRefreshJoiningARunningSelfUpdateCheckReportsTheFailure(t *testing.T) {
	cache := &fakeModelCache{}
	discoverer := &blockingDiscoverer{binaryAwareDiscoverer: &binaryAwareDiscoverer{
		fakeModelDiscoverer: successfulModelDiscoverer(),
		binaryVersion:       "cursor-1",
		configVersion:       "signed-in",
	}}
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("cursor", "Cursor", nil)}, cache, discoverer)
	if _, err := svc.Models(context.Background(), "cursor", "", true); err != nil {
		t.Fatal(err)
	}

	// The CLI updated itself; an automatic update starts and its discovery
	// hangs until the command times out.
	discoverer.binaryVersion = "cursor-2"
	discoverer.err = errors.New("cursor model discovery timed out after 20s")
	discoverer.catalog.Models = nil
	started := make(chan struct{})
	discoverer.started = started
	discoverer.release = make(chan struct{})
	background := make(chan error, 1)
	go func() {
		_, err := svc.RevalidateModels(context.Background(), "cursor", "")
		background <- err
	}()
	<-started

	// The person presses Refresh while that discovery is running.
	type result struct {
		catalog ports.AgentModelCatalog
		err     error
	}
	refreshed := make(chan result, 1)
	go func() {
		catalog, err := svc.Models(context.Background(), "cursor", "", true)
		refreshed <- result{catalog, err}
	}()
	waitForJoinedRefresh(joinTimeout(t), t, svc)
	close(discoverer.release)

	got := <-refreshed
	if got.err != nil {
		t.Fatal(got.err)
	}
	if err := <-background; err != nil {
		t.Fatal(err)
	}
	if len(got.catalog.Models) != 1 || got.catalog.RefreshError == "" {
		t.Fatalf("catalog = %#v, want saved models with the refresh error reported to the person who pressed Refresh", got.catalog)
	}
}

func TestQuietSelfUpdateFailureIsReportedOnceRetriesAreSpent(t *testing.T) {
	svc, discoverer := selfUpdatedFailingCursor(t, errors.New("cursor model discovery: exit status 1"))
	base := time.Now()
	// The first automatic update, then each retry once its backoff has passed.
	for attempt := 1; attempt <= modelCatalogMaxRetries+1; attempt++ {
		at := base.Add(time.Duration(attempt) * time.Hour)
		svc.now = func() time.Time { return at }
		calls := discoverer.discoverCalls.Load()
		got, err := svc.RevalidateModels(context.Background(), "cursor", "")
		if err != nil {
			t.Fatal(err)
		}
		if discoverer.discoverCalls.Load() != calls+1 {
			t.Fatalf("attempt %d did not run discovery", attempt)
		}
		if len(got.Models) != 1 {
			t.Fatalf("attempt %d: catalog = %#v, want the saved models kept", attempt, got)
		}
		last := attempt == modelCatalogMaxRetries+1
		if last && got.RefreshError == "" {
			t.Fatalf("attempt %d spent the retry budget without reporting the failure: %#v", attempt, got)
		}
		if !last && (got.RefreshError != "" || got.Warning != "") {
			t.Fatalf("attempt %d reported a failure while retries remained: %#v", attempt, got)
		}
	}
}

// pausePoint pauses the next caller once armed. It is locked because retry
// timers from earlier failures can reach it on their own goroutines.
type pausePoint struct {
	mu      sync.Mutex
	paused  chan struct{}
	release chan struct{}
}

// arm pauses the next pass; paused closes when it arrives, release lets it go.
func (p *pausePoint) arm() (paused, release chan struct{}) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.paused, p.release = make(chan struct{}), make(chan struct{})
	return p.paused, p.release
}

func (p *pausePoint) pass() {
	p.mu.Lock()
	paused, release := p.paused, p.release
	p.paused, p.release = nil, nil
	p.mu.Unlock()
	if paused != nil {
		close(paused)
		<-release
	}
}

// savePausingCache pauses the next catalog save once armed. A failed update
// saves after deciding whether to hide its error, so pausing there holds the
// load between that decision and its completion.
type savePausingCache struct {
	*fakeModelCache
	pausePoint
}

func (c *savePausingCache) UpsertAgentModelCatalog(ctx context.Context, record ports.CachedAgentModelCatalog) error {
	c.pass()
	return c.fakeModelCache.UpsertAgentModelCatalog(ctx, record)
}

// waitForJoinedRefresh blocks until an explicit refresh has joined the running
// cursor load, failing the test if ctx ends first.
func waitForJoinedRefresh(ctx context.Context, t *testing.T, svc *Service) {
	t.Helper()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		svc.modelCallMu.Lock()
		call := svc.modelCalls["cursor\x00"]
		joined := false
		if call != nil {
			select {
			case <-call.refresh:
				joined = true
			default:
			}
		}
		svc.modelCallMu.Unlock()
		if joined {
			return
		}
		select {
		case <-ctx.Done():
			t.Fatalf("refresh never joined the running update: %v", ctx.Err())
		case <-ticker.C:
		}
	}
}

// joinTimeout bounds how long a test waits for a refresh to join a load.
func joinTimeout(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func TestRefreshJoiningAfterTheFailureWasHiddenStillReportsIt(t *testing.T) {
	cache := &savePausingCache{fakeModelCache: &fakeModelCache{}}
	discoverer := &binaryAwareDiscoverer{
		fakeModelDiscoverer: successfulModelDiscoverer(),
		binaryVersion:       "cursor-1",
		configVersion:       "signed-in",
	}
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("cursor", "Cursor", nil)}, cache, discoverer)
	if _, err := svc.Models(context.Background(), "cursor", "", true); err != nil {
		t.Fatal(err)
	}

	discoverer.binaryVersion = "cursor-2"
	discoverer.err = errors.New("cursor model discovery timed out after 20s")
	discoverer.catalog.Models = nil
	paused, release := cache.arm()
	background := make(chan ports.AgentModelCatalog, 1)
	go func() {
		catalog, err := svc.RevalidateModels(context.Background(), "cursor", "")
		if err != nil {
			t.Error(err)
		}
		background <- catalog
	}()
	// The automatic update has hidden its failure and is saving it.
	<-paused

	type result struct {
		catalog ports.AgentModelCatalog
		err     error
	}
	refreshed := make(chan result, 1)
	go func() {
		catalog, err := svc.Models(context.Background(), "cursor", "", true)
		refreshed <- result{catalog, err}
	}()
	waitForJoinedRefresh(joinTimeout(t), t, svc)
	close(release)

	// The automatic caller shares the call, so it receives the refresh's result.
	if shared := <-background; shared.RefreshError == "" {
		t.Fatalf("automatic update = %#v, want the joined refresh's reported failure", shared)
	}
	got := <-refreshed
	if got.err != nil {
		t.Fatal(got.err)
	}
	if len(got.catalog.Models) != 1 || got.catalog.RefreshError == "" {
		t.Fatalf("catalog = %#v, want the late refresh to report the failure", got.catalog)
	}
}

// readPausingCache pauses the next catalog read once armed. A load reads the
// cache after fixing its mode, so pausing there lets a refresh join an
// automatic load that will not run discovery.
type readPausingCache struct {
	*fakeModelCache
	pausePoint
}

func (c *readPausingCache) GetAgentModelCatalog(ctx context.Context, agentID, projectID string) (ports.CachedAgentModelCatalog, bool, error) {
	c.pass()
	return c.fakeModelCache.GetAgentModelCatalog(ctx, agentID, projectID)
}

func TestRefreshJoiningAnUpdateInRetryBackoffRunsDiscovery(t *testing.T) {
	cache := &readPausingCache{fakeModelCache: &fakeModelCache{}}
	discoverer := &binaryAwareDiscoverer{
		fakeModelDiscoverer: successfulModelDiscoverer(),
		binaryVersion:       "cursor-1",
		configVersion:       "signed-in",
	}
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("cursor", "Cursor", nil)}, cache, discoverer)
	if _, err := svc.Models(context.Background(), "cursor", "", true); err != nil {
		t.Fatal(err)
	}
	// A quiet failure after a self-update schedules its first retry.
	discoverer.binaryVersion = "cursor-2"
	discoverer.err = errors.New("cursor model discovery timed out after 20s")
	discoverer.catalog.Models = nil
	if _, err := svc.RevalidateModels(context.Background(), "cursor", ""); err != nil {
		t.Fatal(err)
	}

	// An automatic update starts inside that backoff; it will return the saved
	// catalog without running discovery.
	paused, release := cache.arm()
	background := make(chan ports.AgentModelCatalog, 1)
	go func() {
		catalog, err := svc.RevalidateModels(context.Background(), "cursor", "")
		if err != nil {
			t.Error(err)
		}
		background <- catalog
	}()
	<-paused

	type result struct {
		catalog ports.AgentModelCatalog
		err     error
	}
	refreshed := make(chan result, 1)
	go func() {
		catalog, err := svc.Models(context.Background(), "cursor", "", true)
		refreshed <- result{catalog, err}
	}()
	waitForJoinedRefresh(joinTimeout(t), t, svc)
	calls := discoverer.discoverCalls.Load()
	close(release)

	if shared := <-background; shared.RefreshError == "" {
		t.Fatalf("automatic update = %#v, want the joined refresh's reported failure", shared)
	}
	got := <-refreshed
	if got.err != nil {
		t.Fatal(got.err)
	}
	if discoverer.discoverCalls.Load() != calls+1 {
		t.Fatalf("discovery calls = %d, want the refresh to run discovery once", discoverer.discoverCalls.Load()-calls)
	}
	if len(got.catalog.Models) != 1 || got.catalog.RefreshError == "" {
		t.Fatalf("catalog = %#v, want the refresh to report the failure", got.catalog)
	}
}

func TestJoinedRefreshRunsEvenAfterItsWaiterStops(t *testing.T) {
	cache := &savePausingCache{fakeModelCache: &fakeModelCache{}}
	discoverer := &binaryAwareDiscoverer{
		fakeModelDiscoverer: successfulModelDiscoverer(),
		binaryVersion:       "cursor-1",
		configVersion:       "signed-in",
	}
	svc := newService([]agentregistry.HarnessAgent{harnessAgent("cursor", "Cursor", nil)}, cache, discoverer)
	if _, err := svc.Models(context.Background(), "cursor", "", true); err != nil {
		t.Fatal(err)
	}

	discoverer.binaryVersion = "cursor-2"
	discoverer.err = errors.New("cursor model discovery timed out after 20s")
	discoverer.catalog.Models = nil
	paused, release := cache.arm()
	background := make(chan error, 1)
	go func() {
		_, err := svc.RevalidateModels(context.Background(), "cursor", "")
		background <- err
	}()
	// The automatic update hid its failure and is saving it.
	<-paused

	// A Refresh joins, then its waiter stops (an HTTP deadline) before the
	// automatic update finishes saving.
	waiterCtx, stopWaiting := context.WithCancel(context.Background())
	waiter := make(chan error, 1)
	go func() {
		_, err := svc.Models(waiterCtx, "cursor", "", true)
		waiter <- err
	}()
	waitForJoinedRefresh(joinTimeout(t), t, svc)
	stopWaiting()
	if err := <-waiter; !errors.Is(err, context.Canceled) {
		t.Fatalf("waiter error = %v, want it to stop waiting", err)
	}
	calls := discoverer.discoverCalls.Load()
	close(release)
	if err := <-background; err != nil {
		t.Fatal(err)
	}

	// The refresh still ran and saved its failure for pollers to read.
	if discoverer.discoverCalls.Load() != calls+1 {
		t.Fatalf("discovery calls = %d, want the joined refresh to run once", discoverer.discoverCalls.Load()-calls)
	}
	_, record := storedModelIDs(t, cache.fakeModelCache)
	if record.RefreshError == "" {
		t.Fatalf("stored record = %#v, want the refresh's failure saved", record)
	}
}
