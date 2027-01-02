package domain

import (
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// These ID types are distinct string types so they can't be swapped at a call
// site by accident.
type (
	// SessionID identifies a session.
	SessionID string
	// ProjectID identifies a project.
	ProjectID string
	// IssueID identifies a tracker issue.
	IssueID string
)

// StandaloneLinkProject matches the desktop scratchpad workspace id.
// ao://sessions/{project}/{session} needs two segments, and a standalone
// session has no project. The app routes this id to /sessions/{session}.
const StandaloneLinkProject ProjectID = "__standalone__"

// SessionKind distinguishes a worker session from an orchestrator session.
type SessionKind string

// Session kinds.
const (
	KindWorker       SessionKind = "worker"
	KindOrchestrator SessionKind = "orchestrator"
	// KindSubagent is a helper another session started. It is a chat, is left
	// out of session lists, and ends with its parent.
	KindSubagent SessionKind = "subagent"
)

// ConversationCheckpointState records which main-turn boundaries AO has
// durably observed for the hook-derived replay checkpoint. The legacy value is
// intentionally distinct: rows written before owner/event scoping may still be
// enforced by an ordinary switch, but only those text dimensions may be waived
// by explicit provider-history consent.
type ConversationCheckpointState string

// Conversation checkpoint states, from unscoped legacy data through a fully
// observed main-turn boundary.
const (
	ConversationCheckpointLegacy ConversationCheckpointState = "legacy"
	ConversationCheckpointEmpty  ConversationCheckpointState = "empty"
	// ConversationCheckpointCoordination records an AO-authored turn boundary.
	// It carries across a prompt-submit/Stop pair so provider coordination can
	// never be promoted into replay evidence, even when Stop omits the prompt.
	ConversationCheckpointCoordination ConversationCheckpointState = "coordination"
	ConversationCheckpointPrompt       ConversationCheckpointState = "prompt"
	ConversationCheckpointComplete     ConversationCheckpointState = "complete"
)

// Trusted reports whether the checkpoint was collected by the scoped
// main-turn state machine rather than inherited from pre-provenance storage.
func (s ConversationCheckpointState) Trusted() bool {
	return s == ConversationCheckpointPrompt || s == ConversationCheckpointComplete
}

// ConversationCheckpointOrigin classifies the main-turn boundary reported by
// a provider hook. Empty preserves compatibility with older hook clients.
type ConversationCheckpointOrigin string

// Conversation checkpoint origins distinguish compatibility traffic, real
// human turns, and AO-authored coordination turns.
const (
	ConversationCheckpointOriginUnknown      ConversationCheckpointOrigin = ""
	ConversationCheckpointOriginHuman        ConversationCheckpointOrigin = "human"
	ConversationCheckpointOriginCoordination ConversationCheckpointOrigin = "coordination"
)

// Valid reports whether an activity request carries a supported origin.
func (o ConversationCheckpointOrigin) Valid() bool {
	return o == ConversationCheckpointOriginUnknown ||
		o == ConversationCheckpointOriginHuman ||
		o == ConversationCheckpointOriginCoordination
}

// SessionOutputType is the durable summary of what kind of output a session
// currently owns.
type SessionOutputType string

// Session output types. PRAndArtifact is a distinct value rather than two
// independent flags: the output-kind set is small and expected to stay that
// way, so an explicit enumerated combination is simpler to persist, validate,
// and read than a bitmask or a join table.
const (
	SessionOutputNone          SessionOutputType = "none"
	SessionOutputPR            SessionOutputType = "pr"
	SessionOutputArtifact      SessionOutputType = "artifact"
	SessionOutputPRAndArtifact SessionOutputType = "pr_artifact"
)

// RequestedOutput is the deliverable a spawn asks for. Empty is the ordinary
// task flow; it does not change derived status or the Kanban column.
type RequestedOutput string

// RequestedOutputArtifact asks the agent to deliver a file in the session's
// artifact directory instead of a pull request.
const RequestedOutputArtifact RequestedOutput = "artifact"

// RequestedOutputLegacyOnboarding is stored on sessions from the removed
// first-run onboarding chat. Read-only: Valid rejects it for new spawns.
const RequestedOutputLegacyOnboarding RequestedOutput = "onboarding"

// RequestedOutputRoutine marks a worker the daemon starts for an orchestrator
// routine. It is hidden from the user, reports to the orchestrator, and is
// removed after its result is delivered. Only the daemon sets it.
const RequestedOutputRoutine RequestedOutput = "routine"

// Valid reports whether k is empty or a known output kind.
func (k RequestedOutput) Valid() bool {
	return k == "" || k == RequestedOutputArtifact
}

// HasPR reports whether a session's output includes a claimed/observed PR.
func (t SessionOutputType) HasPR() bool {
	return t == SessionOutputPR || t == SessionOutputPRAndArtifact
}

// HasArtifact reports whether a session's output includes at least one
// artifact file.
func (t SessionOutputType) HasArtifact() bool {
	return t == SessionOutputArtifact || t == SessionOutputPRAndArtifact
}

// SessionArtifactKind is the UI-facing kind of one file artifact.
type SessionArtifactKind string

// Session artifact kinds.
const (
	SessionArtifactHTML     SessionArtifactKind = "html"
	SessionArtifactMarkdown SessionArtifactKind = "markdown"
	SessionArtifactGeneric  SessionArtifactKind = "file"
)

// MaxArtifactRegistrationPaths bounds how many paths one ao artifact add sends.
const MaxArtifactRegistrationPaths = 100

// ArtifactTotals counts the files in a session's artifact directory.
type ArtifactTotals struct {
	Files int   `json:"files"`
	Bytes int64 `json:"bytes"`
}

// SessionArtifactFile is one session-owned file discovered inside artifact_dir.
type SessionArtifactFile struct {
	// ID is the artifact's identity, kept across renames. It is empty for a
	// file AO does not track yet.
	ID          string              `json:"id,omitempty"`
	DeleteToken string              `json:"deleteToken,omitempty"`
	Path        string              `json:"path"`
	Name        string              `json:"name"`
	Kind        SessionArtifactKind `json:"kind" enum:"html,markdown,file"`
	Size        int64               `json:"size"`
	UpdatedAt   time.Time           `json:"updatedAt"`
	ShareURL    string              `json:"shareUrl,omitempty"`
	// ShareAccess is who ShareURL opens for, as the desktop last recorded it:
	// restricted (invited people only) or anyone. Empty when not recorded.
	ShareAccess string `json:"shareAccess,omitempty"`
	// Registered is set on a file the agent registered as a deliverable, or
	// inside a bundle directory it registered.
	Registered bool `json:"registered,omitempty"`
	// PreviousPaths are the paths the artifact had before it was renamed, most
	// recent last, so a link to one of them still finds it.
	PreviousPaths []string `json:"previousPaths,omitempty"`
}

// CountedArtifact binds a listed artifact ID to the file seen at its path.
type CountedArtifact struct {
	ID          string
	DeleteToken string
}

// FileIdentity names a file on disk independently of its path: a rename keeps
// it, while a copy or a newly written file gets another. Birth is the file's
// creation time in nanoseconds, zero where the platform does not report it or
// a rename can change it; a file with neither it nor a Generation is never taken
// for a renamed file, because an inode number alone is reused once its file is
// deleted.
//
// Linux birth times come from a coarse clock, so a file written right after
// another is deleted can get both its inode and its birth time. There
// Generation, the inode's generation number, tells them apart; where the file
// system has none, ModTime does instead, and a file renamed and then modified
// before AO next looks counts as a new file. On Windows Ino is the NTFS file
// index, and Generation the part of it that counts its reuse.
type FileIdentity struct {
	Dev        uint64
	Ino        uint64
	Birth      int64
	Generation uint64
	ModTime    int64
}

// SessionArtifactRegistration is a validated deliverable and the file observed
// at its path, so registration can recognize a rename before the first scan.
// Bundle is whether the path was a bundle directory, for telemetry; it is not
// stored.
type SessionArtifactRegistration struct {
	Path   string
	File   FileIdentity
	Bundle bool
}

// SameFile reports whether f and other name the same file, and both are
// complete enough to tell.
func (f FileIdentity) SameFile(other FileIdentity) bool {
	return f.Ino != 0 && (f.Birth != 0 || f.Generation != 0) && f == other
}

// SessionArtifactRecord is the stored identity of one tracked file or bundle
// directory in a session's artifact directory. Path changes on a rename; ID
// does not.
type SessionArtifactRecord struct {
	ID           string
	SessionID    SessionID
	Path         string
	RegisteredAt *time.Time
	// SavedAt is set only on files the user saved from chat.
	SavedAt       *time.Time
	File          FileIdentity
	PreviousPaths []string
	CreatedAt     time.Time
	// HasVersions reports that the row's path has kept versions. Only the
	// listing a scan reads sets it.
	HasVersions bool
}

// ErrSessionArtifactsChanged reports artifact changes planned from rows that
// have changed since; nothing was applied, and the next scan plans again.
var ErrSessionArtifactsChanged = errors.New("session artifacts changed since they were read")

// SessionArtifactChanges is what one scan of a session's artifact directory
// changes in its artifact rows.
type SessionArtifactChanges struct {
	// Insert adds rows for files seen for the first time.
	Insert []SessionArtifactRecord
	// Move gives renamed artifacts their new path, with their version rows.
	Move []SessionArtifactMove
	// SetFile records the file now at a row's path: a file replaced in place,
	// or none for a file that is gone.
	SetFile []SessionArtifactFileUpdate
	// Drop removes rows of files that were gone before a renamed artifact took
	// their path, with their version rows.
	Drop []SessionArtifactFileUpdate
	// Forget removes rows of files that are gone and were never registered
	// nor versioned, such as an editor's temporary files. A row with version
	// history is kept, with no file, as SetFile would.
	Forget []SessionArtifactFileUpdate
}

// Empty reports whether c changes nothing.
func (c SessionArtifactChanges) Empty() bool {
	return len(c.Insert) == 0 && len(c.Move) == 0 && len(c.SetFile) == 0 && len(c.Drop) == 0 && len(c.Forget) == 0
}

// SessionArtifactMove is one renamed artifact.
type SessionArtifactMove struct {
	ID            string
	From          string
	To            string
	File          FileIdentity
	PreviousPaths []string
}

// SessionArtifactFileUpdate names one artifact row by ID and current path.
type SessionArtifactFileUpdate struct {
	ID   string
	Path string
	File FileIdentity
}

// SessionArtifactVersion is one immutable snapshot of a session artifact file.
// It belongs to the artifact, whose path when it was read is Path.
// Its content is the blob named by SHA256 in the session's version store;
// ModTime is the file's observed modification time when it was captured.
type SessionArtifactVersion struct {
	ArtifactID  string
	SessionID   SessionID
	Path        string
	Version     int64
	SHA256      string
	Size        int64
	ContentType string
	ModTime     time.Time
	CreatedAt   time.Time
	// Source is who wrote the version: the agent, or the user through an
	// artifact save or restore.
	Source ArtifactVersionSource
	// Harness is the agent that was running the session when the version was
	// recorded; empty for a version recorded before this was kept.
	Harness AgentHarness
	// RestoredFrom is the version number whose content a restore wrote back;
	// zero for a version that is not a restore.
	RestoredFrom int64
}

// ArtifactVersionSource names who wrote an artifact version.
type ArtifactVersionSource string

const (
	// ArtifactVersionSourceAgent marks a version the session's agent wrote.
	ArtifactVersionSourceAgent ArtifactVersionSource = "agent"
	// ArtifactVersionSourceUser marks a version saved or restored in the app.
	ArtifactVersionSourceUser ArtifactVersionSource = "user"
)

// ImportedMessage is one visible message read from a provider's native history.
type ImportedMessage struct {
	Role MessageRole
	Text string
	At   time.Time
}

// SessionImportSource keeps provider provenance and durable workspace adoption facts.
// Importing does not grant AO ownership of the source working directory.
type SessionImportSource struct {
	NativeID      string `json:"nativeId"`
	ConfigDir     string `json:"configDir"`
	CWD           string `json:"cwd"`
	Adopted       bool   `json:"adopted"`
	Transferred   bool   `json:"transferred"`
	Prepared      bool   `json:"prepared"`
	WorkingSubdir string `json:"workingSubdir,omitempty"`
	// ResumeCwd is the launch directory AO prepared a directory-keyed provider's
	// session for on the first open (see ports.AgentImportedSessionRelocator).
	// Every later launch of the session uses it, so the provider keeps finding
	// the same copy even if WorkingSubdir appears or disappears in between.
	ResumeCwd string `json:"resumeCwd,omitempty"`
	// ResumeNativeID and ResumeConfigDir name a provider-created import/fork.
	// NativeID and ConfigDir remain the immutable source/deduplication identity.
	ResumeNativeID       string `json:"resumeNativeId,omitempty"`
	ResumeConfigDir      string `json:"resumeConfigDir,omitempty"`
	ResumeTranscriptPath string `json:"resumeTranscriptPath,omitempty"`
	// Fingerprint pins optional provider content/sidecar evidence from selection.
	// First-open native preparation must verify it before copying that source.
	Fingerprint string `json:"fingerprint,omitempty"`
	// HistoryThrough is the last conversation sequence the provider replayed
	// while adopting. The timeline shows the archive in place of that replay.
	HistoryThrough int64 `json:"historyThrough,omitempty"`
}

// CloudOrigin names the Cloud session that started a session on this computer.
type CloudOrigin struct {
	SessionID   string `json:"sessionId"`
	Name        string `json:"name"`
	ProjectName string `json:"projectName"`
	// Walled means the owner had to allow the Cloud session first. AO Cloud reads it.
	Walled bool `json:"walled"`
}

// SessionMetadata is the typed, off-status metadata for a session: operational
// handles and seed inputs used by Session Manager and reaper.
type SessionMetadata struct {
	ImportSource *SessionImportSource `json:"-"`

	// Permissions pins the resolved launch policy independently of future project defaults.
	Permissions PermissionMode `json:"permissions,omitempty"`

	Branch            string `json:"branch,omitempty"`
	WorkspacePath     string `json:"workspacePath,omitempty"`
	WorkspaceRepoPath string `json:"workspaceRepoPath,omitempty"`
	DiffBaseSHA       string `json:"diffBaseSha,omitempty"`
	DiffBaseRef       string `json:"diffBaseRef,omitempty"`
	RuntimeHandleID   string `json:"runtimeHandleId,omitempty"`
	RuntimeLaunchID   string `json:"runtimeLaunchId,omitempty"`
	// RuntimeReleasedLaunchID is the launch whose terminal AO destroyed on
	// purpose while keeping the session (an agent exit), or found already gone
	// at startup. Its runtime's death is then not a crash. It names one launch,
	// so a new launch is never covered.
	RuntimeReleasedLaunchID string `json:"-"`
	AgentSessionID          string `json:"agentSessionId,omitempty"`
	// AgentSessionIDLaunchID identifies the terminal runtime generation proven to
	// own AgentSessionID. Usually that proof comes from a provider hook. A
	// coordinated Chat-to-TUI handoff may also establish it by launching the
	// target with the exact structured provider id transferred from Chat.
	AgentSessionIDLaunchID   string    `json:"-"`
	NativeIdentityObservedAt time.Time `json:"-"`
	Prompt                   string    `json:"prompt,omitempty"`
	// LatestUserPrompt is the latest real user-authored task direction observed
	// for this AO session. Internal AO coordination messages (for example an
	// agent-switch handoff request) must not replace it.
	LatestUserPrompt string `json:"latestUserPrompt,omitempty"`
	// LatestUserPromptAt is when LatestUserPrompt was submitted. It is kept as a
	// separate durable fact because SessionRecord.UpdatedAt also changes for
	// lifecycle, SCM, preview, and preference updates.
	LatestUserPromptAt time.Time `json:"-"`
	// LatestInteractionAt records deliberate direction independently of human authorship.
	LatestInteractionAt time.Time `json:"-"`
	// EngagedAt is when the session was last restored, had a manual desktop merge, or last took a person's steer, queued message, answer, or side-chat question.
	EngagedAt time.Time `json:"-"`
	// LatestAssistantUpdate is the latest user-facing assistant update observed
	// before any internal agent-switch coordination turn.
	LatestAssistantUpdate   string    `json:"latestAssistantUpdate,omitempty"`
	LatestAssistantUpdateAt time.Time `json:"-"`
	// ConversationCheckpointState and its owner provenance are internal replay
	// safety facts. They survive daemon restart but are not part of the session
	// presentation model.
	ConversationCheckpointState      ConversationCheckpointState `json:"-"`
	ConversationCheckpointGeneration string                      `json:"-"`
	ConversationCheckpointNativeID   string                      `json:"-"`
	ConversationCheckpointTurnID     string                      `json:"-"`
	NativeCheckpointEvidence         string                      `json:"-"`
	// ConversationCheckpointUnsettled records a scoped Stop that could not be
	// correlated with a prompt boundary. Without a provider turn identity there
	// is no collision-safe way to prove native replay crossed that boundary, so a
	// Chat handoff must fail closed until a newer canonical prompt supersedes it.
	ConversationCheckpointUnsettled bool `json:"-"`
	// NativeTranscriptPath is the read-only transcript path for the currently
	// active native agent session when its provider exposes one. Retained
	// provider-specific paths also live on AgentNativeSession records.
	NativeTranscriptPath string `json:"nativeTranscriptPath,omitempty"`
	// ClaudeActivityFacts records parent-turn and subagent hook facts for the
	// current runtime launch. It is internal native evidence, not display status.
	ClaudeActivityFacts string `json:"-"`
	// CodexActivityFacts records parent-turn and native child hook facts for the
	// current runtime launch. It is internal evidence, not display status.
	CodexActivityFacts string `json:"-"`
	// ProviderConversationID is the opaque handle a Chat driver needs to resume
	// this session's provider conversation after a restart (a Codex thread id
	// today). Normally empty for TUI sessions. It remains a distinct field from
	// AgentSessionID because most harnesses do not prove those protocol identities
	// interchangeable; the interface-transition coordinator copies one value into
	// both only after the adapter explicitly declares that equivalence.
	ProviderConversationID string `json:"providerConversationId,omitempty"`
	// ControllerGeneration is rotated each time a Chat controller is started for
	// this session. Events carrying an older generation are rejected, so a
	// controller that is dying cannot mutate the session that replaced it. Not
	// the same fence as RuntimeLaunchID, which covers terminal runtimes.
	ControllerGeneration string `json:"controllerGeneration,omitempty"`
	// PreviewURL is the browser preview target the desktop app opens for this
	// session. Set via `ao preview` (POST /sessions/{id}/preview); persisted so
	// it survives a daemon restart. Empty means no preview has been requested.
	PreviewURL string `json:"previewUrl,omitempty"`
	// PreviewRevision is a monotonic counter bumped on every `ao preview` call,
	// even when PreviewURL is unchanged. The desktop browser panel keys
	// navigation on it so a repeated `ao preview <same-url>` still refreshes.
	PreviewRevision int64 `json:"previewRevision,omitempty"`
	// Model is the agent model this session resolved to at spawn time, including
	// any per-spawn --model override. Empty means the agent's default model.
	Model string `json:"model,omitempty"`
	// Effort is the reasoning level resolved with Model at spawn time. Empty
	// means the provider default, including an explicit task-level reset. The
	// resolved value is pinned so project-default changes cannot alter resume.
	Effort string `json:"effort,omitempty"`
	// RoleAgent is the agent the project named for this session's role when
	// the session's agent was last chosen: at spawn, or by switching to another
	// agent. A project setting that differs from it changed afterwards. A
	// session's own agent differing from the setting is not drift: a spawn or
	// switch may pick any agent. Empty for sessions from before it was recorded.
	RoleAgent AgentHarness `json:"-"`
	// ArtifactDir is the session-owned artifact directory under AO's data dir.
	// It is outside the git workspace and is never exposed directly on the API.
	ArtifactDir string `json:"-"`
	// BrowserCapabilityVerifier is a one-way verifier for the random browser
	// capability held by this session's worker process. The bearer token itself
	// is never persisted, so reading the database cannot grant access to another
	// session. Keeping the verifier durable lets a surviving worker authenticate
	// after the desktop app or daemon restarts.
	BrowserCapabilityVerifier string `json:"-"`
}

// SessionMove records the AO Cloud session a session moved to.
type SessionMove struct {
	MoveID    string    `json:"moveId"`
	OrgID     string    `json:"orgId"`
	SessionID string    `json:"sessionId"`
	At        time.Time `json:"at"`
}

// PreviewSession carries only the fields used by the frequent preview scan.
type PreviewSession struct {
	ID              SessionID
	Kind            SessionKind
	IsTerminated    bool
	WorkspacePath   string
	PreviewURL      string
	PreviewRevision int64
}

// AutoFixSwitches names a session's automatic fixing switches to change. Nil
// leaves a switch as it is.
type AutoFixSwitches struct {
	CI, Review, Conflicts *bool
}

// SessionRecord is the persistence shape. It intentionally stores only durable
// facts: identity, agent harness, activity_state, is_terminated, and operational
// metadata. The user-facing Status is derived from these facts plus PR facts.
type SessionRecord struct {
	ID        SessionID `json:"id"`
	ProjectID ProjectID `json:"projectId,omitempty"`
	// AutomationRunID is the optional durable origin for an unattended spawn.
	// It is internal lifecycle data, not part of the session API read model.
	AutomationRunID *AutomationRunID `json:"-"`
	// AutomationLaunchCompleted is set atomically with the final lifecycle
	// commit. A seed carrying AutomationRunID alone is not proof that its
	// workspace/controller launch completed.
	AutomationLaunchCompleted bool `json:"-"`
	// ParentSessionID is the session that started this one. Empty for a
	// session a person started, or after the parent was deleted.
	ParentSessionID SessionID `json:"parentSessionId,omitempty"`
	// StartedByUser marks a worker the user started themselves, not an orchestrator, issue intake or a
	// schedule. Orchestrator V2 saves its reports without delivering them. On a subagent it marks a tab
	// chat (IsTabChat).
	StartedByUser bool `json:"-"`
	// CloudOrigin is the Cloud session that started this one on this computer.
	CloudOrigin *CloudOrigin `json:"cloudOrigin,omitempty"`
	// BrowserTemporary opens this session's browser signed out, with its own data.
	BrowserTemporary bool   `json:"browserTemporary,omitempty"`
	OwnerID          string `json:"-"`
	OwnerName        string `json:"ownerName,omitempty"`
	// WorkspaceLayout is the folder shape the session was created with.
	WorkspaceLayout SessionWorkspaceLayout `json:"-"`
	// IdentityRevisionTold is the identity revision this orchestrator was last told of.
	IdentityRevisionTold int64 `json:"-"`
	// ClientRequestID binds one manual task creation attempt to its durable row.
	// A retry may return this row only after ClientRequestCommitted is set.
	ClientRequestID        string `json:"-"`
	ClientRequestHash      string `json:"-"`
	ClientRequestCommitted bool   `json:"-"`
	// FileIn is the folder a new session is filed in as its row is written, made then when it is new.
	FileIn  *SessionFolder `json:"-"`
	IssueID IssueID        `json:"issueId,omitempty"`
	Kind    SessionKind    `json:"kind"`
	Harness AgentHarness   `json:"harness,omitempty"`
	// ReviewerHarness is this session's preferred reviewer. Empty delegates to
	// the project configuration.
	ReviewerHarness   ReviewerHarness `json:"reviewerHarness,omitempty" enum:"claude-code,codex,copilot,cursor,kilocode,opencode,opencode-v2,kiro,pi,agy,devin,droid,kimi,kimchi,muse,amp,aider,grok,crush,auggie,cline,autohand"`
	ReviewerConfig    AgentConfig     `json:"reviewerConfig,omitempty"`
	AutoReviewEnabled bool            `json:"autoReviewEnabled"`
	DisplayName       string          `json:"displayName,omitempty"`
	// DisplayNameExplicit marks a name a person or caller chose, which outranks
	// a terminal program's title. Generated and prompt-derived names do not.
	DisplayNameExplicit bool `json:"-"`
	// Mode is the session's currently committed conversation controller. Every
	// send, restore, kill, and reaper decision dispatches from it. Only the
	// durable interface-transition coordinator may change it; the daemon default
	// never changes an existing session. Rows written before Chat mode existed
	// read back as SessionModeTUI.
	Mode     SessionMode `json:"mode" enum:"chat,tui"`
	Activity Activity    `json:"activity"`
	// FirstSignalAt is when the FIRST agent hook callback arrived for the
	// current spawn/restore: raw signal receipt, independent of the derived
	// activity state. Zero means no hook has ever reported, which deriveStatus
	// surfaces as StatusNoSignal after a grace period. Internal fact, not part
	// of the API read model.
	FirstSignalAt time.Time `json:"-"`
	IsTerminated  bool      `json:"isTerminated"`
	// HibernatedAt records that the idle Chat controller was stopped while the
	// session and conversation remain resumable. Nil means no recorded hibernation.
	HibernatedAt *time.Time `json:"hibernatedAt,omitempty"`
	// MovedTo is set when the session moved to AO Cloud. The session is
	// archived here and continues there, so it must not run here again.
	MovedTo *SessionMove `json:"movedTo,omitempty"`
	// MoveConversationPlaced is set on a session moved here from AO Cloud once
	// its conversation and the conversation's sidecar folder are placed.
	MoveConversationPlaced bool `json:"-"`
	// MoveStarted is the move id of a move to AO Cloud whose export pushed the
	// branch and that has neither finished nor been rolled back. Restoring at
	// startup leaves such a session stopped; an explicit restore or resume ends
	// the move here and clears it. The app finishes that move under this id
	// instead of starting a second one.
	MoveStarted string `json:"moveStarted,omitempty"`
	// StaleBinary is set while the session's current launch still runs a
	// harness release an update has since replaced. It is derived when the row
	// is read: any later launch starts on the installed release and reads as
	// current without a write.
	StaleBinary *SessionStaleBinary `json:"staleBinary,omitempty"`
	// TerminateOnPRMerge is a user-controlled lifecycle policy. When enabled,
	// completing the session's PR set through a merge tears down the session.
	TerminateOnPRMerge  bool              `json:"terminateOnPrMerge"`
	AutoInjectReview    bool              `json:"autoInjectReview"`
	AutoInjectCI        bool              `json:"autoInjectCI"`
	AutoInjectConflicts bool              `json:"autoInjectConflicts"`
	OutputType          SessionOutputType `json:"outputType" enum:"none,pr,artifact,pr_artifact"`
	// RequestedOutput is the deliverable requested at spawn. It is fixed after
	// insertion so restore and agent switching rebuild the same worker prompt.
	RequestedOutput RequestedOutput `json:"requestedOutput,omitempty" enum:"artifact,onboarding"`
	Metadata        SessionMetadata `json:"-"`
	// CleanupGeneration is a monotonic counter bumped each time the session is
	// un-terminated (spawn/restore). The terminal-resource reconciler stamps its
	// durable cleanup facts with the generation they were written for so a
	// finalize started under an earlier terminal episode cannot satisfy a later
	// one. Internal fact, not part of the API read model.
	CleanupGeneration int64      `json:"-"`
	Revision          int64      `json:"-"` // Database-owned row revision, independent of event timestamps.
	CreatedAt         time.Time  `json:"createdAt"`
	UpdatedAt         time.Time  `json:"updatedAt"`
	IsPinned          bool       `json:"isPinned"`
	PinnedAt          *time.Time `json:"pinnedAt,omitempty"`
	// IsTaskPreparation marks a hidden row that only reserves identity and a
	// speculative worktree for the New Task dialog. Claiming it clears the flag
	// before the session becomes visible; cancellation and startup reconciliation
	// delete it after reclaiming the worktree.
	IsTaskPreparation bool `json:"-"`
	// ProvisionState is how far a Chat spawn has got. A Chat spawn answers the
	// API as soon as the row and its conversation exist, so a session can be
	// visible — and receive queued messages — before its worktree and controller
	// do. Sessions written before asynchronous spawn existed read back as
	// SessionProvisionReady.
	ProvisionState SessionProvisionState `json:"provisionState,omitempty" enum:"provisioning,ready,failed"`
	// ProvisionError explains a failed start in the user's terms. It is kept on
	// the row rather than discarded with it, because the user is already looking
	// at the session by the time the start can fail.
	ProvisionError string `json:"provisionError,omitempty"`
	// ProvisionSteps is the checklist an asynchronous Chat start works through,
	// in order. It is written only by that background start, at each stage
	// boundary, and kept after the start settles. A step still running when the
	// session reads ProvisionState failed is the step that failed.
	ProvisionSteps []SessionProvisionStep `json:"provisionSteps,omitempty"`
	// BranchState is what the daemon last observed about the session branch:
	// its commits on top of the base and whether they reached the remote. The
	// branch-state reconcile writes it only when a fact changes; nil until the first
	// observation, and a failed git read keeps the last known value.
	BranchState *SessionBranchState `json:"branchState,omitempty"`
	// BranchNaming is set while a task's generated branch name is on the way:
	// from the start of naming until the background rename settles. Clients keep
	// the temporary branch private meanwhile. Written only by its narrow setter.
	BranchNaming bool `json:"branchNaming,omitempty"`
	// TemporaryBranch is the branch a task started on before its generated name
	// replaced it. The session keeps owning refs under it, and full-row writes
	// never put it back. Written only by the rename.
	TemporaryBranch string `json:"-"`
}

// SessionStaleBinary describes a launch left on a replaced harness release.
type SessionStaleBinary struct {
	// Version is the release now installed, which the session moves to.
	Version string `json:"version" description:"Harness release now installed; the session moves to it on its next launch."`
	// Since is when an update first left this launch on an older release.
	Since time.Time `json:"since"`
	// SwitchFailedAt is set when an automatic move to Version failed. The
	// session keeps its queued messages and waits for the user to resume it.
	SwitchFailedAt *time.Time `json:"switchFailedAt,omitempty"`
}

// SessionWaitReason says why an update that runs when sessions are idle is
// still waiting for a session.
type SessionWaitReason string

const (
	// SessionWaitWorking means the agent is taking a turn.
	SessionWaitWorking SessionWaitReason = "working"
	// SessionWaitCommand means the agent runs a command, such as a dev server.
	SessionWaitCommand SessionWaitReason = "command"
	// SessionWaitApproval means the agent waits for the user's answer.
	SessionWaitApproval SessionWaitReason = "approval"
	// SessionWaitStarting means the session is still starting.
	SessionWaitStarting SessionWaitReason = "starting"
	// SessionWaitReviewer means a reviewer runs the harness.
	SessionWaitReviewer SessionWaitReason = "reviewer"
	// SessionWaitResume means a terminal could not be started again on its own
	// conversation, so it is not stopped for the update; it waits until it ends.
	SessionWaitResume SessionWaitReason = "resume"
)

// SessionWait is one session an update waits for.
type SessionWait struct {
	SessionID SessionID         `json:"sessionId"`
	Reason    SessionWaitReason `json:"reason" enum:"working,command,approval,starting,reviewer,resume"`
}

// SessionBranchState is the session branch's commit and push facts.
type SessionBranchState struct {
	Branch string `json:"branch,omitempty"`
	// Commits is how many commits the branch has on top of its base.
	Commits int `json:"commits"`
	// RemoteBranch is the remote-tracking branch, such as "origin/feat/x". Its
	// remote is the one git config pushes the branch to, or else a remote that
	// has the branch, preferring one at the local tip, then origin.
	// Empty means the branch has never been pushed.
	RemoteBranch string `json:"remoteBranch,omitempty"`
	RemoteHead   string `json:"remoteHead,omitempty"`
	// Unpushed is how many branch commits are not on RemoteBranch. It equals
	// Commits while RemoteBranch is empty.
	Unpushed int `json:"unpushed"`
	// RemoteAhead is how many commits RemoteBranch has that the branch does
	// not, as of the last fetch: someone else pushed, or the remote branch was
	// force-moved. While it is above zero a plain push would be refused (or,
	// forced, would drop those commits). Zero while RemoteBranch is empty.
	RemoteAhead int `json:"remoteAhead,omitempty"`
	// Base is the short name of the branch Commits and Behind are counted
	// against, such as "main". Empty when the base is known only as a commit,
	// in which case Behind is not known.
	Base string `json:"base,omitempty"`
	// BaseRef is the exact ref that was read for Base, such as "origin/main".
	BaseRef string `json:"baseRef,omitempty"`
	// Behind is how many commits Base has that the branch does not. Only
	// meaningful when Base is set.
	Behind int `json:"behind"`
	// Head is the branch's tip commit, so a client can tell work that already
	// shipped in a merged PR from new work.
	Head string `json:"head,omitempty"`
	// Conflicts reports that merging the branch into Base would conflict, read
	// locally before any provider says so. False also covers "could not tell".
	Conflicts bool `json:"conflicts"`
}

// SessionProvisionStepID names one stage of an asynchronous Chat start.
type SessionProvisionStepID string

// Start-up stages, in the order a start runs them. A start includes only the
// stages it will actually run: a prepared worktree skips the fetch, and setup
// appears only when the project has post-create commands.
const (
	SessionProvisionStepFetch    SessionProvisionStepID = "fetch"
	SessionProvisionStepWorktree SessionProvisionStepID = "worktree"
	SessionProvisionStepSetup    SessionProvisionStepID = "setup"
	SessionProvisionStepAgent    SessionProvisionStepID = "agent"
)

// SessionProvisionStepStatus is how far one start-up stage has got.
type SessionProvisionStepStatus string

// Start-up stage statuses.
const (
	SessionProvisionStepPending SessionProvisionStepStatus = "pending"
	SessionProvisionStepRunning SessionProvisionStepStatus = "running"
	SessionProvisionStepDone    SessionProvisionStepStatus = "done"
)

// SessionProvisionStep is one row of a start's checklist.
type SessionProvisionStep struct {
	ID        SessionProvisionStepID     `json:"id" enum:"fetch,worktree,setup,agent"`
	Status    SessionProvisionStepStatus `json:"status" enum:"pending,running,done"`
	StartedAt *time.Time                 `json:"startedAt,omitempty"`
	EndedAt   *time.Time                 `json:"endedAt,omitempty"`
}

// EligibleForChatHibernation is the cheap durable-fact filter. The chat service
// still checks live provider work and view leases under its controller gate.
func (s SessionRecord) EligibleForChatHibernation() bool {
	return NormalizeSessionMode(s.Mode) == SessionModeChat &&
		// Orchestrators stay awake: workers report to them.
		s.Kind != KindOrchestrator &&
		!s.IsTerminated && !s.IsTaskPreparation && s.ProvisionState.WithDefault() == SessionProvisionReady &&
		s.HibernatedAt == nil && s.Activity.State == ActivityIdle &&
		!s.Activity.LastActivityAt.IsZero() &&
		strings.TrimSpace(s.Metadata.ProviderConversationID) != ""
}

// LiveSubagent is an unarchived subagent's parent and state. Tab chats are not listed.
type LiveSubagent struct {
	ID              SessionID
	ParentSessionID SessionID
	Activity        ActivityState
	ProvisionState  SessionProvisionState
}

// SessionProvisionState is a session's start-up progress.
type SessionProvisionState string

// TaskPreparationToken identifies one speculative task workspace. It is opaque
// outside the session manager even though the current implementation reserves a
// session id as its value.
type TaskPreparationToken string

const (
	// SessionProvisionProvisioning means the row and its conversation exist; the
	// worktree, the agent controller, or both do not yet. Messages sent now are
	// queued and dispatched by the controller when it arrives.
	SessionProvisionProvisioning SessionProvisionState = "provisioning"
	// SessionProvisionReady means the session owns everything a spawn creates. This is
	// the zero value's meaning, so rows predating asynchronous spawn are ready.
	SessionProvisionReady SessionProvisionState = "ready"
	// SessionProvisionFailed means the start did not complete. The row, its
	// conversation, and anything queued into it survive so the user can retry.
	SessionProvisionFailed SessionProvisionState = "failed"
)

// WithDefault resolves the zero value to ready.
func (s SessionProvisionState) WithDefault() SessionProvisionState {
	if s == "" {
		return SessionProvisionReady
	}
	return s
}

// IsProvisioning reports whether the session is still being built.
func (s SessionProvisionState) IsProvisioning() bool {
	return s == SessionProvisionProvisioning
}

// IsStandalone reports whether the session has no registered project owner.
func (s SessionRecord) IsStandalone() bool { return s.ProjectID == "" }

// HoldsBranch reports whether Metadata.Branch is the session's own checkout. A
// chat start without a worktree only records the branch it was asked for.
func (s SessionRecord) HoldsBranch() bool {
	return s.Metadata.Branch != "" &&
		(s.Metadata.WorkspacePath != "" || s.ProvisionState.WithDefault() == SessionProvisionReady)
}

// BorrowsWorkspace reports a subagent that works in its parent's folder. Its
// own WorkspacePath stays empty, so no cleanup can reach that folder.
func (s SessionRecord) BorrowsWorkspace() bool {
	return s.Kind == KindSubagent && s.Metadata.WorkspacePath == ""
}

// IsTabChat reports a chat the user opened in a tab beside its parent. It is
// theirs: it never reports to its parent or shows in the parent's status.
func (s SessionRecord) IsTabChat() bool {
	return s.Kind == KindSubagent && s.StartedByUser
}

// RuntimeReleased reports that AO ended the current terminal launch on purpose
// and kept the session stopped. That launch's runtime is gone by design, so its
// death is not a crash; a resume starts a new launch, which this never covers.
func (s SessionRecord) RuntimeReleased() bool {
	launch := s.Metadata.RuntimeLaunchID
	return s.Activity.State == ActivityExited && launch != "" && s.Metadata.RuntimeReleasedLaunchID == launch
}

// MidTurnForMergeArchive distinguishes a finished turn from an unanswered prompt.
func (r SessionRecord) MidTurnForMergeArchive() bool {
	return r.Activity.State == ActivityActive || r.Activity.State == ActivityBlocked ||
		(r.Activity.State == ActivityWaitingInput &&
			r.Metadata.ConversationCheckpointState == ConversationCheckpointPrompt && !r.Metadata.ConversationCheckpointUnsettled)
}

// SessionControllerOwner is the durable identity of the process/controller
// currently allowed to act for a session. Narrow lifecycle writes compare this
// snapshot before updating so stale launch work cannot mutate a replacement.
type SessionControllerOwner struct {
	Harness                AgentHarness
	Mode                   SessionMode
	IsTerminated           bool
	RuntimeLaunchID        string
	AgentSessionID         string
	AgentSessionIDLaunchID string
	ProviderConversationID string
	ControllerGeneration   string
}

// ControllerOwner returns the fields that fence process/controller ownership.
func (r SessionRecord) ControllerOwner() SessionControllerOwner {
	return SessionControllerOwner{
		Harness:                r.Harness,
		Mode:                   NormalizeSessionMode(r.Mode),
		IsTerminated:           r.IsTerminated,
		RuntimeLaunchID:        r.Metadata.RuntimeLaunchID,
		AgentSessionID:         r.Metadata.AgentSessionID,
		AgentSessionIDLaunchID: r.Metadata.AgentSessionIDLaunchID,
		ProviderConversationID: r.Metadata.ProviderConversationID,
		ControllerGeneration:   r.Metadata.ControllerGeneration,
	}
}

// Session is the read-model returned across the API boundary: a SessionRecord
// plus derived display facts. None of Status, SCMStatus, or KanbanColumn is
// persisted.
type Session struct {
	NeedsResume bool `json:"needsResume"`
	SessionRecord
	// WorkspaceCleanup is a durable teardown fact for the current generation.
	WorkspaceCleanup WorkspaceDisposition `json:"workspaceCleanup,omitempty" enum:"pending,removed,preserved_dirty,failed,not_applicable"`
	// WorkspaceCleanupReportOnly marks a cleanup a sweep started rather than an
	// archive: clients list its failure but raise no error for it.
	WorkspaceCleanupReportOnly bool `json:"workspaceCleanupReportOnly,omitempty"`
	// WorkspacePublished says the session has a recorded workspace, so its
	// workspace reads can succeed. An asynchronous start publishes it partway
	// through, and a failed start can keep one. The path itself stays private.
	WorkspacePublished bool `json:"workspacePublished" description:"Whether the session has a recorded workspace that workspace reads can use."`
	// StatusReadiness describes startup verification, never a persisted status.
	// Clients must withhold activity labels until ready; unavailable permits retry.
	StatusReadiness string `json:"statusReadiness" enum:"checking,ready,unavailable"`
	// ChatProviderPreserved is a live-controller observation, never stored.
	// False also covers recovery/unknown ownership; callers must not infer safety.
	ChatProviderPreserved bool `json:"chatProviderPreserved"`
	// LastTurnError is set while the session's latest Chat turn failed, such
	// as a model the agent's account cannot use: the agent sits idle and the
	// request was never answered. It is the provider's error, read from the
	// turn at read time and cleared by any newer turn. Never persisted.
	LastTurnError string        `json:"lastTurnError,omitempty" description:"Error of the session's latest Chat turn when that turn failed; absent once a newer turn starts. Best effort: also absent when the turn could not be read, so its absence does not prove the latest turn succeeded."`
	Status        SessionStatus `json:"status" enum:"working,pr_open,draft,ci_failed,review_pending,changes_requested,commented,approved,mergeable,merged,needs_input,exited,idle,terminated,no_signal"`
	SCMStatus     SessionStatus `json:"scmStatus,omitempty" enum:"pr_open,draft,ci_failed,review_pending,changes_requested,commented,approved,mergeable,merged"`
	// KanbanColumn is where the session sits in its delivery lifecycle:
	// building, validating (AO's loops, CI running, unresolved threads),
	// needs_attention (failing CI or conflicts nobody is fixing), ready (only
	// approval and merge left), finished (every PR merged or closed), or
	// archive. needs_review is no longer sent; older daemons sent it. It is
	// derived independently of Status and, like it, is never persisted.
	KanbanColumn KanbanColumn `json:"kanbanColumn" enum:"building,validating,needs_attention,needs_review,ready,finished,archive"`
	// DisplayStatus is the short phrase to render inside that column: the most
	// important current fact about the session at the stage it sits in. It is
	// derived after the column, from the facts that column reads, and ships in
	// renderable form so clients print it without a mapping table of their own.
	DisplayStatus DisplayStatus `json:"displayStatus" enum:"Working,Blocked,Needs input,Exited,No signal,Interrupted,Idle,Fixing CI failures,Addressing comments,Review scheduled,Reviewing,Retrying review,Draft,Waiting on CI,Awaiting review,Review failed,Review cancelled,CI failing,Merge conflicts,Commented,Changes requested,Waiting on base PR,Waiting on orchestrator,Base CI failing,Needs approval,Mergeable,Approved,Merged,Done,Closed without merge,Terminated"`
	// NextStep says, for a session with open PR work whose agent is not
	// working, what happens next and when ("Follow-up due 11:16", "Waiting on
	// CI since 10:52", "Reminded 3 times, needs you"), so a person can tell work
	// a loop will pick up from work that waits on them. Renderable as-is.
	NextStep string `json:"nextStep,omitempty" description:"What happens next to the session's open PR work while its agent is not working, and when; renderable as-is. Absent when the agent is working or there is nothing to say."`
	// NextStepLinks are what NextStep names, so a client can link them: the
	// PRs by number ("#11855") with their URLs, and the sessions that own the
	// PRs the card waits on, by id, to open in the app.
	NextStepLinks []NextStepLink `json:"nextStepLinks,omitempty" description:"What nextStep names, so a client can link it: each PR as its \"#N\" text and URL, and each session that owns a PR the card waits on as its id text and session id, to open in the app."`
	// BlockedBy is what this session waits on: the open PRs and live sessions
	// it declared (ao session set-blockers), the PRs its PR bodies name
	// ("Depends on #N"), the PR each of its PRs is stacked on, and the open PR
	// that fixes a check failing on their base. Blocks is the open PRs and
	// sessions waiting on this one. A session-only entry has no number or URL.
	// Each appears once and the session's own PRs never do, so a client draws
	// what blocks what from these, not from NextStep's words.
	BlockedBy []PRBlockLink `json:"blockedBy,omitempty" description:"What this session waits on: the open PRs and live sessions it declared with ao session set-blockers, the PRs its PR bodies name (\"Depends on #N\"), the PR each of its PRs is stacked on, and the open PR that fixes a check failing on their base. A PR comes with the session that owns it when known; a session-only entry has number 0 and no url. The session's own PRs are never listed."`
	// BaseFailure is a check failing on one of the session's open PRs that
	// fails on its base branch's head too, so the base's fix, not the PR's
	// agent, unblocks it. Nil when there is none.
	BaseFailure      *BaseCIFailure `json:"baseFailure,omitempty" description:"A check failing on one of this session's open PRs that fails on its base branch's head too, so a fix to the base, not this session, unblocks it."`
	Blocks           []PRBlockLink  `json:"blocks,omitempty" description:"The open PRs and sessions waiting on this session or its PRs. A session-only entry has number 0 and no url. The session's own PRs are never listed."`
	TerminalHandleID string         `json:"terminalHandleId,omitempty"`
	// TerminalTitle is the title the session's terminal program set, present
	// only when it should label the session: it is meaningful and no explicit
	// name outranks it. It never replaces the session's id or stored name.
	TerminalTitle string                `json:"terminalTitle,omitempty"`
	ArtifactFiles []SessionArtifactFile `json:"-"`
	// PRs are the session's attributed pull requests (one session can own many).
	// They feed status derivation and are surfaced on the API read model. Not
	// serialized here: the HTTP boundary maps them to the curated wire shape.
	PRs []PRFacts `json:"-"`
}

// LastEventAt is when something a person would notice last happened to the
// session: an activity-state transition (started, finished, waiting, exited),
// a PR lifecycle change, a CI result change, or a review submission. Mobile
// orders its workers list by it.
//
// It is derived at read time from durable fact timestamps and never stored.
// Deliberately not UpdatedAt: that advances on metadata writes and PR polls,
// so a busy session would keep floating to the top without anything changing.
func (s Session) LastEventAt() time.Time {
	latest := s.CreatedAt
	consider := func(t time.Time) {
		if t.After(latest) {
			latest = t
		}
	}
	consider(s.Activity.LastActivityAt)
	for _, pr := range s.PRs {
		consider(pr.StateChangedAt)
		consider(pr.CIChangedAt)
		consider(pr.LastReviewAt)
	}
	return latest
}

// NeedsImportResume reports history that has not yet acquired an AO controller.
func (s SessionRecord) NeedsImportResume() bool {
	return s.Metadata.ImportSource != nil && !s.Metadata.ImportSource.Adopted
}
