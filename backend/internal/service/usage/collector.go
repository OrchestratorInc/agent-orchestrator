package usage

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/google/uuid"
	"github.com/klauspost/compress/zstd"
	"golang.org/x/sync/semaphore"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/pricing"
)

const (
	maxUsageMetadataBytes          = 256
	maxUsagePathBytes              = 4096
	maxCodexSessionMeta            = 1 << 20
	maxCodexChildIDs               = 4096
	defaultCodexLogicalSourceLimit = 4096
	defaultDiscoveryLimit          = 64
	// finalizingDiscoveryGrace is how long a finalizing binding keeps looking for
	// a transcript that was never found. An agent writes its transcript as it
	// runs, so one still missing an hour after the session stopped has been
	// deleted or was never written. Until the binding settles, every reconcile
	// pass globs the provider's whole transcript tree for it, and the pipeline
	// keeps retrying discovery every 30 seconds.
	finalizingDiscoveryGrace = time.Hour
	// discoveryMissTTL is how long a transcript tree search that found nothing
	// is trusted. Each search lists every provider project directory, so it
	// outlasts the reconcile interval; a hook always searches again.
	discoveryMissTTL = 10 * time.Minute
)

var nativeUsageIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// ErrUsageSessionNotFound reports that hook metadata targeted no durable AO session.
var ErrUsageSessionNotFound = errors.New("usage session not found")

// ErrDisposableRetentionFailed reports that a regular hook could not durably revoke cleanup before queue admission.
var ErrDisposableRetentionFailed = errors.New("usage disposable retention failed")

type validatedSourceArtifact struct {
	path     string
	identity string
	size     int64
}

// HookSignal is the usage-specific metadata carried by an AO agent hook.
type HookSignal struct {
	Harness                domain.AgentHarness
	ProviderHint           string
	Event                  string
	LaunchID               string
	NativeSessionID        string
	ModelID                string
	TranscriptPath         string
	SubagentID             string
	SubagentTranscriptPath string
}

// SourceRoots are the provider-owned directories from which AO may read usage
// transcripts.
type SourceRoots struct {
	ClaudeProjects      string
	CodexSessions       string
	CodexArchived       string
	KimiHome            string
	PiSessions          string
	PiAgentSessions     string
	QwenUsage           string
	OMPSessions         string
	KimchiSessions      string
	PrimeAgentSessions  string
	GooseSessions       string
	OpenCodeData        string
	KiloData            string
	GrokSessions        string
	DeepSeekSessions    string
	AgyCLIConversations string
	AgyACPConversations string
}

// DefaultSourceRoots resolves provider-owned transcript directories. dataDir
// is AO's already-resolved durable data directory.
func DefaultSourceRoots(ctx context.Context, dataDir string) (SourceRoots, error) {
	if err := ctx.Err(); err != nil {
		return SourceRoots{}, err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return SourceRoots{}, errors.Errorf("resolve home directory: %w", err)
	}
	codexHome := strings.TrimSpace(os.Getenv("CODEX_HOME"))
	if codexHome == "" {
		codexHome = filepath.Join(home, ".codex")
	}
	// Like the CLI and the accounts' shared history, a custom config folder
	// moves Claude's transcripts.
	claudeHome := strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR"))
	if claudeHome == "" {
		claudeHome = filepath.Join(home, ".claude")
	}
	if strings.TrimSpace(dataDir) == "" {
		dataDir = filepath.Join(home, ".ao", "data")
	}
	qwenRuntime, err := qwenRuntimeBaseDir(ctx, home, "")
	if err != nil {
		return SourceRoots{}, err
	}
	ompAgentDir := piFamilyAgentDir(home, "PI_CODING_AGENT_DIR", ".omp", "agent")
	kimchiAgentDir := piFamilyAgentDir(home, "KIMCHI_CODING_AGENT_DIR", ".config", "kimchi", "harness")
	return SourceRoots{
		ClaudeProjects:      filepath.Join(claudeHome, "projects"),
		CodexSessions:       filepath.Join(codexHome, "sessions"),
		CodexArchived:       filepath.Join(codexHome, "archived_sessions"),
		KimiHome:            filepath.Join(dataDir, "kimi"),
		PiSessions:          filepath.Join(dataDir, "pi", "sessions"),
		PiAgentSessions:     filepath.Join(piFamilyAgentDir(home, "PI_CODING_AGENT_DIR", ".pi", "agent"), "sessions"),
		QwenUsage:           filepath.Join(qwenRuntime, "usage"),
		OMPSessions:         filepath.Join(ompAgentDir, "sessions"),
		KimchiSessions:      filepath.Join(kimchiAgentDir, "sessions"),
		PrimeAgentSessions:  filepath.Join(dataDir, "agent-runtime", "prime-agent", "sessions"),
		GooseSessions:       filepath.Join(gooseDataDir(home), "sessions"),
		OpenCodeData:        openCodeFamilyDataDir(home, "OPENCODE_DATA_DIR", "opencode"),
		KiloData:            openCodeFamilyDataDir(home, "KILO_DATA_DIR", "kilo"),
		GrokSessions:        filepath.Join(grokHome(home), "sessions"),
		DeepSeekSessions:    filepath.Join(deepseekHome(home), "sessions"),
		AgyCLIConversations: filepath.Join(agyGeminiHome(home), agyCLIStorageDir, "conversations"),
		AgyACPConversations: filepath.Join(agyGeminiHome(home), agyACPStorageDir, "conversations"),
	}, nil
}

func gooseDataDir(home string) string {
	if root := strings.TrimSpace(os.Getenv("GOOSE_PATH_ROOT")); root != "" && filepath.IsAbs(root) {
		return filepath.Join(root, "data")
	}
	if runtime.GOOS == "windows" {
		appData := strings.TrimSpace(os.Getenv("APPDATA"))
		if appData == "" {
			appData = filepath.Join(home, "AppData", "Roaming")
		}
		return filepath.Join(appData, "Block", "goose", "data")
	}
	if dataHome := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); dataHome != "" && filepath.IsAbs(dataHome) {
		return filepath.Join(dataHome, "goose")
	}
	return filepath.Join(home, ".local", "share", "goose")
}

const gooseSessionsDBName = "sessions.db"

func openCodeFamilyDataDir(home, dataDirEnv, app string) string {
	if dataDir := strings.TrimSpace(os.Getenv(dataDirEnv)); dataDir != "" && filepath.IsAbs(dataDir) {
		return dataDir
	}
	if dataHome := strings.TrimSpace(os.Getenv("XDG_DATA_HOME")); dataHome != "" && filepath.IsAbs(dataHome) {
		return filepath.Join(dataHome, app)
	}
	return filepath.Join(home, ".local", "share", app)
}

const (
	openCodeApp = "opencode"
	kiloApp     = "kilo"
)

func grokHome(home string) string {
	if dir := strings.TrimSpace(os.Getenv("GROK_HOME")); dir != "" && filepath.IsAbs(dir) {
		return dir
	}
	return filepath.Join(home, ".grok")
}

func deepseekHome(home string) string {
	if dir := strings.TrimSpace(os.Getenv("DSH_HOME")); dir != "" && filepath.IsAbs(dir) {
		return dir
	}
	return filepath.Join(home, ".dsh")
}

func agyGeminiHome(home string) string {
	if dir := strings.TrimSpace(os.Getenv("GEMINI_HOME")); dir != "" && filepath.IsAbs(dir) {
		return dir
	}
	return filepath.Join(home, ".gemini")
}

const (
	agyCLIStorageDir = "antigravity-cli"
	agyACPStorageDir = "antigravity-acp"
)

const deepseekSessionLogName = "session.v4.jsonl.zstd"

const deepseekSnapshotIdentity = "deepseek-session-log"

const grokUsageFileName = "usage.json"

const grokSnapshotIdentity = "grok-usage-snapshot"

func piFamilyAgentDir(home, envName string, defaultParts ...string) string {
	dir := strings.TrimSpace(os.Getenv(envName))
	switch {
	case dir == "~":
		dir = home
	case strings.HasPrefix(dir, "~/"):
		dir = filepath.Join(home, dir[2:])
	}
	if dir != "" && filepath.IsAbs(dir) {
		return filepath.Clean(dir)
	}
	return filepath.Join(append([]string{home}, defaultParts...)...)
}

func qwenRuntimeBaseDir(ctx context.Context, home, workspace string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if runtimeDir := strings.TrimSpace(os.Getenv("QWEN_RUNTIME_DIR")); runtimeDir != "" {
		return resolveQwenStoragePath(runtimeDir, home, workspace), nil
	}
	qwenHome, settingsPaths := qwenSettingsPaths(home, workspace)
	runtimeDir := ""
	for _, path := range settingsPaths {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		if err := ctx.Err(); err != nil {
			return "", err
		}
		var settings struct {
			Advanced struct {
				RuntimeOutputDir string `json:"runtimeOutputDir"`
			} `json:"advanced"`
		}
		if json.Unmarshal(data, &settings) == nil && strings.TrimSpace(settings.Advanced.RuntimeOutputDir) != "" {
			runtimeDir = settings.Advanced.RuntimeOutputDir
		}
	}
	if runtimeDir != "" {
		return resolveQwenStoragePath(runtimeDir, home, workspace), nil
	}
	return qwenHome, nil
}

func qwenSettingsPaths(home, workspace string) (qwenHome string, paths []string) {
	qwenHome = filepath.Join(home, ".qwen")
	if configured := strings.TrimSpace(os.Getenv("QWEN_HOME")); configured != "" {
		qwenHome = resolveQwenStoragePath(configured, home, workspace)
	}
	paths = []string{filepath.Join(qwenHome, "settings.json")}
	if workspace != "" {
		paths = append(paths, filepath.Join(workspace, ".qwen", "settings.json"))
	}
	return qwenHome, paths
}

func resolveQwenStoragePath(path, home, workspace string) string {
	path = strings.TrimSpace(path)
	if path == "~" {
		return home
	}
	if strings.HasPrefix(path, "~/") || strings.HasPrefix(path, `~\`) {
		return filepath.Join(home, path[2:])
	}
	if filepath.IsAbs(path) {
		return filepath.Clean(path)
	}
	if workspace == "" {
		workspace = home
	}
	return filepath.Join(workspace, path)
}

type collectorStore interface {
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
	ListAllSessions(context.Context) ([]domain.SessionRecord, error)
	ListLiveSessions(context.Context) ([]domain.SessionRecord, error)
	UpsertUsageBinding(context.Context, domain.UsageBindingRecord) (domain.UsageBindingRecord, error)
	UpsertUsageBindingForChatGeneration(context.Context, domain.UsageBindingRecord, string) (domain.UsageBindingRecord, bool, bool, error)
	GetUsageBinding(context.Context, domain.SessionID, domain.AgentHarness, string) (domain.UsageBindingRecord, bool, error)
	ListUsageBindingsForSession(context.Context, domain.SessionID) ([]domain.UsageBindingRecord, error)
	FinalizeUsageBindingsForSessionLaunch(context.Context, domain.SessionID, string, int64, time.Time) ([]domain.UsageBindingRecord, error)
	ListUsageDiscoveryBindings(context.Context, int64, int64) ([]domain.UsageBindingRecord, error)
	ListUsageBindingsForCodexParent(context.Context, string) ([]domain.UsageBindingRecord, error)
	ListLatestRetiredCodexReplacementClaimsByPath(context.Context, string) ([]domain.UsageSourceRecord, error)
	UpdateUsageBindingState(context.Context, int64, domain.UsageBindingState, string, time.Time) (bool, error)
	UpdateUsageBindingErrorCode(context.Context, int64, string, time.Time) (bool, error)
	CompleteUsageBindingIfSettled(context.Context, int64, time.Time) (bool, error)
	InsertUsageSource(context.Context, domain.UsageSourceRecord) (domain.UsageSourceRecord, error)
	ReplaceUsageSource(context.Context, int64, string, domain.UsageSourceRecord, time.Time) (domain.UsageSourceRecord, error)
	ListUsageSourcesForBinding(context.Context, int64) ([]domain.UsageSourceRecord, error)
	HasUsageSourceByPath(context.Context, string) (bool, error)
	ReactivateUsageSource(context.Context, int64, time.Time) (bool, error)
}

// Collector registers provider transcript files and coordinates their source
// lifecycle. Parsing and cursor advancement remain in the usage ingestor.
type Collector struct {
	store                   collectorStore
	roots                   SourceRoots
	notifySourcesChanged    func(reconcile bool)
	notifyRouteResolved     func()
	codexLogicalSourceLimit int
	now                     func() time.Time
	logger                  *slog.Logger
	mu                      *semaphore.Weighted
	// discoveryAfterID is where the next bounded reconcile pass resumes,
	// guarded by mu. Unchanged bindings are not rewritten, so their updated_at
	// cannot rotate the pass through more bindings than one limit holds.
	discoveryAfterID int64
	// Guarded separately from mu, which RecordHook holds across the whole hook.
	routeMu sync.RWMutex
	missMu  sync.Mutex
	// discoveryMisses records when a tree search for a harness and native id
	// last found nothing.
	discoveryMisses map[string]time.Time
}

func (c *Collector) qwenUsageRoot(ctx context.Context, sessionID domain.SessionID) (string, error) {
	session, ok, err := c.store.GetSession(ctx, sessionID)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", errors.Errorf("%w: %s", ErrUsageSessionNotFound, sessionID)
	}
	return c.qwenUsageRootForSession(ctx, session)
}

// QwenWatchRoots makes registered workspace sources eligible for exact-file watches, including when the workspace differs from the global Qwen root.
func (c *Collector) QwenWatchRoots(ctx context.Context) ([]string, error) {
	sessions, err := c.store.ListAllSessions(ctx)
	if err != nil {
		return nil, err
	}
	roots := make(map[string]struct{})
	for _, session := range sessions {
		if session.Harness != domain.HarnessQwen {
			continue
		}
		root, err := c.qwenUsageRootForSession(ctx, session)
		if err != nil {
			return nil, err
		}
		roots[root] = struct{}{}
	}
	result := make([]string, 0, len(roots))
	for root := range roots {
		result = append(result, root)
	}
	slices.Sort(result)
	return result, nil
}

func (c *Collector) qwenUsageRootForSession(ctx context.Context, session domain.SessionRecord) (string, error) {
	workspace := strings.TrimSpace(session.Metadata.WorkspacePath)
	if workspace == "" {
		return c.roots.QwenUsage, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	runtimeDir, err := qwenRuntimeBaseDir(ctx, home, workspace)
	if err != nil {
		return "", err
	}
	globalRuntime, err := qwenRuntimeBaseDir(ctx, home, "")
	if err != nil {
		return "", err
	}
	if runtimeDir == globalRuntime {
		return c.roots.QwenUsage, nil
	}
	return filepath.Join(runtimeDir, "usage"), nil
}

// OnRouteResolved registers the handler called the first time a binding learns
// its billing route. Only Claude needs it: a Claude transcript names no
// provider, so events collected before the first hook are unattributed, and
// this is the moment the evidence to repair them finally exists.
func (c *Collector) OnRouteResolved(handler func()) {
	if c == nil {
		return
	}
	c.routeMu.Lock()
	defer c.routeMu.Unlock()
	c.notifyRouteResolved = handler
}

func (c *Collector) routeResolvedHandler() func() {
	c.routeMu.RLock()
	defer c.routeMu.RUnlock()
	return c.notifyRouteResolved
}

// NewCollector constructs a transcript source registrar.
func NewCollector(store collectorStore, roots SourceRoots, notifySourcesChanged func(reconcile bool)) *Collector {
	return newCollectorWithCodexSourceLimit(store, roots, notifySourcesChanged, defaultCodexLogicalSourceLimit)
}

func newCollectorWithCodexSourceLimit(
	store collectorStore,
	roots SourceRoots,
	notifySourcesChanged func(reconcile bool),
	limit int,
) *Collector {
	if limit <= 0 {
		limit = defaultCodexLogicalSourceLimit
	}
	return &Collector{
		store:                   store,
		roots:                   roots,
		notifySourcesChanged:    notifySourcesChanged,
		codexLogicalSourceLimit: limit,
		now:                     time.Now,
		mu:                      semaphore.NewWeighted(1),
		logger:                  slog.Default(),
	}
}

// FinalizeSession moves every known native binding for one observed runtime
// generation and session revision into finalization, then asks the ingestion
// pipeline to collect a stable final cursor. It is idempotent and safe to call
// before the session is terminated.
func (c *Collector) FinalizeSession(
	ctx context.Context,
	sessionID domain.SessionID,
	expectedRuntimeLaunchID string,
	expectedSessionRevision int64,
) error {
	if err := c.mu.Acquire(ctx, 1); err != nil {
		return err
	}
	defer c.mu.Release(1)

	now := c.now().UTC()
	existing, err := c.store.ListUsageBindingsForSession(ctx, sessionID)
	if err != nil {
		return err
	}
	skipIDs := make(map[int64]bool)
	for _, binding := range existing {
		skip, err := c.completedDisposableClaudeBinding(ctx, binding)
		if err != nil {
			return err
		}
		if skip {
			skipIDs[binding.ID] = true
		}
	}
	bindings, err := c.store.FinalizeUsageBindingsForSessionLaunch(
		ctx,
		sessionID,
		boundedUsageMetadata(expectedRuntimeLaunchID),
		expectedSessionRevision,
		now,
	)
	if err != nil {
		return err
	}
	notify := false
	for _, binding := range bindings {
		if skipIDs[binding.ID] {
			disposable, err := c.allCompleteDisposableClaudeSources(ctx, binding.ID)
			if err != nil {
				return err
			}
			if disposable {
				if _, err := c.store.CompleteUsageBindingIfSettled(ctx, binding.ID, now); err != nil {
					return err
				}
				continue
			}
		}
		if _, err := c.reactivateLatestSources(ctx, binding.ID, now); err != nil {
			return err
		}
		notify = true
	}
	if notify {
		c.notifySourceInventory(false)
	}
	return nil
}

// ReactivateSession resumes collection for the native session relaunched by AO.
// Existing cursors and events remain untouched; the source inventory is merely
// made watchable again so hooks are not required for continued accounting.
func (c *Collector) ReactivateSession(
	ctx context.Context,
	sessionID domain.SessionID,
	expectedRuntimeLaunchID string,
) error {
	if err := c.mu.Acquire(ctx, 1); err != nil {
		return err
	}
	defer c.mu.Release(1)
	return c.reactivateSessionLocked(ctx, sessionID, expectedRuntimeLaunchID)
}

func (c *Collector) reactivateSessionLocked(
	ctx context.Context,
	sessionID domain.SessionID,
	expectedRuntimeLaunchID string,
) error {
	session, ok, err := c.store.GetSession(ctx, sessionID)
	if err != nil {
		return err
	}
	if !ok {
		return errors.Errorf("%w: %s", ErrUsageSessionNotFound, sessionID)
	}
	if session.IsTerminated || session.Metadata.RuntimeLaunchID != expectedRuntimeLaunchID ||
		!SupportedHarness(session.Harness) {
		return nil
	}

	bindings, err := c.store.ListUsageBindingsForSession(ctx, sessionID)
	if err != nil {
		return err
	}
	nativeID := usageNativeSessionID(session)
	var current *domain.UsageBindingRecord
	for index := len(bindings) - 1; index >= 0; index-- {
		binding := &bindings[index]
		if binding.Harness != session.Harness || nativeID != "" && binding.NativeRootID != nativeID {
			continue
		}
		current = binding
		break
	}
	if current != nil {
		if _, err := c.reactivateBinding(ctx, *current, c.now().UTC()); err != nil {
			return err
		}
	} else if nativeID != "" && nativeUsageIDPattern.MatchString(nativeID) {
		// A new session's transcript does not exist yet. Hooks and discovery find
		// it later; searching every project directory here holds up its start.
		if err := c.backfillSession(ctx, session, nativeID, true); err != nil {
			return err
		}
	} else if family, ok := piFamilyForHarness(session.Harness); ok {
		if err := c.backfillPiFamilyPaths(ctx, family, nil); err != nil {
			return err
		}
	} else {
		return nil
	}
	c.notifySourceInventory(true)
	return nil
}

// RecordHook registers transcript metadata and updates collection lifecycle for
// one native hook callback.
func (c *Collector) RecordHook(ctx context.Context, sessionID domain.SessionID, signal HookSignal) error {
	return c.recordHook(ctx, sessionID, signal, "")
}

// RetainDisposableHook durably revokes cleanup permission for a verified
// regular Claude hook before an async queue acknowledges admission.
func (c *Collector) RetainDisposableHook(ctx context.Context, sessionID domain.SessionID, signal HookSignal) error {
	if signal.Event == BackgroundTaskEvent || finalizingEvent(signal.Event) {
		return nil
	}
	mainPath := strings.TrimSpace(signal.TranscriptPath)
	if mainPath == "" && signal.Event != "session-start" {
		return nil
	}
	disposableStore, ok := c.store.(disposableUsageSourceStore)
	if !ok {
		return nil
	}
	signal.LaunchID = boundedUsageMetadata(signal.LaunchID)
	session, proceed, err := c.hookSession(ctx, sessionID, signal, false)
	if err != nil || !proceed || session.Harness != domain.HarnessClaudeCode {
		return err
	}
	signal.NativeSessionID = boundedUsageMetadata(signal.NativeSessionID)
	if signal.NativeSessionID == "" {
		signal.NativeSessionID = usageNativeSessionID(session)
	}
	if signal.NativeSessionID == "" {
		signal.NativeSessionID = nativeIDFromTranscript(mainPath)
	}
	if signal.NativeSessionID == "" {
		return nil
	}
	now := c.now().UTC()
	if mainPath == "" {
		return disposableStore.RetainDisposableUsageSourcesByNativeID(ctx, session.Harness, signal.NativeSessionID, now)
	}
	mainArtifact, err := c.validateHookArtifact(ctx, session.Harness, session.ID, mainPath)
	if err != nil || mainArtifact == nil {
		return nil
	}
	binding := domain.UsageBindingRecord{
		SessionID:    sessionID,
		Harness:      session.Harness,
		NativeRootID: signal.NativeSessionID,
	}
	if err := c.validateSourceAttribution(ctx, binding, domain.UsageSourceClaudeMain, signal.NativeSessionID, "", mainArtifact.path, ""); err != nil {
		return nil
	}
	if err := disposableStore.RetainDisposableUsageSourcesByPath(ctx, mainArtifact.path, now); err != nil {
		return err
	}
	return disposableStore.RetainDisposableUsageSourcesByNativeID(ctx, session.Harness, signal.NativeSessionID, now)
}

func (c *Collector) recordHook(ctx context.Context, sessionID domain.SessionID, signal HookSignal, trustedBackgroundIdentity string) error {
	signal.LaunchID = boundedUsageMetadata(signal.LaunchID)
	finalizing := finalizingEvent(signal.Event)
	session, proceed, err := c.hookSession(ctx, sessionID, signal, finalizing)
	if err != nil || !proceed {
		return err
	}
	signal.Harness = session.Harness
	signal.ProviderHint = trustedClaudeProviderHint(session.Harness, signal.ProviderHint)
	if session.Harness == domain.HarnessQwen {
		signal.ProviderHint, err = c.stickyQwenProviderHint(ctx, session)
		if err != nil {
			return err
		}
	}
	signal.NativeSessionID = boundedUsageMetadata(signal.NativeSessionID)
	if signal.NativeSessionID == "" {
		signal.NativeSessionID = usageNativeSessionID(session)
	}
	if signal.NativeSessionID == "" {
		signal.NativeSessionID = nativeIDFromTranscript(signal.TranscriptPath)
	}

	mainPath := strings.TrimSpace(signal.TranscriptPath)
	existsForDiscovery := false
	if finalizing && signal.NativeSessionID != "" && session.Harness == domain.HarnessClaudeCode {
		_, existsForDiscovery, err = c.store.GetUsageBinding(ctx, sessionID, session.Harness, signal.NativeSessionID)
		if err != nil {
			return err
		}
	}
	if signal.NativeSessionID != "" && mainPath == "" &&
		(session.Harness != domain.HarnessClaudeCode || finalizing && !existsForDiscovery) {
		mainPath, err = c.discoverPath(ctx, session.Harness, signal.NativeSessionID, session.ID, session.Metadata.WorkspacePath, false, false)
		if err != nil {
			return err
		}
	}
	subagentPath := strings.TrimSpace(signal.SubagentTranscriptPath)
	mainArtifact, err := c.validateHookArtifact(ctx, session.Harness, session.ID, mainPath)
	if err != nil {
		return err
	}
	subagentArtifact, err := c.validateHookArtifact(ctx, session.Harness, session.ID, subagentPath)
	if err != nil {
		return err
	}
	if finalizing && !existsForDiscovery {
		recoveryPath := mainPath
		if recoveryPath == "" && session.Harness == domain.HarnessClaudeCode {
			recoveryPath = subagentPath
		}
		if recoveryPath == "" {
			return nil
		}
	}

	if err := c.mu.Acquire(ctx, 1); err != nil {
		return err
	}
	defer c.mu.Release(1)
	session, proceed, err = c.hookSession(ctx, sessionID, signal, finalizing)
	if err != nil || !proceed {
		return err
	}
	now := c.now().UTC()
	if finalizing {
		if err := c.finalizeSession(ctx, sessionID, now); err != nil {
			return err
		}
	}
	if signal.NativeSessionID == "" {
		c.notifySourceInventory(!finalizing)
		return nil
	}
	existing, exists, err := c.store.GetUsageBinding(ctx, sessionID, session.Harness, signal.NativeSessionID)
	if err != nil {
		return err
	}
	sessionLive := !session.IsTerminated && session.Activity.State != domain.ActivityExited
	reactivating := sessionLive && !finalizing && (signal.Event == "session-start" ||
		exists && existing.State == domain.UsageBindingFinalizing)
	state := domain.UsageBindingActive
	if exists {
		state = existing.State
	}
	switch {
	case finalizing:
		state = domain.UsageBindingFinalizing
	case signal.Event == BackgroundTaskEvent:
		state = domain.UsageBindingFinalizing
	case reactivating:
		state = domain.UsageBindingActive
	case exists && (state == domain.UsageBindingComplete || state == domain.UsageBindingPartial) &&
		signal.Event == "subagent-stop":
		state = domain.UsageBindingFinalizing
	}
	inventoryChanged := !exists || state != existing.State
	needsReconcile := false
	lastErrorCode := ""
	if (session.Harness == domain.HarnessCodex || isPiFamilyHarness(session.Harness)) &&
		strings.TrimSpace(signal.TranscriptPath) == "" {
		lastErrorCode = domain.UsageErrorSourceDiscoveryPending
	}
	// A binding that existed without a billable route, and now has one, owns
	// history whose inferred or unavailable price can be corrected immediately.
	routeResolved := exists && signal.ProviderHint != "" &&
		(existing.ProviderHint == "" || existing.ProviderHint == pricing.UnidentifiedBillingRoute) &&
		existing.ProviderHint != signal.ProviderHint
	binding, err := c.store.UpsertUsageBinding(ctx, domain.UsageBindingRecord{
		SessionID:      sessionID,
		Harness:        session.Harness,
		NativeRootID:   signal.NativeSessionID,
		InitialModelID: boundedUsageMetadata(signal.ModelID),
		ProviderHint:   signal.ProviderHint,
		State:          state,
		LastErrorCode:  lastErrorCode,
		UpdatedAt:      now,
	})
	if err != nil {
		return err
	}
	if routeResolved {
		if notify := c.routeResolvedHandler(); notify != nil {
			notify()
		}
	}

	if mainArtifact != nil {
		kind, ok := sourceKindForHarness(session.Harness)
		if !ok {
			return errors.Errorf("usage: unsupported harness %q", session.Harness)
		}
		deleteAfterIngest := false
		if kind == domain.UsageSourceClaudeMain && signal.Event == BackgroundTaskEvent && trustedBackgroundIdentity != "" {
			owned, ownErr := c.store.HasUsageSourceByPath(ctx, mainArtifact.path)
			if ownErr != nil {
				return ownErr
			}
			deleteAfterIngest = !owned && mainArtifact.identity == trustedBackgroundIdentity
		}
		changed, err := c.registerHookSource(
			ctx,
			binding,
			kind,
			signal.NativeSessionID,
			"",
			*mainArtifact,
			now,
			signal.Event == "session-start" || finalizing,
			deleteAfterIngest,
			kind == domain.UsageSourceClaudeMain && signal.Event != BackgroundTaskEvent,
		)
		if err != nil {
			c.notifySourceInventory(true)
			return err
		}
		c.forgetDiscoveryMiss(binding.Harness, binding.NativeRootID)
		inventoryChanged = inventoryChanged || changed
		if session.Harness == domain.HarnessKimi {
			if err := c.registerDiscoveredKimiAgents(ctx, binding, mainArtifact.path, now, false); err != nil {
				return err
			}
		}
		if session.Harness == domain.HarnessQwen {
			if err := c.registerDiscoveredQwenMonths(ctx, binding, now, false); err != nil {
				return err
			}
		}
		sourceErrorCode := ""
		if c.codexDiscoveryStillPending(ctx, signal.Event, signal.TranscriptPath, mainPath) {
			sourceErrorCode = domain.UsageErrorSourceDiscoveryPending
		}
		if _, err := c.store.UpdateUsageBindingErrorCode(ctx, binding.ID, sourceErrorCode, now); err != nil {
			return err
		}
	} else {
		if session.Harness == domain.HarnessClaudeCode && signal.Event != BackgroundTaskEvent && !finalizing {
			if disposableStore, ok := c.store.(disposableUsageSourceStore); ok {
				if retainErr := disposableStore.RetainDisposableUsageSourcesByNativeID(ctx, session.Harness, signal.NativeSessionID, now); retainErr != nil {
					return retainErr
				}
			}
		}
		needsReconcile = true
	}
	if subagentArtifact != nil && session.Harness == domain.HarnessClaudeCode {
		changed, err := c.registerHookSource(
			ctx,
			binding,
			domain.UsageSourceClaudeSubagent,
			signal.NativeSessionID,
			boundedUsageMetadata(signal.SubagentID),
			*subagentArtifact,
			now,
			finalizing || signal.Event == "subagent-stop",
			false,
			false,
		)
		if err != nil {
			c.notifySourceInventory(true)
			return err
		}
		inventoryChanged = inventoryChanged || changed
	}
	if reactivating {
		changed, err := c.reactivateBinding(ctx, binding, now)
		if err != nil {
			return err
		}
		inventoryChanged = inventoryChanged || changed
		if session.Harness == domain.HarnessCodex {
			needsReconcile = true
		}
		if c.codexDiscoveryStillPending(ctx, signal.Event, signal.TranscriptPath, mainPath) {
			if _, err := c.store.UpdateUsageBindingState(
				ctx,
				binding.ID,
				domain.UsageBindingActive,
				domain.UsageErrorSourceDiscoveryPending,
				now,
			); err != nil {
				return err
			}
		}
	} else if state == domain.UsageBindingFinalizing {
		if err := c.settleFinalizingBinding(ctx, binding.ID, now); err != nil {
			return err
		}
	}
	switch {
	case needsReconcile:
		c.notifySourceInventory(true)
	case inventoryChanged:
		c.notifySourceInventory(false)
	}
	return nil
}

func trustedClaudeProviderHint(harness domain.AgentHarness, raw string) string {
	if harness != domain.HarnessClaudeCode {
		return ""
	}
	return pricing.TrustedClaudeRoute(boundedUsageMetadata(raw))
}

// RecordChatRoute persists a Claude chat session's billing route hint without SessionStart hooks.
func (c *Collector) RecordChatRoute(
	ctx context.Context,
	sessionID domain.SessionID,
	harness domain.AgentHarness,
	nativeSessionID string,
	controllerGeneration string,
	providerHint string,
) error {
	if harness != domain.HarnessClaudeCode {
		return nil
	}
	providerHint = trustedClaudeProviderHint(harness, providerHint)
	nativeSessionID = boundedUsageMetadata(nativeSessionID)
	if providerHint == "" || nativeSessionID == "" {
		return nil
	}
	if err := c.mu.Acquire(ctx, 1); err != nil {
		return err
	}
	defer c.mu.Release(1)

	previous, exists, applied, err := c.store.UpsertUsageBindingForChatGeneration(
		ctx,
		domain.UsageBindingRecord{
			SessionID:     sessionID,
			Harness:       harness,
			NativeRootID:  nativeSessionID,
			ProviderHint:  providerHint,
			State:         domain.UsageBindingDiscovering,
			LastErrorCode: domain.UsageErrorSourceDiscoveryPending,
			UpdatedAt:     c.now().UTC(),
		},
		controllerGeneration,
	)
	if err != nil || !applied {
		return err
	}
	routeResolved := exists &&
		(previous.ProviderHint == "" || previous.ProviderHint == pricing.UnidentifiedBillingRoute) &&
		previous.ProviderHint != providerHint
	if routeResolved {
		if notify := c.routeResolvedHandler(); notify != nil {
			notify()
		}
	}
	if !exists {
		c.notifySourceInventory(true)
	}
	return nil
}

// BackgroundTaskEvent records a provider call AO made for a session, such as a title or a prompt suggestion.
const BackgroundTaskEvent = "background-task"

// RecordBackgroundTask counts a finished background call against the session it served.
func (c *Collector) RecordBackgroundTask(
	ctx context.Context,
	sessionID domain.SessionID,
	harness domain.AgentHarness,
	workspace string,
) error {
	if harness != domain.HarnessClaudeCode {
		return nil
	}
	resolved, err := filepath.EvalSymlinks(workspace)
	if err != nil {
		return err
	}
	projectDir := filepath.Join(c.roots.ClaudeProjects, claudeProjectDirName(resolved))
	projectInfo, err := os.Lstat(projectDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if !projectInfo.Mode().IsDir() {
		return nil
	}
	resolvedRoot, err := filepath.EvalSymlinks(c.roots.ClaudeProjects)
	if err != nil {
		return err
	}
	resolvedProjectDir, err := filepath.EvalSymlinks(projectDir)
	if err != nil {
		return err
	}
	if filepath.Clean(filepath.Dir(resolvedProjectDir)) != filepath.Clean(resolvedRoot) {
		return nil
	}
	paths, err := filepath.Glob(filepath.Join(resolvedProjectDir, "*.jsonl"))
	if err != nil || len(paths) == 0 {
		return err
	}
	bindings, err := c.store.ListUsageBindingsForSession(ctx, sessionID)
	if err != nil {
		return err
	}
	var route domain.UsageBindingRecord
	for _, binding := range bindings {
		if binding.Harness == harness && binding.ProviderHint != "" && !binding.UpdatedAt.Before(route.UpdatedAt) {
			route = binding
		}
	}
	trustedWorkspace := strings.HasPrefix(filepath.Base(resolved), "title-") &&
		filepath.Base(filepath.Dir(resolved)) == "background-tasks"
	var errs []error
	for _, path := range paths {
		entryInfo, lstatErr := os.Lstat(path)
		if lstatErr != nil {
			errs = append(errs, lstatErr)
			continue
		}
		if !entryInfo.Mode().IsRegular() {
			continue
		}
		resolvedPath, resolveErr := filepath.EvalSymlinks(path)
		if resolveErr != nil {
			errs = append(errs, resolveErr)
			continue
		}
		if filepath.Clean(filepath.Dir(resolvedPath)) != filepath.Clean(resolvedProjectDir) {
			continue
		}
		nativeID := strings.TrimSuffix(filepath.Base(resolvedPath), ".jsonl")
		trustedIdentity := ""
		if trustedWorkspace {
			if metaID, metaCWD, identity, metaOK := readClaudeTranscriptMetaAndIdentity(ctx, resolvedPath); metaOK &&
				metaID == nativeID && sameWorkspacePath(metaCWD, resolved) {
				trustedIdentity = identity
			}
		}
		errs = append(errs, c.recordHook(ctx, sessionID, HookSignal{
			Event:           BackgroundTaskEvent,
			Harness:         harness,
			NativeSessionID: nativeID,
			TranscriptPath:  resolvedPath,
			ProviderHint:    route.ProviderHint,
		}, trustedIdentity))
	}
	return errors.Join(errs...)
}

func claudeProjectDirName(path string) string {
	return strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' {
			return r
		}
		return '-'
	}, path)
}

func finalizingEvent(event string) bool {
	return event == "session-end" || event == "process-exited" || event == "process-failed"
}

func (c *Collector) hookSession(
	ctx context.Context,
	sessionID domain.SessionID,
	signal HookSignal,
	finalizing bool,
) (domain.SessionRecord, bool, error) {
	session, ok, err := c.store.GetSession(ctx, sessionID)
	if err != nil {
		return domain.SessionRecord{}, false, err
	}
	if !ok {
		return domain.SessionRecord{}, false, errors.Errorf("%w: %s", ErrUsageSessionNotFound, sessionID)
	}
	if !SupportedHarness(session.Harness) {
		return session, false, nil
	}
	if signal.LaunchID != "" && session.Metadata.RuntimeLaunchID != "" &&
		signal.LaunchID != session.Metadata.RuntimeLaunchID {
		c.logger.Warn("usage hook dropped: launch id mismatch",
			"session", sessionID, "event", signal.Event, "hook_launch_id", signal.LaunchID)
		return session, false, nil
	}
	if signal.Harness != "" && signal.Harness != session.Harness {
		return domain.SessionRecord{}, false, errors.Errorf(
			"usage hook harness %s does not match session harness %s",
			signal.Harness,
			session.Harness,
		)
	}
	sessionLive := !session.IsTerminated && session.Activity.State != domain.ActivityExited
	if session.IsTerminated || (!finalizing && !sessionLive) {
		c.logger.Warn("usage hook dropped: session not live",
			"session", sessionID, "event", signal.Event,
			"terminated", session.IsTerminated, "activity_state", session.Activity.State)
		return session, false, nil
	}
	return session, true, nil
}

func (c *Collector) validateHookArtifact(
	ctx context.Context,
	harness domain.AgentHarness,
	sessionID domain.SessionID,
	path string,
) (*validatedSourceArtifact, error) {
	if strings.TrimSpace(path) == "" {
		return nil, nil
	}
	resolved, identity, size, err := c.validateSourcePath(ctx, harness, sessionID, path)
	if err != nil {
		return nil, err
	}
	return &validatedSourceArtifact{path: resolved, identity: identity, size: size}, nil
}

// BackfillActive discovers transcript files only for live/resumable AO
// sessions. It deliberately does not import terminated session history.
func (c *Collector) BackfillActive(ctx context.Context) error {
	if err := c.mu.Acquire(ctx, 1); err != nil {
		return err
	}
	defer c.mu.Release(1)

	sessions, err := c.store.ListAllSessions(ctx)
	if err != nil {
		return err
	}
	var errs []error
	piBackfilled := make(map[domain.AgentHarness]bool)
	for _, session := range sessions {
		if session.IsTerminated || !SupportedHarness(session.Harness) {
			continue
		}
		nativeID := usageNativeSessionID(session)
		if family, ok := piFamilyForHarness(session.Harness); ok && nativeID == "" {
			if !piBackfilled[family.harness] {
				if err := c.backfillPiFamilyPaths(ctx, family, sessions); err != nil {
					errs = append(errs, err)
				}
				piBackfilled[family.harness] = true
			}
			continue
		}
		if nativeID == "" || !nativeUsageIDPattern.MatchString(nativeID) {
			continue
		}
		if err := c.backfillSession(ctx, session, nativeID, false); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// usageNativeSessionID returns the provider transcript identity for the
// session's committed interface. Chat controllers persist that identity as the
// provider conversation id because they have no terminal hook to populate the
// agent session id. TUI controllers populate the agent session id through their
// native hook pipeline. Prefer the Chat field only when it is present so older
// migrated records can still fall back to their hook-derived identity.
func usageNativeSessionID(session domain.SessionRecord) string {
	nativeID := session.Metadata.AgentSessionID
	if domain.NormalizeSessionMode(session.Mode) == domain.SessionModeChat &&
		strings.TrimSpace(session.Metadata.ProviderConversationID) != "" {
		nativeID = session.Metadata.ProviderConversationID
	}
	return boundedUsageMetadata(nativeID)
}

func (c *Collector) backfillPiFamilyPaths(
	ctx context.Context,
	family piFamilyHarness,
	sessions []domain.SessionRecord,
) error {
	if sessions == nil {
		var err error
		sessions, err = c.store.ListAllSessions(ctx)
		if err != nil {
			return err
		}
	}
	hasLive := false
	for _, session := range sessions {
		if session.Harness == family.harness && !session.IsTerminated &&
			session.Activity.State != domain.ActivityExited {
			hasLive = true
			break
		}
	}
	if !hasLive {
		return nil
	}
	var paths []string
	for _, root := range c.piFamilyRoots(family) {
		found, err := newestPiPaths(ctx, family, root, 256)
		if err != nil {
			return err
		}
		paths = append(paths, found...)
	}
	var errs []error
	for _, path := range paths {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := c.reconcilePiFamilyPath(ctx, family, path, sessions); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (c *Collector) backfillSession(ctx context.Context, session domain.SessionRecord, nativeID string, direct bool) error {
	now := c.now().UTC()
	existing, exists, err := c.store.GetUsageBinding(ctx, session.ID, session.Harness, nativeID)
	if err != nil {
		return err
	}
	path, err := c.discoverPath(ctx, session.Harness, nativeID, session.ID, session.Metadata.WorkspacePath, direct, true)
	if err != nil {
		return err
	}
	if exists && session.Activity.State == domain.ActivityExited &&
		(existing.State == domain.UsageBindingComplete || existing.State == domain.UsageBindingPartial) {
		return nil
	}
	if exists && session.Activity.State != domain.ActivityExited {
		budgetLimited := existing.LastErrorCode == domain.UsageErrorCodexSourceBudgetExceeded
		if _, err := c.reactivateBinding(ctx, existing, now); err != nil {
			return err
		}
		existing.State = domain.UsageBindingActive
		existing.LastErrorCode = ""
		if budgetLimited {
			existing.State = domain.UsageBindingPartial
			existing.LastErrorCode = domain.UsageErrorCodexSourceBudgetExceeded
		}
	}

	state := existing.State
	if !exists {
		state = domain.UsageBindingActive
		switch {
		case session.Activity.State == domain.ActivityExited:
			state = domain.UsageBindingFinalizing
		case path == "":
			state = domain.UsageBindingDiscovering
		}
	} else if session.Activity.State == domain.ActivityExited &&
		(state == domain.UsageBindingDiscovering || state == domain.UsageBindingActive) {
		state = domain.UsageBindingFinalizing
	} else if state == domain.UsageBindingDiscovering && path != "" {
		state = domain.UsageBindingActive
	}
	lastErrorCode := ""
	if path == "" {
		lastErrorCode = domain.UsageErrorSourceDiscoveryPending
	}
	binding, err := c.store.UpsertUsageBinding(ctx, domain.UsageBindingRecord{
		SessionID:      session.ID,
		Harness:        session.Harness,
		NativeRootID:   nativeID,
		InitialModelID: existing.InitialModelID,
		ProviderHint:   existing.ProviderHint,
		State:          state,
		LastErrorCode:  lastErrorCode,
		UpdatedAt:      now,
	})
	if err != nil {
		return err
	}
	if path == "" {
		return nil
	}

	kind, ok := sourceKindForHarness(session.Harness)
	if !ok {
		return errors.Errorf("usage: unsupported harness %q", session.Harness)
	}
	if _, err := c.registerSource(ctx, binding, kind, nativeID, "", path, now, false); err != nil {
		return err
	}
	switch session.Harness {
	case domain.HarnessClaudeCode:
		if err := c.registerDiscoveredClaudeSubagents(ctx, binding, path, now, false); err != nil {
			return err
		}
	case domain.HarnessCodex:
		if err := c.registerDiscoveredCodexChildren(ctx, binding, now); err != nil {
			return err
		}
	case domain.HarnessKimi:
		if err := c.registerDiscoveredKimiAgents(ctx, binding, path, now, false); err != nil {
			return err
		}
	case domain.HarnessQwen:
		if err := c.registerDiscoveredQwenMonths(ctx, binding, now, false); err != nil {
			return err
		}
	}
	if state == domain.UsageBindingFinalizing {
		return c.settleFinalizingBinding(ctx, binding.ID, now)
	}
	return nil
}

// ReconcileSources discovers provider artifacts that hooks could not name,
// appeared after their hook, or moved between provider-owned directories.
// A negative limit reconciles every eligible binding; zero uses the bounded
// default.
func (c *Collector) ReconcileSources(ctx context.Context, limit int64) error {
	if err := c.mu.Acquire(ctx, 1); err != nil {
		return err
	}
	defer c.mu.Release(1)

	var errs []error
	sessions, err := c.store.ListLiveSessions(ctx)
	if err != nil {
		errs = append(errs, err)
	} else {
		if sessions == nil {
			sessions = []domain.SessionRecord{}
		}
		for _, family := range piFamilyHarnesses {
			if err := c.backfillPiFamilyPaths(ctx, family, sessions); err != nil {
				errs = append(errs, err)
			}
		}
	}
	if limit == 0 {
		limit = defaultDiscoveryLimit
	}
	afterID := c.discoveryAfterID
	if limit < 0 {
		afterID = 0
	}
	bindings, err := c.store.ListUsageDiscoveryBindings(ctx, afterID, limit)
	if err != nil {
		return err
	}
	if remaining := limit - int64(len(bindings)); limit > 0 && remaining > 0 && c.discoveryAfterID > 0 {
		wrapped, err := c.store.ListUsageDiscoveryBindings(ctx, 0, remaining)
		if err != nil {
			return err
		}
		for _, binding := range wrapped {
			if binding.ID > c.discoveryAfterID {
				break
			}
			bindings = append(bindings, binding)
		}
	}
	c.discoveryAfterID = 0
	if limit > 0 && int64(len(bindings)) == limit {
		c.discoveryAfterID = bindings[len(bindings)-1].ID
	}
	now := c.now().UTC()
	scannedFolders := map[string]struct{}{}
	for _, binding := range bindings {
		if err := c.reconcileBinding(ctx, binding, now, scannedFolders); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// ReconcilePath uses Codex rollout metadata to validate replacements and reach
// newly-created child bindings independently of the bounded discovery queue.
func (c *Collector) ReconcilePath(ctx context.Context, path string) error {
	if err := c.mu.Acquire(ctx, 1); err != nil {
		return err
	}
	defer c.mu.Release(1)
	if err := ctx.Err(); err != nil {
		return err
	}
	piFamily := false
	var piErrs []error
	for _, family := range piFamilyHarnesses {
		for _, root := range c.piFamilyRoots(family) {
			candidate := false
			if filepath.IsAbs(path) {
				rel, err := filepath.Rel(filepath.Clean(root), filepath.Clean(path))
				candidate = err == nil && rel != ".." &&
					!strings.HasPrefix(rel, ".."+string(filepath.Separator))
			}
			if candidate || pathWithinRoot(ctx, path, root) {
				piFamily = true
				piErrs = append(piErrs, c.reconcilePiFamilyPath(ctx, family, path, nil))
				break
			}
		}
	}
	if piFamily {
		return errors.Join(piErrs...)
	}

	resolved, _, _, err := c.validateSourcePath(ctx, domain.HarnessCodex, "", path)
	if err != nil {
		return nil
	}
	meta, ok := readCodexSessionMeta(resolved)
	if !ok || len(meta.NativeSessionID) > maxUsageMetadataBytes ||
		!nativeUsageIDPattern.MatchString(meta.NativeSessionID) {
		return nil
	}
	claims, err := c.store.ListLatestRetiredCodexReplacementClaimsByPath(ctx, resolved)
	if err != nil {
		return err
	}
	now := c.now().UTC()
	if len(claims) > 0 {
		return c.reconcileRetiredCodexClaims(ctx, resolved, meta, claims, now)
	}
	if meta.ParentThreadID == "" || !validCanonicalUUID(meta.NativeSessionID) ||
		len(meta.ParentThreadID) > maxUsageMetadataBytes ||
		!nativeUsageIDPattern.MatchString(meta.ParentThreadID) {
		return nil
	}
	bindings, err := c.store.ListUsageBindingsForCodexParent(ctx, meta.ParentThreadID)
	if err != nil {
		return err
	}
	var errs []error
	for _, binding := range bindings {
		sources, listErr := c.store.ListUsageSourcesForBinding(ctx, binding.ID)
		if listErr != nil {
			errs = append(errs, listErr)
			continue
		}
		if !latestCodexSourceDiscovers(sources, meta.ParentThreadID, meta.NativeSessionID) {
			continue
		}
		if _, registerErr := c.registerSourceWithExpectedParent(
			ctx,
			binding,
			domain.UsageSourceCodexRollout,
			meta.NativeSessionID,
			meta.NativeSessionID,
			resolved,
			now,
			false,
			meta.ParentThreadID,
		); registerErr != nil {
			errs = append(errs, registerErr)
		}
	}
	return errors.Join(errs...)
}

func (c *Collector) reconcilePiFamilyPath(
	ctx context.Context,
	family piFamilyHarness,
	path string,
	sessions []domain.SessionRecord,
) error {
	if family.transcriptName != "" && filepath.Base(path) != family.transcriptName {
		return nil
	}
	resolved, _, _, err := c.validateSourcePath(ctx, family.harness, "", path)
	if err != nil {
		return err
	}
	meta, ok := readPiFamilySessionMeta(ctx, resolved, family)
	if !ok {
		return ctx.Err()
	}
	if sessions == nil {
		sessions, err = c.store.ListAllSessions(ctx)
		if err != nil {
			return err
		}
	}
	var match *domain.SessionRecord
	for _, session := range sessions {
		if session.Harness != family.harness || session.IsTerminated ||
			session.Activity.State == domain.ActivityExited || usageNativeSessionID(session) != meta.ID {
			continue
		}
		if match != nil {
			return nil
		}
		candidate := session
		match = &candidate
	}
	if match == nil && family.bindByWorkspace {
		match = piFamilyWorkspaceMatch(family, meta, sessions)
	}
	if match == nil {
		return nil
	}
	existing, err := c.store.ListUsageBindingsForSession(ctx, match.ID)
	if err != nil {
		return err
	}
	for _, binding := range existing {
		if binding.Harness == family.harness && binding.NativeRootID != meta.ID {
			return nil
		}
	}
	now := c.now().UTC()
	binding, err := c.store.UpsertUsageBinding(ctx, domain.UsageBindingRecord{
		SessionID: match.ID, Harness: family.harness, NativeRootID: meta.ID,
		State: domain.UsageBindingActive, UpdatedAt: now,
	})
	if err != nil {
		return err
	}
	changed, err := c.registerSource(
		ctx, binding, family.kind, meta.ID, "", resolved, now, false,
	)
	if err != nil {
		return err
	}
	if changed {
		c.notifySourceInventory(false)
	}
	return nil
}

const piFamilyWorkspaceClockSkew = 5 * time.Second

func piFamilyWorkspaceMatch(family piFamilyHarness, meta piSessionMeta, sessions []domain.SessionRecord) *domain.SessionRecord {
	started, ok := meta.startedAt()
	if strings.TrimSpace(meta.CWD) == "" || !ok {
		return nil
	}
	var match *domain.SessionRecord
	for _, session := range sessions {
		if session.Harness != family.harness || session.IsTerminated ||
			session.Activity.State == domain.ActivityExited || usageNativeSessionID(session) != "" ||
			started.Before(session.CreatedAt.Add(-piFamilyWorkspaceClockSkew)) ||
			!sameWorkspacePath(meta.CWD, session.Metadata.WorkspacePath) {
			continue
		}
		if match != nil {
			return nil
		}
		candidate := session
		match = &candidate
	}
	return match
}

func (c *Collector) reconcileRetiredCodexClaims(
	ctx context.Context,
	path string,
	meta codexSessionMeta,
	claims []domain.UsageSourceRecord,
	now time.Time,
) error {
	var errs []error
	for _, claim := range claims {
		if claim.SubagentID == "" {
			if meta.NativeSessionID != claim.NativeSessionID || meta.ParentThreadID != "" {
				continue
			}
			bindings, err := c.store.ListUsageBindingsForCodexParent(ctx, claim.NativeSessionID)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			for _, binding := range bindings {
				if binding.ID != claim.BindingID || binding.NativeRootID != claim.NativeSessionID {
					continue
				}
				if _, err := c.registerSourceWithExpectedParent(
					ctx,
					binding,
					domain.UsageSourceCodexRollout,
					claim.NativeSessionID,
					"",
					path,
					now,
					false,
					"",
				); err != nil {
					errs = append(errs, err)
				}
			}
			continue
		}

		storedNativeID, directParentID, ok := codexParserAttribution(claim.ParserStateJSON)
		if !ok || storedNativeID != claim.NativeSessionID || meta.NativeSessionID != claim.NativeSessionID ||
			claim.SubagentID != claim.NativeSessionID ||
			meta.ParentThreadID != directParentID ||
			!validCanonicalUUID(meta.NativeSessionID) ||
			len(directParentID) > maxUsageMetadataBytes ||
			!nativeUsageIDPattern.MatchString(directParentID) {
			continue
		}
		bindings, err := c.store.ListUsageBindingsForCodexParent(ctx, directParentID)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		for _, binding := range bindings {
			if binding.ID != claim.BindingID {
				continue
			}
			sources, err := c.store.ListUsageSourcesForBinding(ctx, binding.ID)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			if !latestCodexSourceDiscovers(sources, directParentID, meta.NativeSessionID) {
				continue
			}
			if _, err := c.registerSourceWithExpectedParent(
				ctx,
				binding,
				domain.UsageSourceCodexRollout,
				claim.NativeSessionID,
				claim.SubagentID,
				path,
				now,
				false,
				directParentID,
			); err != nil {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

func codexParserAttribution(raw string) (string, string, bool) {
	var state struct {
		Version    int                    `json:"version"`
		SourceKind domain.UsageSourceKind `json:"source_kind"`
		Codex      *struct {
			NativeSessionID string `json:"native_session_id"`
			DirectParentID  string `json:"direct_parent_id"`
		} `json:"codex"`
	}
	if json.Unmarshal([]byte(raw), &state) != nil || state.Version != 1 ||
		state.SourceKind != domain.UsageSourceCodexRollout || state.Codex == nil ||
		!nativeUsageIDPattern.MatchString(state.Codex.NativeSessionID) ||
		(state.Codex.DirectParentID != "" && !validCanonicalUUID(state.Codex.DirectParentID)) {
		return "", "", false
	}
	return state.Codex.NativeSessionID, state.Codex.DirectParentID, true
}

func (c *Collector) reconcileBinding(ctx context.Context, binding domain.UsageBindingRecord, now time.Time, scannedFolders map[string]struct{}) error {
	session, ok, err := c.store.GetSession(ctx, binding.SessionID)
	if err != nil || !ok {
		return err
	}
	if session.IsTerminated && binding.State != domain.UsageBindingFinalizing {
		return nil
	}

	targetState := binding.State
	if session.Activity.State == domain.ActivityExited &&
		(binding.State == domain.UsageBindingDiscovering ||
			binding.State == domain.UsageBindingActive ||
			(binding.State == domain.UsageBindingPartial &&
				binding.LastErrorCode == domain.UsageErrorCodexSourceBudgetExceeded)) {
		targetState = domain.UsageBindingFinalizing
	}

	path, err := c.discoverPath(ctx, binding.Harness, binding.NativeRootID, binding.SessionID, session.Metadata.WorkspacePath, false, !finalizingDiscoveryExpired(binding, targetState, now))
	if err != nil {
		return err
	}
	if path == "" {
		if binding.Harness == domain.HarnessCodex {
			if childErr := c.registerDiscoveredCodexChildren(ctx, binding, now); childErr != nil {
				return childErr
			}
		}
		if finalizingDiscoveryExpired(binding, targetState, now) {
			unread, unreadErr := c.hasUnreadUsageSource(ctx, binding.ID)
			if unreadErr != nil {
				return unreadErr
			}
			// Settle with what was collected. A source still waiting to be read,
			// such as a Codex child registered above, keeps the binding
			// finalizing so the pipeline reads it first. A resumed session
			// reactivates a settled binding, so a transcript that appears later
			// is still read.
			if !unread {
				_, err = c.store.UpdateUsageBindingState(
					ctx, binding.ID, domain.UsageBindingPartial, domain.UsageErrorArtifactMissing, now,
				)
				return err
			}
		}
		targetState, lastErrorCode, stateErr := c.preserveCodexBudgetState(
			ctx,
			binding,
			targetState,
			domain.UsageErrorSourceDiscoveryPending,
		)
		if stateErr != nil {
			return stateErr
		}
		_, err = c.store.UpdateUsageBindingState(ctx, binding.ID, targetState, lastErrorCode, now)
		return err
	}
	if targetState == domain.UsageBindingDiscovering {
		targetState = domain.UsageBindingActive
	}

	kind, ok := sourceKindForHarness(binding.Harness)
	if !ok {
		return errors.Errorf("usage: unsupported harness %q", binding.Harness)
	}
	if _, err := c.registerSource(ctx, binding, kind, binding.NativeRootID, "", path, now, false); err != nil {
		return err
	}
	switch binding.Harness {
	case domain.HarnessClaudeCode:
		if err := c.registerDiscoveredClaudeSubagents(ctx, binding, path, now, false); err != nil {
			return err
		}
		// One scan covers all of a session's bindings; a finishing one still scans, as it may get no later pass.
		folder := string(session.ID) + "\x00" + filepath.Dir(path)
		if _, scanned := scannedFolders[folder]; !scanned || targetState == domain.UsageBindingFinalizing {
			if err := c.discoverClaudeContinuations(ctx, binding, session, path, now); err != nil {
				return err
			}
			scannedFolders[folder] = struct{}{}
		}
	case domain.HarnessCodex:
		if err := c.registerDiscoveredCodexChildren(ctx, binding, now); err != nil {
			return err
		}
	case domain.HarnessKimi:
		if err := c.registerDiscoveredKimiAgents(ctx, binding, path, now, false); err != nil {
			return err
		}
	case domain.HarnessQwen:
		if err := c.registerDiscoveredQwenMonths(ctx, binding, now, false); err != nil {
			return err
		}
	}
	lastErrorCode := ""
	if binding.Harness == domain.HarnessCodex &&
		binding.LastErrorCode == domain.UsageErrorSourceDiscoveryPending &&
		targetState == domain.UsageBindingActive &&
		!pathWithinRoot(ctx, path, c.roots.CodexSessions) {
		lastErrorCode = domain.UsageErrorSourceDiscoveryPending
	}
	targetState, lastErrorCode, err = c.preserveCodexBudgetState(
		ctx,
		binding,
		targetState,
		lastErrorCode,
	)
	if err != nil {
		return err
	}
	if _, err := c.store.UpdateUsageBindingState(ctx, binding.ID, targetState, lastErrorCode, now); err != nil {
		return err
	}
	if targetState == domain.UsageBindingFinalizing {
		return c.settleFinalizingBinding(ctx, binding.ID, now)
	}
	return nil
}

// finalizingDiscoveryExpired reports whether a finalizing binding has waited
// out finalizingDiscoveryGrace for its transcript. Writes that change nothing
// are skipped, so UpdatedAt is when the binding started waiting.
func finalizingDiscoveryExpired(binding domain.UsageBindingRecord, targetState domain.UsageBindingState, now time.Time) bool {
	return binding.State == domain.UsageBindingFinalizing &&
		targetState == domain.UsageBindingFinalizing &&
		binding.LastErrorCode == domain.UsageErrorSourceDiscoveryPending &&
		!binding.UpdatedAt.IsZero() &&
		now.Sub(binding.UpdatedAt) >= finalizingDiscoveryGrace
}

// hasUnreadUsageSource reports whether the binding has a source that the
// ingestion pipeline has not finished reading.
func (c *Collector) hasUnreadUsageSource(ctx context.Context, bindingID int64) (bool, error) {
	sources, err := c.store.ListUsageSourcesForBinding(ctx, bindingID)
	if err != nil {
		return false, err
	}
	for _, source := range sources {
		if source.State == domain.UsageSourcePending || source.State == domain.UsageSourceActive {
			return true, nil
		}
	}
	return false, nil
}

func (c *Collector) preserveCodexBudgetState(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	state domain.UsageBindingState,
	errorCode string,
) (domain.UsageBindingState, string, error) {
	if binding.Harness != domain.HarnessCodex {
		return state, errorCode, nil
	}
	current, ok, err := c.store.GetUsageBinding(
		ctx,
		binding.SessionID,
		binding.Harness,
		binding.NativeRootID,
	)
	if err != nil || !ok {
		return state, errorCode, err
	}
	if current.LastErrorCode == domain.UsageErrorCodexSourceBudgetExceeded {
		if state == domain.UsageBindingFinalizing {
			return state, current.LastErrorCode, nil
		}
		return current.State, current.LastErrorCode, nil
	}
	return state, errorCode, nil
}

type usageSourceIdentityKey struct {
	kind            domain.UsageSourceKind
	nativeSessionID string
	fileIdentity    string
}

type bindingSourceInventory struct {
	sources             []*domain.UsageSourceRecord
	byID                map[int64]*domain.UsageSourceRecord
	latestByPath        map[string]*domain.UsageSourceRecord
	latestCodexByNative map[string]*domain.UsageSourceRecord
	byIdentity          map[usageSourceIdentityKey][]*domain.UsageSourceRecord
	codexLogicalIDs     map[string]struct{}
	maxGeneration       int64
}

func newBindingSourceInventory(sources []domain.UsageSourceRecord) *bindingSourceInventory {
	inventory := &bindingSourceInventory{}
	for _, source := range sources {
		inventory.sources = append(inventory.sources, &domain.UsageSourceRecord{})
		*inventory.sources[len(inventory.sources)-1] = source
	}
	inventory.rebuildIndexes()
	return inventory
}

func (i *bindingSourceInventory) rebuildIndexes() {
	i.byID = make(map[int64]*domain.UsageSourceRecord, len(i.sources))
	i.latestByPath = make(map[string]*domain.UsageSourceRecord, len(i.sources))
	i.latestCodexByNative = make(map[string]*domain.UsageSourceRecord, len(i.sources))
	i.byIdentity = make(map[usageSourceIdentityKey][]*domain.UsageSourceRecord, len(i.sources))
	i.codexLogicalIDs = make(map[string]struct{}, len(i.sources))
	i.maxGeneration = 0
	for _, source := range i.sources {
		i.indexSource(source)
	}
}

func (i *bindingSourceInventory) indexSource(source *domain.UsageSourceRecord) {
	if source.ID != 0 {
		i.byID[source.ID] = source
	}
	if source.Generation >= i.maxGeneration {
		i.maxGeneration = source.Generation
	}
	latest := i.latestByPath[source.ArtifactPath]
	if latest == nil || source.Generation > latest.Generation {
		i.latestByPath[source.ArtifactPath] = source
	}
	if source.Kind == domain.UsageSourceCodexRollout && source.NativeSessionID != "" {
		i.codexLogicalIDs[source.NativeSessionID] = struct{}{}
		latest = i.latestCodexByNative[source.NativeSessionID]
		if latest == nil || source.Generation > latest.Generation ||
			(source.Generation == latest.Generation && source.ID > latest.ID) {
			i.latestCodexByNative[source.NativeSessionID] = source
		}
	}
	key := usageSourceIdentityKey{
		kind:            source.Kind,
		nativeSessionID: source.NativeSessionID,
		fileIdentity:    source.FileIdentity,
	}
	i.byIdentity[key] = append(i.byIdentity[key], source)
}

func (i *bindingSourceInventory) add(source domain.UsageSourceRecord) {
	if existing := i.byID[source.ID]; source.ID != 0 && existing != nil {
		*existing = source
		i.rebuildIndexes()
		return
	}
	record := &domain.UsageSourceRecord{}
	*record = source
	i.sources = append(i.sources, record)
	i.indexSource(record)
}

func (i *bindingSourceInventory) identityMatch(
	kind domain.UsageSourceKind,
	nativeSessionID string,
	fileIdentity string,
	size int64,
) *domain.UsageSourceRecord {
	key := usageSourceIdentityKey{
		kind:            kind,
		nativeSessionID: nativeSessionID,
		fileIdentity:    fileIdentity,
	}
	var match *domain.UsageSourceRecord
	for _, source := range i.byIdentity[key] {
		if size >= source.ByteOffset && (match == nil || source.Generation > match.Generation) {
			match = source
		}
	}
	return match
}

func (i *bindingSourceInventory) markState(
	id int64,
	state domain.UsageSourceState,
	errorCode string,
	now time.Time,
) {
	if source := i.byID[id]; source != nil {
		source.State = state
		source.LastErrorCode = errorCode
		source.NextRetryAt = nil
		source.UpdatedAt = now
	}
}

func (i *bindingSourceInventory) reactivate(id int64, now time.Time) {
	if source := i.byID[id]; source != nil {
		source.State = domain.UsageSourceActive
		source.FailureCount = 0
		source.NextRetryAt = nil
		source.LastErrorCode = ""
		source.UpdatedAt = now
	}
}

func (i *bindingSourceInventory) snapshot() []domain.UsageSourceRecord {
	sources := make([]domain.UsageSourceRecord, 0, len(i.sources))
	for _, source := range i.sources {
		sources = append(sources, *source)
	}
	return sources
}

func (c *Collector) registerSource(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	kind domain.UsageSourceKind,
	nativeSessionID string,
	subagentID string,
	path string,
	now time.Time,
	reactivateExisting bool,
) (bool, error) {
	expectedParentID := ""
	if kind == domain.UsageSourceCodexRollout && subagentID != "" {
		expectedParentID = binding.NativeRootID
	}
	return c.registerSourceWithExpectedParent(
		ctx,
		binding,
		kind,
		nativeSessionID,
		subagentID,
		path,
		now,
		reactivateExisting,
		expectedParentID,
	)
}

func (c *Collector) registerHookSource(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	kind domain.UsageSourceKind,
	nativeSessionID string,
	subagentID string,
	artifact validatedSourceArtifact,
	now time.Time,
	reactivateExisting bool,
	deleteAfterIngest bool,
	revokeDisposable bool,
) (bool, error) {
	expectedParentID := ""
	if kind == domain.UsageSourceCodexRollout && subagentID != "" {
		expectedParentID = binding.NativeRootID
	}
	if err := c.validateSourceAttribution(
		ctx,
		binding,
		kind,
		nativeSessionID,
		subagentID,
		artifact.path,
		expectedParentID,
	); err != nil {
		return false, err
	}
	if revokeDisposable && kind == domain.UsageSourceClaudeMain {
		if disposableStore, ok := c.store.(disposableUsageSourceStore); ok {
			if retainErr := disposableStore.RetainDisposableUsageSourcesByPath(ctx, artifact.path, now); retainErr != nil {
				return false, retainErr
			}
			if retainErr := disposableStore.RetainDisposableUsageSourcesByNativeID(ctx, binding.Harness, nativeSessionID, now); retainErr != nil {
				return false, retainErr
			}
		}
	}
	sources, err := c.store.ListUsageSourcesForBinding(ctx, binding.ID)
	if err != nil {
		return false, err
	}
	return c.registerValidatedSource(
		ctx,
		binding,
		kind,
		nativeSessionID,
		subagentID,
		expectedParentID,
		artifact.path,
		artifact.identity,
		artifact.size,
		now,
		reactivateExisting,
		deleteAfterIngest,
		newBindingSourceInventory(sources),
	)
}

func (c *Collector) registerSourceWithExpectedParent(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	kind domain.UsageSourceKind,
	nativeSessionID string,
	subagentID string,
	path string,
	now time.Time,
	reactivateExisting bool,
	expectedParentID string,
) (bool, error) {
	resolved, identity, size, err := c.validateSourcePath(ctx, binding.Harness, binding.SessionID, path)
	if err != nil {
		return false, err
	}
	if err := c.validateSourceAttribution(
		ctx,
		binding,
		kind,
		nativeSessionID,
		subagentID,
		resolved,
		expectedParentID,
	); err != nil {
		return false, err
	}
	sources, err := c.store.ListUsageSourcesForBinding(ctx, binding.ID)
	if err != nil {
		return false, err
	}
	return c.registerValidatedSource(
		ctx,
		binding,
		kind,
		nativeSessionID,
		subagentID,
		expectedParentID,
		resolved,
		identity,
		size,
		now,
		reactivateExisting,
		false,
		newBindingSourceInventory(sources),
	)
}

func (c *Collector) registerSourceWithInventory(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	kind domain.UsageSourceKind,
	nativeSessionID string,
	subagentID string,
	path string,
	now time.Time,
	reactivateExisting bool,
	inventory *bindingSourceInventory,
	expectedParentID string,
) (bool, error) {
	resolved, identity, size, err := c.validateSourcePath(ctx, binding.Harness, binding.SessionID, path)
	if err != nil {
		return false, err
	}
	if err := c.validateSourceAttribution(
		ctx,
		binding,
		kind,
		nativeSessionID,
		subagentID,
		resolved,
		expectedParentID,
	); err != nil {
		return false, err
	}
	return c.registerValidatedSource(
		ctx,
		binding,
		kind,
		nativeSessionID,
		subagentID,
		expectedParentID,
		resolved,
		identity,
		size,
		now,
		reactivateExisting,
		false,
		inventory,
	)
}

func (c *Collector) registerValidatedSource(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	kind domain.UsageSourceKind,
	nativeSessionID string,
	subagentID string,
	directParentID string,
	resolved string,
	identity string,
	size int64,
	now time.Time,
	reactivateExisting bool,
	deleteAfterIngest bool,
	inventory *bindingSourceInventory,
) (bool, error) {
	if c.codexSourceBudgetExceeded(inventory, kind, nativeSessionID, subagentID) {
		state := binding.State
		if state == domain.UsageBindingDiscovering || state == domain.UsageBindingActive {
			state = domain.UsageBindingPartial
		}
		_, err := c.store.UpdateUsageBindingState(
			ctx,
			binding.ID,
			state,
			domain.UsageErrorCodexSourceBudgetExceeded,
			now,
		)
		return false, err
	}
	latest := inventory.latestByPath[resolved]
	latestNative := inventory.latestCodexByNative[nativeSessionID]
	identityMatch := inventory.identityMatch(kind, nativeSessionID, identity, size)
	generation := inventory.maxGeneration
	if latest != nil && latest.FileIdentity == identity && size >= latest.ByteOffset &&
		latest.LastErrorCode != domain.UsageErrorArtifactReplaced {
		if reactivateExisting || latest.State == domain.UsageSourceError {
			changed, err := c.store.ReactivateUsageSource(ctx, latest.ID, now)
			if err == nil && changed {
				inventory.reactivate(latest.ID, now)
			}
			return changed, err
		}
		return false, nil
	}
	if len(inventory.sources) > 0 {
		generation++
	}
	var replaced *domain.UsageSourceRecord
	switch {
	case latest != nil:
		replaced = latest
	case kind == domain.UsageSourceCodexRollout && latestNative != nil:
		replaced = latestNative
	case identityMatch != nil:
		replaced = identityMatch
	}
	record := domain.UsageSourceRecord{
		BindingID:       binding.ID,
		Kind:            kind,
		NativeSessionID: nativeSessionID,
		SubagentID:      subagentID,
		ArtifactPath:    resolved,
		FileIdentity:    identity,
		Generation:      generation,
		State:           domain.UsageSourcePending,
		UpdatedAt:       now,
	}
	if kind == domain.UsageSourceCodexRollout {
		state, err := initialCodexParserState(nativeSessionID, directParentID)
		if err != nil {
			return false, err
		}
		record.ParserStateJSON = state
	}
	if latest == nil && identityMatch != nil {
		resumeState := true
		if kind == domain.UsageSourceCodexRollout {
			storedNativeID, storedParentID, ok := codexParserAttribution(identityMatch.ParserStateJSON)
			resumeState = ok && storedNativeID == nativeSessionID && storedParentID == directParentID
		}
		if resumeState {
			record.ByteOffset = identityMatch.ByteOffset
			record.ParserStateJSON = identityMatch.ParserStateJSON
		}
	}
	var inserted domain.UsageSourceRecord
	var err error
	if replaced != nil {
		inserted, err = c.store.ReplaceUsageSource(ctx, replaced.ID, domain.UsageErrorArtifactReplaced, record, now)
	} else if disposableStore, ok := c.store.(disposableUsageSourceStore); ok &&
		kind == domain.UsageSourceClaudeMain && deleteAfterIngest &&
		latest == nil && replaced == nil && identityMatch == nil {
		inserted, err = disposableStore.InsertDisposableUsageSource(ctx, record, now)
	} else {
		inserted, err = c.store.InsertUsageSource(ctx, record)
	}
	if err != nil {
		return false, err
	}
	if replaced != nil {
		inventory.markState(replaced.ID, domain.UsageSourceComplete, domain.UsageErrorArtifactReplaced, now)
	}
	inventory.add(inserted)
	return true, nil
}

func initialCodexParserState(nativeSessionID, directParentID string) (string, error) {
	state := struct {
		Version    int                    `json:"version"`
		SourceKind domain.UsageSourceKind `json:"source_kind"`
		Integrity  struct{}               `json:"integrity"`
		Codex      struct {
			Baseline            struct{} `json:"baseline"`
			NativeSessionID     string   `json:"native_session_id"`
			DirectParentID      string   `json:"direct_parent_id,omitempty"`
			PendingSpawnCallIDs []string `json:"pending_spawn_call_ids"`
			DiscoveredChildIDs  []string `json:"discovered_child_ids"`
		} `json:"codex"`
	}{
		Version:    1,
		SourceKind: domain.UsageSourceCodexRollout,
	}
	state.Codex.NativeSessionID = nativeSessionID
	state.Codex.DirectParentID = directParentID
	state.Codex.PendingSpawnCallIDs = []string{}
	state.Codex.DiscoveredChildIDs = []string{}
	encoded, err := json.Marshal(state)
	if err != nil {
		return "", errors.Errorf("encode Codex parser state: %w", err)
	}
	return string(encoded), nil
}

type disposableUsageSourceStore interface {
	InsertDisposableUsageSource(context.Context, domain.UsageSourceRecord, time.Time) (domain.UsageSourceRecord, error)
	GetUsageDisposableSource(context.Context, int64) (domain.UsageDisposableSource, bool, error)
	RetainDisposableUsageSourcesByPath(context.Context, string, time.Time) error
	RetainDisposableUsageSourcesByNativeID(context.Context, domain.AgentHarness, string, time.Time) error
}

func (c *Collector) completedDisposableClaudeBinding(ctx context.Context, binding domain.UsageBindingRecord) (bool, error) {
	if binding.Harness != domain.HarnessClaudeCode ||
		(binding.State != domain.UsageBindingComplete && binding.State != domain.UsageBindingPartial) {
		return false, nil
	}
	return c.allCompleteDisposableClaudeSources(ctx, binding.ID)
}

func (c *Collector) allCompleteDisposableClaudeSources(ctx context.Context, bindingID int64) (bool, error) {
	disposableStore, ok := c.store.(disposableUsageSourceStore)
	if !ok {
		return false, nil
	}
	sources, err := c.store.ListUsageSourcesForBinding(ctx, bindingID)
	if err != nil {
		return false, err
	}
	if len(sources) == 0 {
		return false, nil
	}
	for _, source := range sources {
		if source.State != domain.UsageSourceComplete || source.Kind != domain.UsageSourceClaudeMain {
			return false, nil
		}
		disp, found, err := disposableStore.GetUsageDisposableSource(ctx, source.ID)
		if err != nil {
			return false, err
		}
		if !found || disp.HadConflict || disp.CleanupState == domain.UsageDisposableRetained {
			return false, nil
		}
	}
	return true, nil
}

func (c *Collector) codexSourceBudgetExceeded(
	inventory *bindingSourceInventory,
	kind domain.UsageSourceKind,
	nativeSessionID string,
	subagentID string,
) bool {
	if kind != domain.UsageSourceCodexRollout || nativeSessionID == "" || subagentID == "" {
		return false
	}
	if _, exists := inventory.codexLogicalIDs[nativeSessionID]; exists {
		return false
	}
	return len(inventory.codexLogicalIDs) >= c.codexLogicalSourceLimit
}

// maxClaudeContinuationScanBytes bounds the size of one transcript record that
// is parsed while extracting its session id and cwd.
const maxClaudeContinuationScanBytes = 256 << 10

// maxClaudeContinuationScanTotalBytes bounds the total bytes read per
// candidate, so a pathological run-on record cannot make the scan unbounded.
const maxClaudeContinuationScanTotalBytes = 8 << 20

// maxClaudeContinuationScanRecords bounds the leading-record window.
const maxClaudeContinuationScanRecords = 128

// discoverClaudeContinuations registers resume transcripts that Claude Code
// wrote beside an already-registered transcript without ever emitting an AO
// hook: `claude --resume` continues the conversation in a new native session
// file inside the same project directory, and nothing else in the pipeline
// learns about it, so all post-resume usage would stay invisible forever. A
// transcript's recorded cwd identifies its AO session, except that a subagent
// shares its parent's folder: a transcript another session runs is left to it.
func (c *Collector) discoverClaudeContinuations(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	session domain.SessionRecord,
	mainPath string,
	now time.Time,
) error {
	workspace := strings.TrimSpace(session.Metadata.WorkspacePath)
	if workspace == "" {
		return nil
	}
	candidates, err := filepath.Glob(filepath.Join(filepath.Dir(mainPath), "*.jsonl"))
	if err != nil {
		return err
	}
	if len(candidates) > maxClaudeContinuationScanRecords {
		candidates = candidates[:maxClaudeContinuationScanRecords]
	}
	known, err := c.store.ListUsageSourcesForBinding(ctx, binding.ID)
	if err != nil {
		return err
	}
	knownPaths := make(map[string]struct{}, len(known))
	for _, source := range known {
		knownPaths[source.ArtifactPath] = struct{}{}
	}
	var otherNativeIDs map[string]struct{}
	var errs []error
	for _, candidate := range candidates {
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, ok := knownPaths[candidate]; ok {
			continue
		}
		// registerSource re-validates authoritatively; this pre-check only
		// keeps one unreadable candidate from aborting the whole scan.
		resolved, _, _, err := c.validateSourcePath(ctx, domain.HarnessClaudeCode, "", candidate)
		if err != nil {
			continue
		}
		claimed, err := c.store.HasUsageSourceByPath(ctx, resolved)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if claimed {
			continue
		}
		nativeID, cwd, ok := readClaudeTranscriptMeta(ctx, resolved)
		if !ok || !nativeUsageIDPattern.MatchString(nativeID) || !sameWorkspacePath(cwd, workspace) {
			continue
		}
		if filepath.Base(resolved) != nativeID+".jsonl" {
			// validateSourceAttribution rejects a claude_main source whose file
			// name does not carry the native id, so upserting the binding first
			// would strand a zero-source binding and fail every reconcile pass.
			continue
		}
		if otherNativeIDs == nil {
			if otherNativeIDs, err = c.otherNativeSessionIDs(ctx, session.ID); err != nil {
				return errors.Join(append(errs, err)...)
			}
		}
		if _, other := otherNativeIDs[nativeID]; other {
			continue
		}
		newBinding, err := c.upsertContinuationBinding(ctx, session, binding.Harness, nativeID, now)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		if _, err := c.registerSource(
			ctx,
			newBinding,
			domain.UsageSourceClaudeMain,
			nativeID,
			"",
			resolved,
			now,
			false,
		); err != nil {
			errs = append(errs, err)
			continue
		}
		if err := c.registerDiscoveredClaudeSubagents(ctx, newBinding, resolved, now, false); err != nil {
			errs = append(errs, err)
			continue
		}
		if newBinding.State == domain.UsageBindingFinalizing {
			if err := c.settleFinalizingBinding(ctx, newBinding.ID, now); err != nil {
				errs = append(errs, err)
			}
		}
		c.logger.Info("usage continuation source registered",
			"session", session.ID, "native_root_id", nativeID, "path", resolved)
	}
	return errors.Join(errs...)
}

func (c *Collector) upsertContinuationBinding(
	ctx context.Context,
	session domain.SessionRecord,
	harness domain.AgentHarness,
	nativeID string,
	now time.Time,
) (domain.UsageBindingRecord, error) {
	existing, exists, err := c.store.GetUsageBinding(ctx, session.ID, harness, nativeID)
	if err != nil {
		return domain.UsageBindingRecord{}, err
	}
	if exists {
		// Preserve state and provider evidence already recorded for this
		// native session; only the source registration below matters here.
		return existing, nil
	}
	state := domain.UsageBindingActive
	if session.IsTerminated || session.Activity.State == domain.ActivityExited {
		state = domain.UsageBindingFinalizing
	}
	return c.store.UpsertUsageBinding(ctx, domain.UsageBindingRecord{
		SessionID:    session.ID,
		Harness:      harness,
		NativeRootID: nativeID,
		State:        state,
		UpdatedAt:    now,
	})
}

type claudeTranscriptMetaRecord struct {
	SessionID string `json:"sessionId"`
	Cwd       string `json:"cwd"`
}

// readClaudeTranscriptMeta extracts the native session id and working directory
// from a bounded window of leading records. sessionId is present on every
// transcript record but cwd first appears on user/assistant records, so the
// first line alone is not enough. A record larger than maxClaudeContinuationScanBytes
// is drained and skipped instead of aborting the scan: a transcript that opens
// with a large paste or tool result must not become permanently undiscoverable.
func readClaudeTranscriptMeta(ctx context.Context, path string) (string, string, bool) {
	file, err := os.Open(path)
	if err != nil {
		return "", "", false
	}
	defer func() { _ = file.Close() }()
	return readClaudeTranscriptMetaFromFile(ctx, file)
}

func readClaudeTranscriptMetaAndIdentity(ctx context.Context, path string) (string, string, string, bool) {
	file, err := os.Open(path)
	if err != nil {
		return "", "", "", false
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return "", "", "", false
	}
	identity, err := SourceIdentityFromFile(file)
	if err != nil {
		return "", "", "", false
	}
	sessionID, cwd, ok := readClaudeTranscriptMetaFromFile(ctx, file)
	if !ok {
		return "", "", "", false
	}
	return sessionID, cwd, identity, true
}

func readClaudeTranscriptMetaFromFile(ctx context.Context, file *os.File) (string, string, bool) {
	reader := bufio.NewReader(io.LimitReader(file, maxClaudeContinuationScanTotalBytes))
	sessionID := ""
	cwd := ""
	for scanned := 0; scanned < maxClaudeContinuationScanRecords; {
		if err := ctx.Err(); err != nil {
			return "", "", false
		}
		line, readErr := reader.ReadBytes('\n')
		if len(line) > 0 && len(line) <= maxClaudeContinuationScanBytes {
			scanned++
			var record claudeTranscriptMetaRecord
			if json.Unmarshal(line, &record) == nil {
				if sessionID == "" {
					sessionID = strings.TrimSpace(record.SessionID)
				}
				if cwd == "" {
					cwd = strings.TrimSpace(record.Cwd)
				}
			}
		}
		if sessionID != "" && cwd != "" {
			return sessionID, cwd, true
		}
		if readErr != nil {
			break
		}
	}
	return "", "", false
}

func (c *Collector) otherNativeSessionIDs(ctx context.Context, id domain.SessionID) (map[string]struct{}, error) {
	sessions, err := c.store.ListAllSessions(ctx)
	if err != nil {
		return nil, err
	}
	ids := make(map[string]struct{}, len(sessions))
	for _, session := range sessions {
		if session.ID != id {
			ids[usageNativeSessionID(session)] = struct{}{}
		}
	}
	return ids, nil
}

// sameWorkspacePath compares the transcript's recorded cwd with the session
// workspace after cleaning, falling back to symlink resolution when the direct
// comparison misses.
func sameWorkspacePath(cwd, workspace string) bool {
	cwd = strings.TrimSpace(cwd)
	workspace = strings.TrimSpace(workspace)
	if cwd == "" || workspace == "" {
		return false
	}
	if filepath.Clean(cwd) == filepath.Clean(workspace) {
		return true
	}
	resolvedCwd, cwdErr := filepath.EvalSymlinks(filepath.Clean(cwd))
	resolvedWorkspace, workspaceErr := filepath.EvalSymlinks(filepath.Clean(workspace))
	return cwdErr == nil && workspaceErr == nil && resolvedCwd == resolvedWorkspace
}

func (c *Collector) registerDiscoveredClaudeSubagents(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	mainPath string,
	now time.Time,
	reactivateExisting bool,
) error {
	var errs []error
	paths, err := discoverClaudeSubagentPaths(ctx, mainPath)
	if err != nil {
		return err
	}
	for _, path := range paths {
		name := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
		subagentID := strings.TrimPrefix(name, "agent-")
		if _, err := c.registerSource(
			ctx,
			binding,
			domain.UsageSourceClaudeSubagent,
			binding.NativeRootID,
			boundedUsageMetadata(subagentID),
			path,
			now,
			reactivateExisting,
		); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (c *Collector) registerDiscoveredKimiAgents(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	mainPath string,
	now time.Time,
	reactivateExisting bool,
) error {
	sessionDir := filepath.Dir(filepath.Dir(filepath.Dir(mainPath)))
	paths, err := filepath.Glob(filepath.Join(sessionDir, "agents", "*", "wire.jsonl"))
	if err != nil {
		return err
	}
	sort.Strings(paths)
	var errs []error
	for _, path := range paths {
		if err := ctx.Err(); err != nil {
			return err
		}
		agentID := boundedUsageMetadata(filepath.Base(filepath.Dir(path)))
		if agentID == "" || !nativeUsageIDPattern.MatchString(agentID) {
			continue
		}
		subagentID := agentID
		if agentID == "main" {
			subagentID = ""
		}
		if _, err := c.registerSource(
			ctx,
			binding,
			domain.UsageSourceKimiWire,
			binding.NativeRootID,
			subagentID,
			path,
			now,
			reactivateExisting,
		); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func (c *Collector) registerDiscoveredQwenMonths(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	now time.Time,
	reactivateExisting bool,
) error {
	root, err := c.qwenUsageRoot(ctx, binding.SessionID)
	if err != nil {
		return err
	}
	months, err := qwenMonthFiles(ctx, root)
	if err != nil {
		return err
	}
	var errs []error
	for _, path := range months {
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, err := c.registerSource(
			ctx,
			binding,
			domain.UsageSourceQwenMonthly,
			binding.NativeRootID,
			"",
			path,
			now,
			reactivateExisting,
		); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

func discoverClaudeSubagentPaths(ctx context.Context, mainPath string) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	base := strings.TrimSuffix(mainPath, filepath.Ext(mainPath))
	pattern := filepath.Join(base, "subagents", "agent-*.jsonl")
	paths, err := filepath.Glob(pattern)
	if err != nil {
		return nil, err
	}
	type candidate struct {
		path string
		mod  time.Time
	}
	candidates := make([]candidate, 0, len(paths))
	for _, path := range paths {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if info, statErr := os.Stat(path); statErr == nil && info.Mode().IsRegular() {
			candidates = append(candidates, candidate{path: path, mod: info.ModTime()})
		}
	}
	sort.Slice(candidates, func(i, j int) bool { return candidates[i].mod.Before(candidates[j].mod) })
	result := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		result = append(result, candidate.path)
	}
	return result, nil
}

func (c *Collector) registerDiscoveredCodexChildren(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	now time.Time,
) error {
	sources, err := c.store.ListUsageSourcesForBinding(ctx, binding.ID)
	if err != nil {
		return err
	}
	return c.registerDiscoveredCodexChildrenWithInventory(
		ctx,
		binding,
		now,
		newBindingSourceInventory(sources),
	)
}

func (c *Collector) registerDiscoveredCodexChildrenWithInventory(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	now time.Time,
	inventory *bindingSourceInventory,
) error {
	sources := latestCodexSourcesByNativeSession(inventory.snapshot())
	seen := make(map[string]struct{})
	var errs []error
	for _, source := range sources {
		if source.Kind != domain.UsageSourceCodexRollout || source.NativeSessionID == "" {
			continue
		}
		for _, childID := range discoveredCodexChildIDs(source.ParserStateJSON) {
			key := source.NativeSessionID + "\x00" + childID
			if _, ok := seen[key]; ok {
				continue
			}
			seen[key] = struct{}{}
			path, err := c.discoverCodexPath(ctx, childID, source.NativeSessionID)
			if err != nil {
				errs = append(errs, err)
				continue
			}
			if path == "" {
				continue
			}
			if _, err := c.registerSourceWithInventory(
				ctx,
				binding,
				domain.UsageSourceCodexRollout,
				childID,
				childID,
				path,
				now,
				false,
				inventory,
				source.NativeSessionID,
			); err != nil {
				errs = append(errs, err)
			}
		}
	}
	return errors.Join(errs...)
}

func latestCodexSourcesByNativeSession(sources []domain.UsageSourceRecord) []domain.UsageSourceRecord {
	latest := make(map[string]domain.UsageSourceRecord)
	for _, source := range sources {
		if source.Kind != domain.UsageSourceCodexRollout || source.NativeSessionID == "" {
			continue
		}
		current, ok := latest[source.NativeSessionID]
		if !ok || source.Generation > current.Generation ||
			(source.Generation == current.Generation && source.ID > current.ID) {
			latest[source.NativeSessionID] = source
		}
	}
	result := make([]domain.UsageSourceRecord, 0, len(latest))
	for _, source := range latest {
		result = append(result, source)
	}
	sort.Slice(result, func(i, j int) bool {
		if result[i].Generation != result[j].Generation {
			return result[i].Generation < result[j].Generation
		}
		return result[i].ID < result[j].ID
	})
	return result
}

func latestCodexSourceDiscovers(sources []domain.UsageSourceRecord, parentID, childID string) bool {
	for _, source := range latestCodexSourcesByNativeSession(sources) {
		if source.NativeSessionID == parentID && slices.Contains(discoveredCodexChildIDs(source.ParserStateJSON), childID) {
			return true
		}
	}
	return false
}

func discoveredCodexChildIDs(raw string) []string {
	var state struct {
		Version    int                    `json:"version"`
		SourceKind domain.UsageSourceKind `json:"source_kind"`
		Codex      *struct {
			DiscoveredChildIDs []string `json:"discovered_child_ids"`
		} `json:"codex"`
	}
	if json.Unmarshal([]byte(raw), &state) != nil || state.Version != 1 ||
		state.SourceKind != domain.UsageSourceCodexRollout || state.Codex == nil {
		return nil
	}
	seen := make(map[string]struct{}, len(state.Codex.DiscoveredChildIDs))
	result := make([]string, 0, len(state.Codex.DiscoveredChildIDs))
	for _, childID := range state.Codex.DiscoveredChildIDs {
		if len(result) >= maxCodexChildIDs {
			break
		}
		parsed, err := uuid.Parse(childID)
		if err != nil || parsed.String() != childID || len(childID) > maxUsageMetadataBytes {
			continue
		}
		if _, ok := seen[childID]; ok {
			continue
		}
		seen[childID] = struct{}{}
		result = append(result, childID)
	}
	return result
}

func (c *Collector) settleFinalizingBinding(ctx context.Context, bindingID int64, now time.Time) error {
	_, err := c.store.CompleteUsageBindingIfSettled(ctx, bindingID, now)
	return err
}

func (c *Collector) reactivateBinding(ctx context.Context, binding domain.UsageBindingRecord, now time.Time) (bool, error) {
	state := domain.UsageBindingActive
	errorCode := ""
	if binding.LastErrorCode == domain.UsageErrorCodexSourceBudgetExceeded {
		errorCode = binding.LastErrorCode
		state = domain.UsageBindingPartial
	}
	if _, err := c.store.UpdateUsageBindingState(ctx, binding.ID, state, errorCode, now); err != nil {
		return false, err
	}
	return c.reactivateLatestSources(ctx, binding.ID, now)
}

func (c *Collector) reactivateLatestSources(ctx context.Context, bindingID int64, now time.Time) (bool, error) {
	sources, err := c.store.ListUsageSourcesForBinding(ctx, bindingID)
	if err != nil {
		return false, err
	}
	latestByPath := make(map[string]domain.UsageSourceRecord)
	for _, source := range sources {
		key := source.ArtifactPath
		if source.Kind == domain.UsageSourceCodexRollout && source.NativeSessionID != "" {
			key = string(source.Kind) + "\x00" + source.NativeSessionID
		}
		latest, ok := latestByPath[key]
		if !ok || source.Generation > latest.Generation ||
			(source.Generation == latest.Generation && source.ID > latest.ID) {
			latestByPath[key] = source
		}
	}
	changed := false
	for _, source := range latestByPath {
		sourceChanged, err := c.store.ReactivateUsageSource(ctx, source.ID, now)
		if err != nil {
			return false, err
		}
		changed = changed || sourceChanged
	}
	return changed, nil
}

func (c *Collector) finalizeSession(ctx context.Context, sessionID domain.SessionID, now time.Time) error {
	bindings, err := c.store.ListUsageBindingsForSession(ctx, sessionID)
	if err != nil {
		return err
	}
	for _, binding := range bindings {
		skip, err := c.completedDisposableClaudeBinding(ctx, binding)
		if err != nil {
			return err
		}
		if skip {
			continue
		}
		errorCode := ""
		if binding.LastErrorCode == domain.UsageErrorCodexSourceBudgetExceeded {
			errorCode = binding.LastErrorCode
		}
		if _, err := c.store.UpdateUsageBindingState(ctx, binding.ID, domain.UsageBindingFinalizing, errorCode, now); err != nil {
			return err
		}
		if _, err := c.reactivateLatestSources(ctx, binding.ID, now); err != nil {
			return err
		}
	}
	return nil
}

func (c *Collector) validateSourcePath(ctx context.Context, harness domain.AgentHarness, sessionID domain.SessionID, path string) (string, string, int64, error) {
	if err := ctx.Err(); err != nil {
		return "", "", 0, err
	}
	if len(path) > maxUsagePathBytes {
		return "", "", 0, errors.New(domain.UsageErrorArtifactPathRejected)
	}
	wantExt, whole, pinnedIdentity := ".jsonl", false, ""
	switch harness {
	case domain.HarnessGoose, domain.HarnessOpenCode, domain.HarnessKilocode, domain.HarnessAgy:
		wantExt, whole = ".db", true
	case domain.HarnessGrok:
		wantExt, whole, pinnedIdentity = ".json", true, grokSnapshotIdentity
	case domain.HarnessDeepSeek:
		wantExt, whole, pinnedIdentity = ".zstd", true, deepseekSnapshotIdentity
	}
	if !filepath.IsAbs(path) || strings.ToLower(filepath.Ext(path)) != wantExt {
		return "", "", 0, errors.New(domain.UsageErrorArtifactPathRejected)
	}
	resolved, err := filepath.EvalSymlinks(filepath.Clean(path))
	if err != nil {
		return "", "", 0, errors.New(domain.UsageErrorArtifactMissing)
	}
	if err := ctx.Err(); err != nil {
		return "", "", 0, err
	}
	info, err := os.Stat(resolved)
	if err != nil || !info.Mode().IsRegular() {
		return "", "", 0, errors.New(domain.UsageErrorArtifactMissing)
	}
	roots := c.allowedRoots(harness)
	if harness == domain.HarnessQwen {
		root, rootErr := c.qwenUsageRoot(ctx, sessionID)
		if rootErr != nil {
			return "", "", 0, rootErr
		}
		roots = []string{root}
	}
	allowed := false
	for _, root := range roots {
		if root == "" {
			continue
		}
		resolvedRoot, rootErr := filepath.EvalSymlinks(filepath.Clean(root))
		if rootErr != nil {
			continue
		}
		rel, relErr := filepath.Rel(resolvedRoot, resolved)
		if relErr == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			allowed = true
			break
		}
	}
	if !allowed {
		return "", "", 0, errors.New(domain.UsageErrorArtifactPathRejected)
	}
	identity, err := SourceIdentity(ctx, resolved)
	if err != nil {
		return "", "", 0, err
	}
	if !whole {
		return resolved, identity, info.Size(), nil
	}
	if pinnedIdentity != "" {
		identity = pinnedIdentity
	}
	return resolved, identity, math.MaxInt64, nil
}

func validateSourceAttribution(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	kind domain.UsageSourceKind,
	nativeSessionID string,
	subagentID string,
	resolved string,
	expectedParentID string,
) error {
	rejected := func() error { return errors.New(domain.UsageErrorArtifactPathRejected) }
	switch kind {
	case domain.UsageSourceCodexRollout:
		if binding.Harness != domain.HarnessCodex {
			return rejected()
		}
		meta, ok := readCodexSessionMeta(resolved)
		if !ok || meta.NativeSessionID != nativeSessionID {
			return rejected()
		}
		if subagentID == "" {
			if meta.ParentThreadID != "" {
				return rejected()
			}
		} else if subagentID != nativeSessionID || expectedParentID == "" || meta.ParentThreadID != expectedParentID {
			return rejected()
		}
	case domain.UsageSourceClaudeMain:
		if binding.Harness != domain.HarnessClaudeCode || nativeSessionID != binding.NativeRootID ||
			filepath.Base(resolved) != nativeSessionID+".jsonl" {
			return rejected()
		}
	case domain.UsageSourceClaudeSubagent:
		subagentsDir := filepath.Dir(resolved)
		rootSessionDir := filepath.Dir(subagentsDir)
		if binding.Harness != domain.HarnessClaudeCode || nativeSessionID != binding.NativeRootID ||
			subagentID == "" || filepath.Base(subagentsDir) != "subagents" ||
			filepath.Base(rootSessionDir) != binding.NativeRootID ||
			filepath.Base(resolved) != "agent-"+subagentID+".jsonl" {
			return rejected()
		}
	case domain.UsageSourceKimiWire:
		agentDir := filepath.Dir(resolved)
		agentsDir := filepath.Dir(agentDir)
		sessionDir := filepath.Dir(agentsDir)
		agentID := filepath.Base(agentDir)
		wantSubagent := agentID
		if agentID == "main" {
			wantSubagent = ""
		}
		if binding.Harness != domain.HarnessKimi || nativeSessionID != binding.NativeRootID ||
			filepath.Base(resolved) != "wire.jsonl" || filepath.Base(agentsDir) != "agents" ||
			filepath.Base(sessionDir) != binding.NativeRootID || subagentID != wantSubagent {
			return rejected()
		}
	case domain.UsageSourcePiSession, domain.UsageSourceOMPSession, domain.UsageSourceKimchiSession,
		domain.UsageSourcePrimeAgentSession, domain.UsageSourceDeepSeekSession:
		family, known := piFamilyForKind(kind)
		meta, ok := readPiFamilySessionMeta(ctx, resolved, family)
		if !known || binding.Harness != family.harness || nativeSessionID != binding.NativeRootID ||
			subagentID != "" || !ok || meta.ID != nativeSessionID ||
			family.transcriptName != "" && filepath.Base(resolved) != family.transcriptName {
			return rejected()
		}
	case domain.UsageSourceQwenMonthly:
		if binding.Harness != domain.HarnessQwen || nativeSessionID != binding.NativeRootID ||
			subagentID != "" || !qwenUsageFilename(filepath.Base(resolved)) {
			return rejected()
		}
	case domain.UsageSourceGooseLedger:
		if binding.Harness != domain.HarnessGoose || nativeSessionID != binding.NativeRootID ||
			subagentID != "" || filepath.Base(resolved) != gooseSessionsDBName {
			return rejected()
		}
	case domain.UsageSourceOpenCodeDB:
		if binding.Harness != domain.HarnessOpenCode || nativeSessionID != binding.NativeRootID ||
			subagentID != "" || !openCodeFamilyDBName(filepath.Base(resolved), openCodeApp) {
			return rejected()
		}
	case domain.UsageSourceAgyConversation:
		if binding.Harness != domain.HarnessAgy || nativeSessionID != binding.NativeRootID ||
			subagentID != "" || filepath.Base(resolved) != nativeSessionID+".db" {
			return rejected()
		}
	case domain.UsageSourceKiloDB:
		if binding.Harness != domain.HarnessKilocode || nativeSessionID != binding.NativeRootID ||
			subagentID != "" || !openCodeFamilyDBName(filepath.Base(resolved), kiloApp) {
			return rejected()
		}
	case domain.UsageSourceGrokUsage:
		if binding.Harness != domain.HarnessGrok || nativeSessionID != binding.NativeRootID ||
			subagentID != "" || filepath.Base(resolved) != grokUsageFileName ||
			filepath.Base(filepath.Dir(resolved)) != nativeSessionID {
			return rejected()
		}
	default:
		return rejected()
	}
	return nil
}

func (c *Collector) validateSourceAttribution(
	ctx context.Context,
	binding domain.UsageBindingRecord,
	kind domain.UsageSourceKind,
	nativeSessionID string,
	subagentID string,
	resolved string,
	expectedParentID string,
) error {
	if err := validateSourceAttribution(
		ctx,
		binding,
		kind,
		nativeSessionID,
		subagentID,
		resolved,
		expectedParentID,
	); err != nil {
		return err
	}
	if kind != domain.UsageSourceKimiWire {
		return nil
	}
	expectedRoot, err := filepath.EvalSymlinks(filepath.Join(c.roots.KimiHome, "sessions"))
	if err != nil {
		return errors.New(domain.UsageErrorArtifactPathRejected)
	}
	actualSessionDir := filepath.Dir(filepath.Dir(filepath.Dir(resolved)))
	rel, err := filepath.Rel(expectedRoot, actualSessionDir)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New(domain.UsageErrorArtifactPathRejected)
	}
	return nil
}

func (c *Collector) allowedRoots(harness domain.AgentHarness) []string {
	switch harness {
	case domain.HarnessClaudeCode:
		return []string{c.roots.ClaudeProjects}
	case domain.HarnessCodex:
		return []string{c.roots.CodexSessions, c.roots.CodexArchived}
	case domain.HarnessKimi:
		return []string{c.roots.KimiHome}
	case domain.HarnessPi, domain.HarnessOMP, domain.HarnessKimchi, domain.HarnessPrimeAgent, domain.HarnessDeepSeek:
		family, _ := piFamilyForHarness(harness)
		return c.piFamilyRoots(family)
	case domain.HarnessQwen:
		return []string{c.roots.QwenUsage}
	case domain.HarnessGoose:
		return []string{c.roots.GooseSessions}
	case domain.HarnessOpenCode:
		return []string{c.roots.OpenCodeData}
	case domain.HarnessKilocode:
		return []string{c.roots.KiloData}
	case domain.HarnessAgy:
		return []string{c.roots.AgyCLIConversations, c.roots.AgyACPConversations}
	case domain.HarnessGrok:
		return []string{c.roots.GrokSessions}
	default:
		return nil
	}
}

func sourceKindForHarness(harness domain.AgentHarness) (domain.UsageSourceKind, bool) {
	switch harness {
	case domain.HarnessClaudeCode:
		return domain.UsageSourceClaudeMain, true
	case domain.HarnessCodex:
		return domain.UsageSourceCodexRollout, true
	case domain.HarnessKimi:
		return domain.UsageSourceKimiWire, true
	case domain.HarnessPi:
		return domain.UsageSourcePiSession, true
	case domain.HarnessOMP:
		return domain.UsageSourceOMPSession, true
	case domain.HarnessKimchi:
		return domain.UsageSourceKimchiSession, true
	case domain.HarnessPrimeAgent:
		return domain.UsageSourcePrimeAgentSession, true
	case domain.HarnessDeepSeek:
		return domain.UsageSourceDeepSeekSession, true
	case domain.HarnessQwen:
		return domain.UsageSourceQwenMonthly, true
	case domain.HarnessGoose:
		return domain.UsageSourceGooseLedger, true
	case domain.HarnessOpenCode:
		return domain.UsageSourceOpenCodeDB, true
	case domain.HarnessKilocode:
		return domain.UsageSourceKiloDB, true
	case domain.HarnessGrok:
		return domain.UsageSourceGrokUsage, true
	case domain.HarnessAgy:
		return domain.UsageSourceAgyConversation, true
	default:
		return "", false
	}
}

func (c *Collector) codexDiscoveryStillPending(ctx context.Context, event, hookPath, discoveredPath string) bool {
	if strings.TrimSpace(hookPath) != "" {
		return false
	}
	if strings.TrimSpace(discoveredPath) == "" {
		return true
	}
	return event == "session-start" && !pathWithinRoot(ctx, discoveredPath, c.roots.CodexSessions)
}

func pathWithinRoot(ctx context.Context, path, root string) bool {
	if ctx.Err() != nil {
		return false
	}
	if strings.TrimSpace(path) == "" || strings.TrimSpace(root) == "" {
		return false
	}
	resolvedPath, err := filepath.EvalSymlinks(filepath.Clean(path))
	if err != nil {
		return false
	}
	if ctx.Err() != nil {
		return false
	}
	resolvedRoot, err := filepath.EvalSymlinks(filepath.Clean(root))
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(resolvedRoot, resolvedPath)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// discoverPath finds a native transcript. direct limits Claude to the
// workspace's own project directory.
func (c *Collector) discoverPath(ctx context.Context, harness domain.AgentHarness, nativeID string, sessionID domain.SessionID, workspace string, direct, useMissCache bool) (string, error) {
	if !nativeUsageIDPattern.MatchString(nativeID) {
		return "", nil
	}
	var patterns []string
	switch harness {
	case domain.HarnessClaudeCode:
		// Claude keeps the transcript in the workspace's project directory. Checking
		// that file first avoids reading every project directory.
		if resolved, err := filepath.EvalSymlinks(workspace); workspace != "" && err == nil {
			path := filepath.Join(c.roots.ClaudeProjects, claudeProjectDirName(resolved), nativeID+".jsonl")
			if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
				return path, nil
			}
		}
		if direct {
			return "", nil
		}
		patterns = []string{filepath.Join(c.roots.ClaudeProjects, "*", nativeID+".jsonl")}
	case domain.HarnessCodex:
		return c.discoverCodexPath(ctx, nativeID, "")
	case domain.HarnessKimi:
		return c.discoverKimiPath(ctx, nativeID)
	case domain.HarnessPi, domain.HarnessOMP, domain.HarnessKimchi, domain.HarnessPrimeAgent, domain.HarnessDeepSeek:
		family, _ := piFamilyForHarness(harness)
		return c.discoverPiFamilyPath(ctx, family, nativeID)
	case domain.HarnessQwen:
		return c.discoverQwenPath(ctx, sessionID)
	case domain.HarnessGoose:
		return discoverDatabasePath(ctx, c.roots.GooseSessions, gooseSessionsDBName)
	case domain.HarnessOpenCode:
		return discoverOpenCodeFamilyDB(ctx, c.roots.OpenCodeData, openCodeApp, nativeID)
	case domain.HarnessKilocode:
		return discoverOpenCodeFamilyDB(ctx, c.roots.KiloData, kiloApp, nativeID)
	case domain.HarnessGrok:
		patterns = []string{filepath.Join(c.roots.GrokSessions, "*", nativeID, grokUsageFileName)}
	case domain.HarnessAgy:
		for _, root := range []string{c.roots.AgyCLIConversations, c.roots.AgyACPConversations} {
			if root != "" {
				patterns = append(patterns, filepath.Join(root, nativeID+".db"))
			}
		}
	}
	if len(patterns) == 0 {
		return "", nil
	}
	if useMissCache && c.recentDiscoveryMiss(harness, nativeID) {
		return "", nil
	}
	type candidate struct {
		path string
		mod  time.Time
	}
	var matches []candidate
	for _, pattern := range patterns {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		paths, err := filepath.Glob(pattern)
		if err != nil {
			return "", err
		}
		if len(paths) > 128 {
			paths = paths[:128]
		}
		for _, path := range paths {
			if err := ctx.Err(); err != nil {
				return "", err
			}
			if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
				matches = append(matches, candidate{path: path, mod: info.ModTime()})
			}
		}
	}
	sort.Slice(matches, func(i, j int) bool { return matches[i].mod.After(matches[j].mod) })
	if len(matches) == 0 {
		c.recordDiscoveryMiss(harness, nativeID)
		return "", nil
	}
	return matches[0].path, nil
}

func discoveryMissKey(harness domain.AgentHarness, nativeID string) string {
	return string(harness) + "\x00" + nativeID
}

func (c *Collector) recentDiscoveryMiss(harness domain.AgentHarness, nativeID string) bool {
	key := discoveryMissKey(harness, nativeID)
	c.missMu.Lock()
	defer c.missMu.Unlock()
	at, ok := c.discoveryMisses[key]
	if ok && c.now().Sub(at) < discoveryMissTTL {
		return true
	}
	delete(c.discoveryMisses, key)
	return false
}

func (c *Collector) recordDiscoveryMiss(harness domain.AgentHarness, nativeID string) {
	c.missMu.Lock()
	defer c.missMu.Unlock()
	if c.discoveryMisses == nil {
		c.discoveryMisses = map[string]time.Time{}
	}
	now := c.now()
	for key, at := range c.discoveryMisses {
		if now.Sub(at) >= discoveryMissTTL {
			delete(c.discoveryMisses, key)
		}
	}
	c.discoveryMisses[discoveryMissKey(harness, nativeID)] = now
}

func (c *Collector) forgetDiscoveryMiss(harness domain.AgentHarness, nativeID string) {
	c.missMu.Lock()
	defer c.missMu.Unlock()
	delete(c.discoveryMisses, discoveryMissKey(harness, nativeID))
}

func qwenUsageFilename(name string) bool {
	if !strings.HasPrefix(name, "token-usage-") || !strings.HasSuffix(name, ".jsonl") {
		return false
	}
	month := strings.TrimSuffix(strings.TrimPrefix(name, "token-usage-"), ".jsonl")
	if len(month) != 7 || month[4] != '-' {
		return false
	}
	_, err := time.Parse("2006-01", month)
	return err == nil
}

func discoverDatabasePath(ctx context.Context, root, name string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if strings.TrimSpace(root) == "" {
		return "", nil
	}
	path := filepath.Join(root, name)
	if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() {
		return path, nil
	}
	return "", nil
}

func (c *Collector) discoverQwenPath(ctx context.Context, sessionID domain.SessionID) (string, error) {
	root, err := c.qwenUsageRoot(ctx, sessionID)
	if err != nil {
		return "", err
	}
	months, err := qwenMonthFiles(ctx, root)
	if err != nil || len(months) == 0 {
		return "", err
	}
	return months[len(months)-1], nil
}

func qwenMonthFiles(ctx context.Context, root string) ([]string, error) {
	if strings.TrimSpace(root) == "" {
		return nil, nil
	}
	paths, err := filepath.Glob(filepath.Join(root, "token-usage-*.jsonl"))
	if err != nil {
		return nil, err
	}
	valid := paths[:0]
	for _, path := range paths {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !qwenUsageFilename(filepath.Base(path)) {
			continue
		}
		if info, statErr := os.Stat(path); statErr == nil && info.Mode().IsRegular() {
			valid = append(valid, path)
		}
	}
	sort.Strings(valid)
	return valid, nil
}

type kimiIndexRecord struct {
	SessionID  string `json:"sessionId"`
	SessionDir string `json:"sessionDir"`
	Deleted    bool   `json:"deleted"`
}

func (c *Collector) discoverKimiPath(ctx context.Context, nativeID string) (string, error) {
	index, err := os.Open(filepath.Join(c.roots.KimiHome, "session_index.jsonl")) //nolint:gosec // configured provider-owned root.
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	defer func() { _ = index.Close() }()

	var latest kimiIndexRecord
	scanner := bufio.NewScanner(index)
	scanner.Buffer(make([]byte, 4096), 64<<10)
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		var record kimiIndexRecord
		if json.Unmarshal(scanner.Bytes(), &record) == nil && record.SessionID == nativeID {
			latest = record
		}
	}
	if err := scanner.Err(); err != nil {
		return "", err
	}
	if latest.Deleted || latest.SessionID == "" || !filepath.IsAbs(latest.SessionDir) ||
		filepath.Base(filepath.Clean(latest.SessionDir)) != nativeID ||
		!pathWithinRoot(ctx, latest.SessionDir, filepath.Join(c.roots.KimiHome, "sessions")) {
		return "", nil
	}
	mainPath := filepath.Join(latest.SessionDir, "agents", "main", "wire.jsonl")
	if info, err := os.Stat(mainPath); err == nil && info.Mode().IsRegular() {
		return mainPath, nil
	}
	paths, err := filepath.Glob(filepath.Join(latest.SessionDir, "agents", "*", "wire.jsonl"))
	if err != nil || len(paths) == 0 {
		return "", err
	}
	sort.Strings(paths)
	return paths[0], nil
}

type piFamilyHarness struct {
	harness         domain.AgentHarness
	kind            domain.UsageSourceKind
	preambleType    string
	bindByWorkspace bool
	transcriptName  string
	compressed      bool
}

var piFamilyHarnesses = []piFamilyHarness{
	{harness: domain.HarnessPi, kind: domain.UsageSourcePiSession},
	{harness: domain.HarnessOMP, kind: domain.UsageSourceOMPSession, preambleType: "title"},
	{harness: domain.HarnessKimchi, kind: domain.UsageSourceKimchiSession},
	{harness: domain.HarnessPrimeAgent, kind: domain.UsageSourcePrimeAgentSession, bindByWorkspace: true},
	{
		harness: domain.HarnessDeepSeek, kind: domain.UsageSourceDeepSeekSession, bindByWorkspace: true,
		transcriptName: deepseekSessionLogName, compressed: true,
	},
}

func piFamilyForHarness(harness domain.AgentHarness) (piFamilyHarness, bool) {
	for _, family := range piFamilyHarnesses {
		if family.harness == harness {
			return family, true
		}
	}
	return piFamilyHarness{}, false
}

func piFamilyForKind(kind domain.UsageSourceKind) (piFamilyHarness, bool) {
	for _, family := range piFamilyHarnesses {
		if family.kind == kind {
			return family, true
		}
	}
	return piFamilyHarness{}, false
}

func isPiFamilyHarness(harness domain.AgentHarness) bool {
	_, ok := piFamilyForHarness(harness)
	return ok
}

func (c *Collector) piFamilyRoots(family piFamilyHarness) []string {
	var roots []string
	switch family.harness {
	case domain.HarnessPi:
		roots = []string{c.roots.PiSessions, c.roots.PiAgentSessions}
	case domain.HarnessOMP:
		roots = []string{c.roots.OMPSessions}
	case domain.HarnessKimchi:
		roots = []string{c.roots.KimchiSessions}
	case domain.HarnessPrimeAgent:
		roots = []string{c.roots.PrimeAgentSessions}
	case domain.HarnessDeepSeek:
		roots = []string{c.roots.DeepSeekSessions}
	}
	return slices.DeleteFunc(roots, func(root string) bool { return root == "" })
}

type piSessionMeta struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Timestamp string `json:"timestamp"`
	CreatedAt int64  `json:"createdAt"`
	CWD       string `json:"cwd"`
}

func (meta piSessionMeta) startedAt() (time.Time, bool) {
	if meta.CreatedAt > 0 {
		return time.UnixMilli(meta.CreatedAt).UTC(), true
	}
	started, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(meta.Timestamp))
	return started, err == nil
}

func readPiFamilySessionMeta(ctx context.Context, path string, family piFamilyHarness) (piSessionMeta, bool) {
	if ctx.Err() != nil {
		return piSessionMeta{}, false
	}
	file, err := os.Open(path) //nolint:gosec // validated provider-owned path.
	if err != nil {
		return piSessionMeta{}, false
	}
	defer func() { _ = file.Close() }()
	var source io.Reader = file
	if family.compressed {
		decoder, err := zstd.NewReader(file, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxMemory(64<<20))
		if err != nil {
			return piSessionMeta{}, false
		}
		defer decoder.Close()
		source = decoder
	}
	reader := bufio.NewReader(io.LimitReader(source, 64<<10))
	maxLines := 1
	if family.preambleType != "" {
		maxLines = 2
	}
	for lineIndex := 0; lineIndex < maxLines; lineIndex++ {
		line, err := reader.ReadBytes('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return piSessionMeta{}, false
		}
		if ctx.Err() != nil {
			return piSessionMeta{}, false
		}
		var meta piSessionMeta
		if json.Unmarshal(bytes.TrimSpace(line), &meta) != nil {
			return piSessionMeta{}, false
		}
		if lineIndex == 0 && family.preambleType != "" && meta.Type == family.preambleType && err == nil {
			continue
		}
		if meta.Type != "session" || !nativeUsageIDPattern.MatchString(meta.ID) || !filepath.IsAbs(meta.CWD) {
			return piSessionMeta{}, false
		}
		return meta, true
	}
	return piSessionMeta{}, false
}

func (c *Collector) discoverPiFamilyPath(ctx context.Context, family piFamilyHarness, nativeID string) (string, error) {
	var paths []string
	for _, root := range c.piFamilyRoots(family) {
		found, err := newestPiPaths(ctx, family, root, 256)
		if err != nil {
			return "", err
		}
		paths = append(paths, found...)
	}
	for _, path := range paths {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		if meta, ok := readPiFamilySessionMeta(ctx, path, family); ok && meta.ID == nativeID {
			return path, nil
		}
	}
	return "", nil
}

func newestPiPaths(ctx context.Context, family piFamilyHarness, root string, limit int) ([]string, error) {
	var paths []string
	if family.transcriptName != "" {
		var err error
		paths, err = filepath.Glob(filepath.Join(root, "*", "*", family.transcriptName))
		if err != nil {
			return nil, err
		}
	} else {
		var err error
		paths, err = filepath.Glob(filepath.Join(root, "*.jsonl"))
		if err != nil {
			return nil, err
		}
		nested, err := filepath.Glob(filepath.Join(root, "*", "*.jsonl"))
		if err != nil {
			return nil, err
		}
		paths = append(paths, nested...)
	}
	type candidate struct {
		path string
		mod  time.Time
	}
	candidates := make([]candidate, 0, len(paths))
	for _, path := range paths {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if info, statErr := os.Stat(path); statErr == nil && info.Mode().IsRegular() {
			candidates = append(candidates, candidate{path: path, mod: info.ModTime()})
		}
	}
	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].mod.Equal(candidates[j].mod) {
			return candidates[i].path > candidates[j].path
		}
		return candidates[i].mod.After(candidates[j].mod)
	})
	if limit > 0 && len(candidates) > limit {
		candidates = candidates[:limit]
	}
	result := make([]string, 0, len(candidates))
	for _, candidate := range candidates {
		result = append(result, candidate.path)
	}
	return result, nil
}

func (c *Collector) discoverCodexPath(ctx context.Context, nativeID, parentID string) (string, error) {
	if !nativeUsageIDPattern.MatchString(nativeID) {
		return "", nil
	}
	patterns := []string{
		filepath.Join(c.roots.CodexSessions, "*", "*", "*", "*"+nativeID+"*.jsonl"),
		filepath.Join(c.roots.CodexArchived, "*"+nativeID+"*.jsonl"),
	}
	type candidate struct {
		path string
		mod  time.Time
	}
	var matches []candidate
	for _, pattern := range patterns {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		paths, _ := filepath.Glob(pattern)
		if len(paths) > 128 {
			paths = paths[:128]
		}
		for _, path := range paths {
			if err := ctx.Err(); err != nil {
				return "", err
			}
			resolved, _, _, err := c.validateSourcePath(ctx, domain.HarnessCodex, "", path)
			if err != nil || !codexSessionMetaMatches(resolved, nativeID, parentID) {
				continue
			}
			if info, err := os.Stat(resolved); err == nil {
				matches = append(matches, candidate{path: resolved, mod: info.ModTime()})
			}
		}
	}
	sort.Slice(matches, func(i, j int) bool { return matches[i].mod.After(matches[j].mod) })
	if len(matches) == 0 {
		return "", nil
	}
	return matches[0].path, nil
}

func codexSessionMetaMatches(path, nativeID, parentID string) bool {
	meta, ok := readCodexSessionMeta(path)
	if !ok || meta.NativeSessionID != nativeID {
		return false
	}
	return parentID == "" || meta.ParentThreadID == parentID
}

type codexSessionMeta struct {
	NativeSessionID string
	ParentThreadID  string
}

func readCodexSessionMeta(path string) (codexSessionMeta, bool) {
	file, err := os.Open(path) //nolint:gosec // candidate passed the provider-root boundary.
	if err != nil {
		return codexSessionMeta{}, false
	}
	defer func() { _ = file.Close() }()
	data, err := bufio.NewReaderSize(file, maxCodexSessionMeta+1).ReadSlice('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return codexSessionMeta{}, false
	}
	data = bytes.TrimSuffix(data, []byte{'\n'})
	data = bytes.TrimSuffix(data, []byte{'\r'})
	if len(data) > maxCodexSessionMeta {
		return codexSessionMeta{}, false
	}
	var envelope struct {
		Type    string `json:"type"`
		Payload struct {
			ID     string          `json:"id"`
			Source json.RawMessage `json:"source"`
		} `json:"payload"`
	}
	if json.Unmarshal(data, &envelope) != nil || envelope.Type != "session_meta" || envelope.Payload.ID == "" {
		return codexSessionMeta{}, false
	}
	parentThreadID, ok := codexParentThreadID(envelope.Payload.Source)
	if !ok {
		return codexSessionMeta{}, false
	}
	return codexSessionMeta{
		NativeSessionID: envelope.Payload.ID,
		ParentThreadID:  parentThreadID,
	}, true
}

func codexParentThreadID(raw json.RawMessage) (string, bool) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return "", true
	}
	if raw[0] == '"' {
		var source string
		return "", json.Unmarshal(raw, &source) == nil
	}
	if raw[0] != '{' {
		return "", false
	}
	var source struct {
		Subagent struct {
			ThreadSpawn struct {
				ParentThreadID string `json:"parent_thread_id"`
			} `json:"thread_spawn"`
		} `json:"subagent"`
	}
	if json.Unmarshal(raw, &source) != nil {
		return "", false
	}
	return source.Subagent.ThreadSpawn.ParentThreadID, true
}

func validCanonicalUUID(value string) bool {
	parsed, err := uuid.Parse(value)
	return err == nil && parsed.String() == value && len(value) <= maxUsageMetadataBytes
}

func (c *Collector) notifySourceInventory(reconcile bool) {
	if c.notifySourcesChanged != nil {
		c.notifySourcesChanged(reconcile)
	}
}

func nativeIDFromTranscript(path string) string {
	base := strings.TrimSuffix(filepath.Base(strings.TrimSpace(path)), filepath.Ext(path))
	if nativeUsageIDPattern.MatchString(base) {
		return base
	}
	return ""
}

func boundedUsageMetadata(value string) string {
	value = strings.TrimSpace(value)
	if len(value) > maxUsageMetadataBytes {
		return ""
	}
	return value
}

// SourceIdentity returns the filesystem's stable file id. Transcript contents
// are append-only and therefore cannot participate in identity without making a
// newly created or partially written first record look like file replacement.
func SourceIdentity(ctx context.Context, path string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	file, err := os.Open(path) //nolint:gosec // validated provider-owned path.
	if err != nil {
		return "", errors.New(domain.UsageErrorSourceReadFailed)
	}
	defer func() { _ = file.Close() }()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return SourceIdentityFromFile(file)
}

// SourceIdentityFromFile returns the filesystem's stable id for an already
// opened transcript descriptor.
func SourceIdentityFromFile(file *os.File) (string, error) {
	fileID, err := sourceFileID(file)
	if err != nil {
		return "", errors.New(domain.UsageErrorSourceReadFailed)
	}
	return fileID, nil
}
