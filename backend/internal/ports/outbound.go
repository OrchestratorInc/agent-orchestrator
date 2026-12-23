package ports

import (
	"context"
	"fmt"
	"io"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// PRWriter records the PR facts a PR observation carries. The pr table's own DB
// triggers emit the CDC; this just writes the rows.
type PRWriter interface {
	// WritePR persists a full PR observation — scalar facts, check runs, and the
	// replacement comment set — in one transaction, so the rows and the CDC
	// events they emit are all-or-nothing.
	WritePR(ctx context.Context, pr domain.PullRequest, checks []domain.PullRequestCheck, comments []domain.PullRequestComment) error
}

// ReviewWriteMode describes how an SCM observation should update normalized
// review-thread/comment rows.
type ReviewWriteMode int

const (
	// ReviewWritePreserve leaves stored review rows untouched. Metadata/CI-only
	// refreshes and failed review fetches use this mode.
	ReviewWritePreserve ReviewWriteMode = iota
	// ReviewWriteReplace treats the fetched review rows as a complete snapshot
	// and replaces all stored review rows for the PR.
	ReviewWriteReplace
	// ReviewWriteMerge treats the fetched review rows as a partial window:
	// fetched threads/comments are updated while older unseen rows are preserved.
	ReviewWriteMerge
)

// SCMWriter records provider-neutral SCM observations. reviewMode decides
// whether review facts are preserved, replaced with a complete snapshot, or
// merged as a bounded partial window.
type SCMWriter interface {
	WriteSCMObservation(ctx context.Context, pr domain.PullRequest, checks []domain.PullRequestCheck, reviews []domain.PullRequestReview, threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment, reviewMode ReviewWriteMode) error
}

// PRClaimer atomically moves (or creates) a PR row for a target session and
// persists the live SCM facts observed for that PR in the same transaction.
type PRClaimer interface {
	ClaimPR(ctx context.Context, pr domain.PullRequest, checks []domain.PullRequestCheck, reviews []domain.PullRequestReview, threads []domain.PullRequestReviewThread, comments []domain.PullRequestComment, reviewMode ReviewWriteMode, allowActiveTakeover bool) (ClaimOutcome, error)
}

// ErrPRClaimedByActiveSession is returned by PRClaimer.ClaimPR when takeover is
// explicitly disallowed and the existing owner is still alive.
var ErrPRClaimedByActiveSession = errors.New("pr claimed by active session")

// PRClaimedByActiveSessionError carries the active owner that blocked a claim.
type PRClaimedByActiveSessionError struct {
	Owner domain.SessionID
}

func (e PRClaimedByActiveSessionError) Error() string {
	return fmt.Sprintf("%s: %s", ErrPRClaimedByActiveSession, e.Owner)
}

func (e PRClaimedByActiveSessionError) Unwrap() error { return ErrPRClaimedByActiveSession }

// ClaimOutcome describes what owner, if any, a successful claim replaced.
type ClaimOutcome struct {
	PreviousOwner   domain.SessionID
	OwnerTerminated bool
}

// AgentMessenger injects a message into a running agent. An empty message
// sends only the submit keystroke (Enter) — callers use it to nudge a pasted
// prompt that was not submitted; every runtime must honor this contract.
type AgentMessenger interface {
	Send(ctx context.Context, id domain.SessionID, message string) error
}

type clientMessageIDKey struct{}

// WithClientMessageID asks the AgentMessenger that receives ctx to deliver its
// message under clientMessageID, a stable id a Chat session records with the
// message. A caller uses it to find out later whether that exact message
// reached the agent. Messengers that cannot carry an id ignore it.
func WithClientMessageID(ctx context.Context, clientMessageID string) context.Context {
	return context.WithValue(ctx, clientMessageIDKey{}, clientMessageID)
}

type parkedKey struct{}

// WithParked marks a Chat relay as parked: it waits in the session's queue
// without starting a turn, until the user's next message or a release carries
// it. A terminal session has no queue and ignores it.
func WithParked(ctx context.Context) context.Context {
	return context.WithValue(ctx, parkedKey{}, true)
}

// ParkedFromContext reports whether WithParked marked ctx.
func ParkedFromContext(ctx context.Context) bool {
	parked, _ := ctx.Value(parkedKey{}).(bool)
	return parked
}

// ClientMessageIDFromContext returns the id set by WithClientMessageID, or "".
func ClientMessageIDFromContext(ctx context.Context) string {
	id, _ := ctx.Value(clientMessageIDKey{}).(string)
	return id
}

// ErrDeliveryUnconfirmed is returned by an AgentMessenger that wrote the
// message to the agent but could not confirm the agent accepted it. The
// message is not lost; callers must not resend it as if it never arrived.
var ErrDeliveryUnconfirmed = errors.New("session: message delivery was not acknowledged")

// ErrComposerBusy means a terminal session's composer holds an unsent human
// draft, so a send was refused rather than joined to the operator's
// half-typed text (#5711). Retry once the draft is submitted or cleared.
var ErrComposerBusy = errors.New("session: composer has an unsent draft")

// ---- runtime / agent / workspace plugin ports ----

// Runtime is the full runtime adapter contract: session creation/teardown plus
// liveness probing for reapers and terminal attachment.
type Runtime interface {
	Create(ctx context.Context, cfg RuntimeConfig) (RuntimeHandle, error)
	Destroy(ctx context.Context, handle RuntimeHandle) error
	GetOutput(ctx context.Context, handle RuntimeHandle, lines int) (string, error)
	IsAlive(ctx context.Context, handle RuntimeHandle) (bool, error)
}

// RuntimeChildInspector distinguishes running terminal children from a runtime
// retained only to serve scrollback. False with no error confirms all children
// have exited (or the runtime is absent); inconclusive probes must return errors.
type RuntimeChildInspector interface {
	IsChildAlive(ctx context.Context, handle RuntimeHandle) (bool, error)
}

// FencedLiveness is exact ownership evidence for one AO runtime generation.
// Unknown is deliberately distinct from dead: callers must retain ownership
// gates when an adapter cannot prove an exact match or exact absence.
type FencedLiveness string

// FencedAlive and the related constants enumerate exact-generation liveness
// conclusions.
const (
	FencedAlive   FencedLiveness = "alive"
	FencedDead    FencedLiveness = "dead"
	FencedUnknown FencedLiveness = "unknown"
)

// FencedProbeReason explains the evidence behind a fenced liveness result.
type FencedProbeReason string

// FencedReasonExactMatch and the related constants explain the evidence behind
// a fenced liveness conclusion.
const (
	FencedReasonExactMatch         FencedProbeReason = "exact_match"
	FencedReasonExactAbsent        FencedProbeReason = "exact_absent"
	FencedReasonIdentityMissing    FencedProbeReason = "identity_missing"
	FencedReasonRegistryUnreadable FencedProbeReason = "registry_unreadable"
	FencedReasonRegistryMalformed  FencedProbeReason = "registry_malformed"
	FencedReasonProbeFailed        FencedProbeReason = "probe_failed"
	FencedReasonGenerationMismatch FencedProbeReason = "generation_mismatch"
)

// FencedRuntimeRef identifies the exact AO-owned runtime generation whose
// ownership must be proven. NativeIdentity is populated when the caller has a
// provider-native identity that the adapter can inspect.
type FencedRuntimeRef struct {
	Handle         RuntimeHandle
	SessionID      domain.SessionID
	Generation     string
	NativeIdentity string
}

// FencedProbeResult pairs an exact-generation liveness conclusion with its
// evidence category.
type FencedProbeResult struct {
	Liveness FencedLiveness
	Reason   FencedProbeReason
}

// FencedRuntimeProber determines liveness for an exact AO-owned runtime
// generation without treating uncertainty as death.
type FencedRuntimeProber interface {
	ProbeFencedRuntime(context.Context, FencedRuntimeRef) FencedProbeResult
}

// RuntimeEffectOutcome describes whether a failed runtime operation may have
// applied an external side effect.
type RuntimeEffectOutcome string

// RuntimeEffectNone and the related constants classify whether a failed
// runtime operation may have applied an external side effect.
const (
	RuntimeEffectNone     RuntimeEffectOutcome = "none"
	RuntimeEffectPossible RuntimeEffectOutcome = "possible"
	RuntimeEffectApplied  RuntimeEffectOutcome = "applied"
)

// RuntimeCleanupOutcome describes cleanup performed after a failed runtime
// operation that may have applied an external side effect.
type RuntimeCleanupOutcome string

// RuntimeCleanupNotAttempted and the related constants classify cleanup after
// a failed runtime operation.
const (
	RuntimeCleanupNotAttempted RuntimeCleanupOutcome = "not_attempted"
	RuntimeCleanupSucceeded    RuntimeCleanupOutcome = "succeeded"
	RuntimeCleanupFailed       RuntimeCleanupOutcome = "failed"
)

// RuntimeEffectError preserves ownership evidence from a failed operation.
// Callers must not replace PossibleHandle with a different persisted handle.
type RuntimeEffectError interface {
	error
	PossibleHandle() RuntimeHandle
	EffectOutcome() RuntimeEffectOutcome
	CleanupOutcome() RuntimeCleanupOutcome
}

// StyledTerminalOutputReader is an optional runtime capability for safety
// checks that must distinguish dim placeholder text from a human-authored
// draft. Implementations return a bounded excerpt of the rendered current
// viewport with ANSI cell styles preserved; raw terminal history is not valid
// evidence for this contract. Callers must fail closed when unavailable.
type StyledTerminalOutputReader interface {
	GetStyledOutput(ctx context.Context, handle RuntimeHandle, lines int) (string, error)
}

// StyledTerminalViewportReader is implemented by runtimes that need a separate
// method to guarantee the rendered viewport excludes scrollback.
type StyledTerminalViewportReader interface {
	GetStyledViewport(ctx context.Context, handle RuntimeHandle, lines int) (string, error)
}

// ErrStyledTerminalOutputUnavailable reports that a runtime implementation can
// provide styled current-screen output in general, but not for this particular
// handle. This occurs when a detached runtime host survives an AO upgrade from
// a protocol version that predates rendered-surface support. Callers may use
// their conservative no-surface fallback; every other read error remains an
// inconclusive probe and must fail closed.
var ErrStyledTerminalOutputUnavailable = errors.New("runtime: styled terminal output unavailable for handle")

// ErrRuntimeProcessExited is returned by an attached runtime stream when the
// hosted command has definitively exited while its detached terminal host
// remains available for scrollback. Terminal transport treats this as a clean
// exit instead of attempting to reattach to the dead command.
var ErrRuntimeProcessExited = errors.New("runtime: process exited")

// RuntimeRestarter is an optional runtime capability for replacing the process
// inside an existing terminal session. Implementations should preserve the
// handle when possible so attached clients do not need a new terminal identity.
type RuntimeRestarter interface {
	Restart(ctx context.Context, handle RuntimeHandle, cfg RuntimeConfig) (RuntimeHandle, error)
}

// RuntimeConfig is the spec for launching a session's process in a Runtime.
// Argv is the agent's launch command as discrete arguments; each Runtime
// shell-quotes it for its own shell, so the command survives args with spaces
// (e.g. a prompt) without the caller guessing the target shell's quoting.
type RuntimeConfig struct {
	SessionID     domain.SessionID
	WorkspacePath string
	Argv          []string
	Env           map[string]string
	// ExitOnCommandCompletion prevents a recovery shell after Argv exits.
	// User shell terminals and trusted command terminals enable it; it does
	// not determine whether a terminal survives an app launch. Agent runtimes
	// leave it disabled to retain scrollback and manual recovery.
	ExitOnCommandCompletion bool
	// StartOnAttach defers starting Argv until a viewer first attaches with its
	// grid, so the process starts at the size that viewer shows. A shell started
	// at a guessed grid lays its first prompt out for the wrong width (zsh's
	// partial-line marker then leaks as a stray "%"). Only for terminals a user
	// opened to look at: agents and scripted command terminals must start
	// whether or not anyone is viewing. Runtimes that cannot defer ignore it.
	StartOnAttach bool
	// InitialCols and InitialRows, when both are set, start Argv immediately at
	// that grid. They take precedence over StartOnAttach: a client that already
	// knows the grid it will show need not wait for its own attach. Runtimes
	// that cannot size at spawn ignore them.
	InitialCols, InitialRows uint16
	// LazyStyledOutput lets the runtime skip maintaining a rendered screen until
	// GetStyledOutput is first called for this terminal. Rendering every byte
	// costs CPU on heavy output; terminals nothing probes for styled output
	// (user and command shells, not agents) need not pay it continuously.
	// Runtimes that always render ignore it.
	LazyStyledOutput bool
	ReplayFile       string
	OutputLines      int
}

// RuntimeHandle identifies a live runtime instance. Its ID is opaque outside
// the concrete runtime adapter.
type RuntimeHandle struct {
	ID string
}

// SupervisedProcessRef identifies the AO-owned supervisor belonging to one
// managed agent launch. LaunchID fences process observations from older
// spawn/restore generations of the same session.
type SupervisedProcessRef struct {
	SessionID domain.SessionID
	LaunchID  string
}

// SupervisedProcessInspector is an optional runtime capability used by the
// reaper for agents without native exit hooks. Implementations may also detect
// a workload relaunched from a preserved runtime shell. A false result is
// definitive only when err is nil; inspection errors must never be interpreted
// as exit.
type SupervisedProcessInspector interface {
	IsSupervisedProcessAlive(ctx context.Context, handle RuntimeHandle, ref SupervisedProcessRef) (bool, error)
}

// RuntimeProcessRootInspector exposes the operating-system pids at the root of
// a runtime's process tree (a tmux pane leader, a PTY host). Memory accounting
// walks their descendants. It is an optional capability: a runtime without it
// simply reports no memory reading rather than zero.
type RuntimeProcessRootInspector interface {
	ProcessRootPIDs(ctx context.Context, handle RuntimeHandle) ([]int, error)
}

// ProcessRoot is a root of a runtime's process tree together with the latest
// moment that root process can have started. A process found at that pid that
// started later is not the runtime's: the pid was reused after the runtime's
// process exited. A zero StartedBy means the runtime has just observed the
// root alive, so it cannot have been reused.
type ProcessRoot struct {
	PID       int
	StartedBy time.Time
}

// RuntimeProcessRootBoundInspector is ProcessRootPIDs with evidence that each
// root is still the runtime's own process. A force-stop that kills a tree must
// not walk down from a pid another process now holds.
type RuntimeProcessRootBoundInspector interface {
	BoundedProcessRoots(ctx context.Context, handle RuntimeHandle) ([]ProcessRoot, error)
}

// ExactSupervisedProcessInspector is the strict launch-generation probe used
// at agent-switch ownership boundaries. Unlike SupervisedProcessInspector it
// must never treat an arbitrary child of a preserved shell as the requested
// AO supervisor. A true result proves the exact session/launch pair and the
// supervisor's managed agent child are both alive.
type ExactSupervisedProcessInspector interface {
	IsExactSupervisedProcessAlive(ctx context.Context, handle RuntimeHandle, ref SupervisedProcessRef) (bool, error)
}

// WorkloadCommandInspector counts the commands an agent is running in its
// terminal: shells under the exact supervised agent of ref, and whatever runs
// in them. A tool call, test run or dev server shows up here; an agent's own
// helper processes (MCP servers, for example) do not. Restarting the agent
// would kill those commands, so a restart waits while any run. An error means
// the count could not be proved.
type WorkloadCommandInspector interface {
	RunningWorkloadCommands(ctx context.Context, handle RuntimeHandle, ref SupervisedProcessRef) (int, error)
}

// SupervisedProcessRecordInspector reports whether a runtime handle contains
// any AO supervisor. Review liveness uses this to keep pre-supervisor reviewer
// launches working while still requiring an exact launch match for supervised
// processes.
type SupervisedProcessRecordInspector interface {
	HasSupervisedProcessRecord(ctx context.Context, handle RuntimeHandle) (bool, error)
}

// ContainerReaper removes Docker containers a worker session owns, identified
// by the ao.session=<id> label convention (see EnvSessionID). It is an
// optional capability: nil wiring means container reaping is a no-op, not an
// error. Implementations MUST treat a container's ao.spare=true label as an
// unconditional skip, and MUST bias toward sparing on any ambiguity (e.g. a
// docker CLI probe failure reaps nothing rather than guessing) -- a wrongly
// reaped container can cost a live worker its database.
type ContainerReaper interface {
	// ReapSessionContainers force-removes every non-spared container labeled
	// for session id. removed is the count actually removed; err is non-nil
	// only for a genuine adapter failure, never for "docker not installed" or
	// "nothing found" (both return removed=0, err=nil).
	ReapSessionContainers(ctx context.Context, id domain.SessionID) (removed int, err error)
}

// Stream is one live terminal attach: PTY-like bytes plus resize. Returned
// already-open by a Runtime's Attach. tmux backs it with a local PTY around
// its attach CLI; detached hosts use a loopback connection to the pty-host.
type Stream interface {
	io.ReadWriteCloser
	Resize(rows, cols uint16) error
}

// Attacher opens a fresh attach Stream for a session handle, sized rows x cols from
// birth (0 means size not yet known). ctx cancellation must terminate the stream.
type Attacher interface {
	Attach(ctx context.Context, handle RuntimeHandle, rows, cols uint16) (Stream, error)
}

// The Agent port and its supporting types live in agent.go.

// WorkspaceReclaim distinguishes a teardown that actually released disk from
// one that found nothing to release. Destroy returning a nil error proves only
// that the workspace is absent afterwards, not that this call is what removed
// it: a directory that was already gone leaves nothing for the adapter to fail
// on. Callers that report teardown counts need the two kept apart.
type WorkspaceReclaim string

// Workspace reclaim outcomes.
const (
	// WorkspaceReclaimRemoved means the workspace was present and this call
	// released it.
	WorkspaceReclaimRemoved WorkspaceReclaim = "removed"
	// WorkspaceReclaimAlreadyAbsent means there was nothing on disk to release.
	// Any stale registration is still reconciled, so the post-state matches
	// WorkspaceReclaimRemoved; only the accounting differs.
	WorkspaceReclaimAlreadyAbsent WorkspaceReclaim = "already_absent"
)

// WorkspaceReclaimer is the optional half of Workspace that reports which of
// the two reclaim outcomes a teardown reached. Implementing it is optional:
// callers fall back to Destroy and treat a nil error as
// WorkspaceReclaimRemoved, which is the pre-existing behaviour.
type WorkspaceReclaimer interface {
	DestroyReclaim(ctx context.Context, info WorkspaceInfo) (WorkspaceReclaim, error)
}

// WorkspacePreparationBranchCleaner removes a discarded speculative branch
// only when it has no commits beyond its recorded base. Ordinary session
// teardown must keep its branch for later restoration.
type WorkspacePreparationBranchCleaner interface {
	DeletePreparedBranch(ctx context.Context, info WorkspaceInfo) error
}

// Workspace is the isolated checkout an agent works in (a git worktree or clone).
type Workspace interface {
	Create(ctx context.Context, cfg WorkspaceConfig) (WorkspaceInfo, error)
	Destroy(ctx context.Context, info WorkspaceInfo) error
	Restore(ctx context.Context, cfg WorkspaceConfig) (WorkspaceInfo, error)
	// ForceDestroy removes the worktree unconditionally, bypassing the
	// dirty-worktree refusal that Destroy enforces. It is only safe to call
	// AFTER the session's uncommitted work has been captured via StashUncommitted.
	// Never call it from interactive teardown paths.
	ForceDestroy(ctx context.Context, info WorkspaceInfo) error
	// StashUncommitted captures all uncommitted work in the worktree as a git
	// commit object stored at refs/ao/preserved/<session-id>, WITHOUT mutating
	// the working tree or the global stash stack. Tracked edits and new
	// non-ignored files are captured; .gitignore-d files are skipped (the count
	// of skipped ignored paths is logged). Returns the ref name on success, or
	// an empty string if the worktree is clean (nothing to preserve).
	StashUncommitted(ctx context.Context, info WorkspaceInfo) (ref string, err error)
	// ApplyPreserved replays a capture created by StashUncommitted onto the
	// worktree identified by info. On clean success the preserve ref is deleted.
	// On conflict, the ref is kept, conflict markers are left in the working
	// tree, and ErrPreservedConflict (wrapped) is returned. The ref must never
	// be deleted on a failed or conflicted apply.
	ApplyPreserved(ctx context.Context, info WorkspaceInfo, ref string) error
	// AddExclude appends the given git ignore patterns to the worktree's local
	// info/exclude so daemon-generated files (e.g. pasted task attachments) never
	// surface as untracked changes or get committed. Idempotent: patterns already
	// present are skipped. Owning this here keeps git/process execution inside the
	// workspace adapter rather than leaking into callers.
	AddExclude(ctx context.Context, info WorkspaceInfo, patterns ...string) error
}

// WorkspaceTransfer moves a session's git state between machines in a git bundle.
type WorkspaceTransfer interface {
	// CheckTransfer refuses a worktree BundleTransfer cannot carry and names its checked-out branch.
	CheckTransfer(ctx context.Context, info WorkspaceInfo) (string, error)
	// BundleTransfer writes to bundlePath what origin may not have of the
	// worktree's work: unpushed commits and, at remotePreservedRef, the
	// uncommitted work with what is staged beside it. It returns the branch
	// head, and whether there was uncommitted work and a bundle.
	BundleTransfer(ctx context.Context, info WorkspaceInfo, preservedRef, remotePreservedRef, bundlePath string) (head string, uncommitted, bundled bool, err error)
	// FetchTransfer brings a moved head, and at remotePreservedRef its
	// uncommitted work, into the repository from bundlePath, fetching origin
	// for commits the bundle builds on or the head when there is no bundle.
	FetchTransfer(ctx context.Context, repoPath, branch, head, bundlePath, remotePreservedRef string) error
	// AlignTransferBranch points the local branch at head when it is missing,
	// behind, or still where ReleaseTransferBranch left it, and returns
	// ErrTransferBranchDiverged when it holds other commits head lacks.
	AlignTransferBranch(ctx context.Context, repoPath, branch, head string) error
	// RevParse resolves a ref in the repository.
	RevParse(ctx context.Context, repoPath, ref string) (string, error)
	// ReleaseTransferBranch records the commit a moved session's branch is at
	// and detaches HEAD in its worktree, if still there, so the branch can be
	// checked out again. Files and index are kept.
	ReleaseTransferBranch(ctx context.Context, info WorkspaceInfo, departure string) error
	// RestoreTransferIndex puts the index back as it was on the source after
	// ApplyPreserved, which leaves everything staged.
	RestoreTransferIndex(ctx context.Context, info WorkspaceInfo, remotePreservedRef string) error
}

// WorkspaceDefaultBranchRefresher is an optional capability for Git-backed
// workspaces. Resolution names the canonical ref even when the subsequent
// best-effort network refresh fails. An automatic default asks the remote for
// its HEAD at most once per recheck window, within a bounded time, and
// otherwise reads the HEAD Git cached locally.
type WorkspaceDefaultBranchRefresher interface {
	ResolveDefaultBranch(ctx context.Context, repoPath, configuredBranch string) (WorkspaceDefaultBranch, error)
	FetchDefaultBranch(ctx context.Context, repoPath string, target WorkspaceDefaultBranch) error
}

// WorkspaceDefaultBranchBudgetedResolver resolves a default branch with its
// network work bounded by remoteCtx instead of a budget of its own, so the
// repositories of one start share a single deadline. ctx still bounds the
// local Git reads, which keep working after remoteCtx expires.
type WorkspaceDefaultBranchBudgetedResolver interface {
	ResolveDefaultBranchWithin(ctx, remoteCtx context.Context, repoPath, configuredBranch string) (WorkspaceDefaultBranch, error)
}

// WorkspaceDefaultBranch is a locally resolved default-branch target. BaseRef
// is canonical (for example refs/remotes/upstream/main), so materialization
// never has to reconstruct the remote decision from an ambiguous slash.
type WorkspaceDefaultBranch struct {
	Remote  string
	Branch  string
	BaseRef string
	// Fetched reports that resolving the target already fetched BaseRef from
	// the remote, so the caller's own refresh would fetch it a second time.
	Fetched bool
}

// WorkspaceObserver is an optional read-only capability implemented by
// workspace adapters that can describe the durable state an agent handoff
// must treat as authoritative. The session manager consumes it before and
// after replacing an agent process; it never infers Git state from terminal
// prose supplied by a model.
type WorkspaceObserver interface {
	ObserveWorkspace(ctx context.Context, info WorkspaceInfo) (WorkspaceObservation, error)
}

// WorkspaceObservation is a bounded, provider-neutral snapshot of one
// materialized workspace. Git-backed adapters populate repository facts;
// scratch adapters return the path with Git fields empty.
type WorkspaceObservation struct {
	Path      string
	Branch    string
	HeadSHA   string
	Dirty     bool
	Staged    bool
	Untracked bool
	Changes   []WorkspaceChange
	Commits   []WorkspaceCommit
}

// WorkspaceChange is one changed path reported by the workspace adapter.
// Status is Git's two-column porcelain status (for example " M", "A ", or
// "??") so callers retain staged/worktree provenance without reparsing prose.
type WorkspaceChange struct {
	Path   string `json:"path"`
	Status string `json:"status"`
}

// WorkspaceCommit is one recent commit reachable from the workspace HEAD.
type WorkspaceCommit struct {
	SHA        string `json:"sha"`
	Subject    string `json:"subject"`
	AuthoredAt string `json:"authoredAt"`
}

// WorkspaceProject is an optional extension for projects composed from a
// root-as-repo parent plus child repositories. It materialises the parent
// worktree at the session root and each child repo at its registered relative
// path inside that root.
type WorkspaceProject interface {
	CreateWorkspaceProject(ctx context.Context, cfg WorkspaceProjectConfig) (WorkspaceProjectInfo, error)
	DestroyWorkspaceProject(ctx context.Context, info WorkspaceProjectInfo) error
}

// Workspace-level sentinels surfaced through Create/Restore/Destroy so callers
// can map them to typed errors rather than collapsing every adapter failure
// into an opaque 500. Adapters wrap these via fmt.Errorf("...: %w", sentinel).
var (
	// ErrWorkspaceBranchCheckedOutElsewhere reports the requested branch is
	// already checked out in another worktree of the same repo.
	ErrWorkspaceBranchCheckedOutElsewhere = errors.New("workspace: branch is already checked out in another worktree")
	ErrWorkspaceBranchAlreadyExists       = errors.New("workspace: branch name already exists")
	// ErrWorkspaceBranchNotFetched reports the requested branch exists nowhere
	// reachable (no local head, no remote-tracking branch, no tag).
	ErrWorkspaceBranchNotFetched = errors.New("workspace: branch is not fetched")
	// ErrWorkspaceDefaultBranchUnresolved reports that automatic branch
	// selection found no authoritative repository default. Callers should ask
	// the user to configure a branch instead of guessing from the checkout.
	ErrWorkspaceDefaultBranchUnresolved = errors.New("workspace: default branch is unresolved")
	// ErrWorkspaceBranchInvalid reports the requested branch name is not a valid
	// git ref (rejected by `git check-ref-format`).
	ErrWorkspaceBranchInvalid = errors.New("workspace: invalid branch name")
	// ErrWalledHarness refuses a walled session for an agent other than Claude.
	ErrWalledHarness = errors.New("walled sessions run only Claude")
	// ErrWalledUnsupported refuses what would run a walled session outside the wall.
	ErrWalledUnsupported = errors.New("a session a Cloud agent started walled off runs only as a Claude worker in Chat, in a single-repository project")
	// ErrWorkspaceDirty reports Destroy refused to remove a workspace because
	// it holds uncommitted changes or untracked files. Teardown is never
	// forced; callers treat the workspace as intentionally preserved.
	ErrWorkspaceDirty = errors.New("workspace: uncommitted changes present")
	// ErrWorkspaceRepoUnavailable reports that the project's source repository
	// is no longer reachable on disk, so git cannot be asked to remove the
	// session's worktree. Teardown treats this like ErrWorkspaceDirty: the
	// directory is left alone and the session still terminates, because a
	// session the user deleted must leave the sidebar whether or not its
	// worktree could be reclaimed.
	ErrWorkspaceRepoUnavailable = errors.New("workspace: project repository is unavailable")
	// ErrWorkspaceNotARepo reports that a registered project repository folder
	// (a project, a workspace root, or a workspace child repository) is no
	// longer a Git repository, for example because its .git was deleted.
	// Adapters return it inside *WorkspaceNotARepoError only for those
	// registered folders, never for a session worktree, so callers can surface
	// recovery guidance instead of git's raw "not a git repository" exit 128.
	ErrWorkspaceNotARepo = errors.New("workspace: project folder is not a git repository")
	// ErrWorkspaceStale reports an AO-managed workspace path no longer points
	// at a registered git worktree. Replacement paths may skip preservation for
	// this state after path-safety checks, while real preserve failures remain
	// fatal.
	ErrWorkspaceStale = errors.New("workspace: stale managed worktree")
	// ErrWorkspaceLocked reports a registered git worktree whose registration
	// is locked (`git worktree lock`): one whose directory is missing on
	// restore, or one that Destroy cannot remove. `git worktree prune`
	// deliberately leaves a locked registration in place even when its
	// directory is gone, and `git worktree add`/`remove` at the same path then
	// fail with an opaque git error. Callers must not treat this as
	// recoverable on their own; the operator has to unlock or remove the
	// registration first.
	ErrWorkspaceLocked = errors.New("workspace: registered worktree is locked")
	// ErrWorkspacePathOccupied reports that the path a new worktree must be
	// created at is already taken by something git does not track as a
	// worktree of the project's repository and that is not a recoverable
	// leftover of one. The adapter never moves or deletes such a path; the
	// user has to clear it before the workspace can be created.
	ErrWorkspacePathOccupied = errors.New("workspace: worktree path is occupied")
	// ErrWorkspaceUnsafePath reports a workspace path that is not a clean
	// absolute path inside the adapter's managed root. Adapters never create,
	// move or remove such a path, so teardown leaves it for the user.
	ErrWorkspaceUnsafePath = errors.New("workspace: unsafe workspace path")
	// ErrWorkspaceDeferred reports that a recognized transient handle-release
	// failure survived the workspace removal retry budget, even though git has
	// already unregistered the worktree so nothing is being reconciled. Session
	// cleanup callers may preserve the directory and retry it on a later pass.
	ErrWorkspaceDeferred = errors.New("workspace: removal deferred")
	// ErrPreservedConflict is returned by ApplyPreserved when replaying a
	// preserved ref onto the worktree produces merge conflicts. The ref is
	// kept intact (never deleted on conflict); the working tree is left with
	// conflict markers for manual resolution. Adapters wrap this sentinel via
	// fmt.Errorf so callers can match it with errors.Is.
	ErrPreservedConflict = errors.New("workspace: preserved apply produced conflicts")
	// ErrTransferBranchDiverged is returned when this machine already has the
	// moved session's branch and it does not lead to the moved head.
	ErrTransferBranchDiverged = errors.New("workspace: local branch has commits the moved session does not")
	// ErrTransferGitBusy is returned when a moved session's worktree is in the
	// middle of a merge, rebase or similar, or has unresolved conflicts.
	ErrTransferGitBusy = errors.New("workspace: a git operation is unfinished")
	// ErrTransferNestedRepo is returned when the worktree holds an untracked
	// repository of its own, which a move cannot carry.
	ErrTransferNestedRepo = errors.New("workspace: folder is its own git repository")
	// ErrTransferSubmodule is returned when a submodule holds work its own
	// remote does not have.
	ErrTransferSubmodule = errors.New("workspace: submodule has work that is not pushed")
	// ErrTransferLFS is returned when the work to move includes Git LFS files
	// that are not pushed, which a bundle cannot carry.
	ErrTransferLFS = errors.New("workspace: Git LFS files are not pushed")
	// ErrTransferFetch is returned when the moved work cannot be read from origin.
	ErrTransferFetch = errors.New("workspace: could not bring in the moved work")
	// ErrDetachedHead is returned when a moved session's worktree has no branch checked out.
	ErrDetachedHead = errors.New("workspace: worktree has no branch checked out")
	// ErrRuntimePrerequisite reports a missing host prerequisite for the selected
	// runtime before a session can be created.
	ErrRuntimePrerequisite = errors.New("runtime: prerequisite missing")
	// ErrRuntimeCommandLineTooLong reports that the fully escaped command line
	// exceeds the host operating system's process-creation limit.
	ErrRuntimeCommandLineTooLong = errors.New("runtime: command line too long")
	// ErrRuntimeWorkspaceCwdMismatch reports that a runtime session's working
	// directory never settled on the wanted workspace path after Create's
	// retried verification (see the tmux adapter's verifyPaneWorkingDirectory).
	// Wrapping this sentinel lets the session service map it to a typed,
	// actionable apierr instead of letting it fall through to an opaque 500
	// with no message (issue #2775).
	ErrRuntimeWorkspaceCwdMismatch = errors.New("runtime: session working directory mismatch")
	// ErrRuntimeUnavailable reports that the runtime infrastructure is
	// conclusively absent (for example tmux reports "no server running"). Some
	// recovery callers intentionally use that evidence to recreate a runtime.
	ErrRuntimeUnavailable = errors.New("runtime: infrastructure unavailable")
	// ErrRuntimeProbeInconclusive reports that a liveness probe could not inspect
	// a possibly-live runtime (for example a transient socket error, missing
	// compatible client, or client/server protocol mismatch). Callers must
	// preserve the existing controller and must not recreate, destroy, archive,
	// or otherwise treat the session as dead. Adapters wrap this sentinel via
	// fmt.Errorf so callers can match it with errors.Is.
	ErrRuntimeProbeInconclusive = errors.New("runtime: liveness probe inconclusive")
)

// WorkspaceNotARepoError names the registered project repository folder that
// git no longer recognizes as a repository. It matches ErrWorkspaceNotARepo via
// errors.Is and keeps the underlying git failure in its chain for logs and
// telemetry.
type WorkspaceNotARepoError struct {
	Path string
	Err  error
}

func (e *WorkspaceNotARepoError) Error() string {
	return fmt.Sprintf("%v: %q: %v", ErrWorkspaceNotARepo, e.Path, e.Err)
}

func (e *WorkspaceNotARepoError) Unwrap() []error {
	return []error{ErrWorkspaceNotARepo, e.Err}
}

// WorkspaceTaskNamer renames a launched task's temporary branch. The checkout
// never moves, so the returned info differs only in branch names, and on error
// it still describes the branches Git holds, which may differ per repository.
// RevertTaskBranch exactly undoes a rename the caller could not record, with
// the same result contract.
type WorkspaceTaskNamer interface {
	RenameTaskBranch(ctx context.Context, info WorkspaceProjectInfo, branch string) (WorkspaceProjectInfo, error)
	RevertTaskBranch(ctx context.Context, renamed, original WorkspaceProjectInfo) (WorkspaceProjectInfo, error)
}

// WorkspaceConfig is the spec for creating or restoring a session's workspace.
type WorkspaceConfig struct {
	ProjectID domain.ProjectID
	SessionID domain.SessionID
	Kind      domain.SessionKind
	// SessionPrefix is the human-readable project prefix used to name the
	// orchestrator worktree. Defaults to a truncation of ProjectID when empty.
	SessionPrefix string
	Branch        string
	LastBranch    string
	// MergedHeads maps each merged pull request's last commit to the commit it landed as.
	MergedHeads map[string]string
	// FreshBranch never checks out a leftover local branch for a new
	// speculative task; a collision gets a new suffixed branch instead.
	FreshBranch      bool
	RequireNewBranch bool
	// BaseBranch is the explicitly configured branch new session branches are
	// created from. Empty asks the workspace adapter to resolve an authoritative
	// repository default; it must never infer from the checked-out branch.
	BaseBranch string
	// BaseRef is the exact canonical ref selected before any best-effort fetch.
	// Restore carries it forward without re-resolving repository defaults.
	BaseRef string
	// StartRef starts a FreshBranch at exactly this commit instead of the
	// repository default. Only session import sets it.
	StartRef string
	// RepoPath optionally overrides ProjectID-based repo resolution.
	RepoPath string
	// Path optionally supplies an existing managed worktree path for restore.
	Path string
	// StartPoint creates a fresh branch at this commit instead of the base
	// branch. Session forks use it to start at the source's HEAD.
	StartPoint string
	// Walled places the worktree in the sandbox's folder.
	Walled bool
}

// WorkspaceInfo describes a created workspace — where it lives and its branch.
type WorkspaceInfo struct {
	Path   string
	Branch string
	// BaseSHA pins the branch tip when this worktree was created. Speculative
	// cleanup uses it to avoid deleting any later user commit.
	BaseSHA string
	// BaseRef is the repository-default ref selected for session comparisons.
	// It can differ from the remote session ref used to seed the worktree.
	BaseRef   string
	SessionID domain.SessionID
	ProjectID domain.ProjectID
	// RepoPath optionally overrides ProjectID-based repo resolution. It is used
	// when the normal workspace lifecycle primitives operate on one child repo
	// inside a workspace project.
	RepoPath string
	// ReleaseAgentState is set when the session is being deleted, so it can no
	// longer be restored. Teardown may then remove an agent's restorable
	// conversation kept in the workspace (see hookutil.IsRestorableStateDir),
	// which an archive keeps so a later restore can resume it.
	ReleaseAgentState bool
}

// WorkspaceProjectConfig describes a multi-repo workspace session. RootRepoPath
// and child RepoPath values are absolute paths to the canonical repositories.
type WorkspaceProjectConfig struct {
	ProjectID        domain.ProjectID
	SessionID        domain.SessionID
	Kind             domain.SessionKind
	SessionPrefix    string
	Branch           string
	FreshBranch      bool
	RequireNewBranch bool
	// ReuseBranch checks out Branch itself in every repository, as it is where
	// it exists, for a session that moved here with its branches.
	ReuseBranch  bool
	RootRepoPath string
	// BaseBranch applies only to RootRepoPath. Empty asks the workspace adapter
	// to resolve that repository's default independently from every child.
	BaseBranch string
	BaseRef    string
	// StartRef starts the root worktree at exactly this commit. Only session
	// import sets it; child repositories already start from their BaseRef.
	StartRef string
	Repos    []WorkspaceProjectRepoConfig
}

// WorkspaceProjectRepoConfig describes one registered child repo in a
// workspace project session.
type WorkspaceProjectRepoConfig struct {
	Name         string
	RelativePath string
	RepoPath     string
	// BaseBranch applies only to RepoPath. Empty asks the workspace adapter to
	// resolve this repository's default independently from the workspace root.
	BaseBranch string
	BaseRef    string
}

// WorkspaceProjectInfo returns the root worktree plus every child worktree.
// Worktrees are ordered root first, then children in creation order.
type WorkspaceProjectInfo struct {
	Root      WorkspaceInfo
	Worktrees []WorkspaceRepoInfo
}

// WorkspaceRepoInfo describes one materialized repo worktree in a workspace
// project session.
type WorkspaceRepoInfo struct {
	RepoName string
	RepoPath string
	Path     string
	Branch   string
	BaseSHA  string
	// CreationSHA pins a speculative branch's initial tip for safe cleanup.
	// BaseSHA stays the comparison base and may be a different commit.
	CreationSHA string
	// BaseRef is the repository-default ref persisted with BaseSHA so comparisons
	// can recompute a merge base after that default advances or the session is
	// rebased. It can differ from the remote session ref used to seed the worktree.
	BaseRef      string
	SessionID    domain.SessionID
	ProjectID    domain.ProjectID
	RelativePath string
}
