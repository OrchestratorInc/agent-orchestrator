package controllers

import (
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/artifactsnapshot"
	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/canvas"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apispec"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	previewutil "github.com/aoagents/agent-orchestrator/backend/internal/preview"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	usagesvc "github.com/aoagents/agent-orchestrator/backend/internal/service/usage"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
	"github.com/aoagents/agent-orchestrator/backend/internal/workspacewatch"
	"github.com/aoagents/agent-orchestrator/backend/pkg/messagefiles"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

const (
	maxPromptLen      = 100 << 10
	maxMessageLen     = 4096
	maxModelLen       = 256
	maxDisplayNameLen = 100
	maxIdempotencyKey = 128

	// Attachment bytes inlined as base64 in a JSON body are held in memory
	// whole while the body is decoded, so those bodies stay bounded. A file of
	// any size is streamed to disk first through POST /api/v1/attachment-uploads
	// (uploadAttachment) and named by its uploadId, which costs a few bytes here;
	// clients inline only small files. The count cap stays: it bounds how many
	// files one message names, not how big they are.
	maxAttachments = messagefiles.MaxFiles
	// maxInlineAttachmentsBytes is the decoded total one body may inline.
	maxInlineAttachmentsBytes = 100 << 20
	// maxSpawnBodyBytes bounds the raw request body before it is decoded, so an
	// oversized body (base64 inflates the decoded total by ~4/3) cannot allocate
	// in full first. Derived from the inline total plus headroom for the prompt
	// and JSON envelope.
	maxSpawnBodyBytes = maxInlineAttachmentsBytes*4/3 + (2 << 20)
	// maxSendBodyBytes is the /send equivalent of maxSpawnBodyBytes, sized for
	// the one attachment a send carries.
	maxSendBodyBytes = (50<<20)*4/3 + (2 << 20)
	// uploadIdleTimeout ends an upload whose client stops sending. An upload
	// has no overall deadline: a large file over a slow link takes as long as
	// it takes while bytes keep arriving.
	uploadIdleTimeout = 2 * time.Minute
)

// MaxSpawnBodyBytes is the largest session-start body the controller accepts;
// middleware that peeks at that body reads no less.
const MaxSpawnBodyBytes = maxSpawnBodyBytes

// blockedAttachmentMimes contains MIME types that are explicitly rejected for
// security reasons. SVG is excluded because it is XML that can carry active
// content (scripts/external entities).
var blockedAttachmentMimes = map[string]bool{
	"image/svg+xml": true,
}

var (
	errPreviewFileNotFound         = errors.New("preview file not found")
	errPreviewFileOutsideWorkspace = errors.New("preview file is outside the session workspace")
)

// SessionService is the controller-facing session service contract.
type SessionService interface {
	List(ctx context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error)
	ListPage(ctx context.Context, filter sessionsvc.ListFilter) (sessionsvc.ListPage, error)
	Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error)
	SpawnOrchestrator(ctx context.Context, projectID domain.ProjectID, clean bool, requestedMode domain.SessionMode, approval domain.PermissionMode) (domain.Session, error)
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
	GetRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error)
	RestoreWithSettings(ctx context.Context, id domain.SessionID, picks sessionsvc.RestoreSettings) (sessionsvc.RestoreOutcome, error)
	ExitAgent(ctx context.Context, id domain.SessionID) (sessionsvc.ExitAgentOutcome, error)
	ResumeAgent(ctx context.Context, id domain.SessionID) (sessionsvc.ResumeAgentOutcome, error)
	RequestKill(ctx context.Context, id domain.SessionID) (sessionmanager.KillResult, error)
	SettleChildrenForArchive(ctx context.Context, id domain.SessionID, choice string) error
	DeleteArtifacts(ctx context.Context, id domain.SessionID, ids map[string]domain.CountedArtifact) (kept []string, err error)
	RegisterArtifacts(ctx context.Context, id domain.SessionID, workingDir string, references []string) (sessionsvc.ArtifactRegistration, error)
	UnregisterArtifact(ctx context.Context, id domain.SessionID, path string) error
	KeepSavedArtifact(ctx context.Context, id domain.SessionID, path string) error
	RollbackSpawn(ctx context.Context, id domain.SessionID) (sessionsvc.RollbackOutcome, error)
	Cleanup(ctx context.Context, project domain.ProjectID) (sessionsvc.CleanupOutcome, error)
	Rename(ctx context.Context, id domain.SessionID, displayName string) error
	SetPreview(ctx context.Context, id domain.SessionID, previewURL string) (domain.Session, error)
	SetTerminateOnPRMerge(ctx context.Context, id domain.SessionID, terminate bool) (domain.Session, error)
	SetAutoInjectReview(ctx context.Context, id domain.SessionID, autoInject bool) (domain.Session, error)
	SetAutoInjectCI(ctx context.Context, id domain.SessionID, autoInject bool) (domain.Session, error)
	SetParent(ctx context.Context, id, parent domain.SessionID) (domain.Session, error)
	SetAutoFix(ctx context.Context, id domain.SessionID, switches domain.AutoFixSwitches) (domain.Session, error)
	SetReviewerHarness(ctx context.Context, id domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig) (domain.Session, error)
	SetAutoReview(ctx context.Context, id domain.SessionID, enabled bool) (domain.Session, error)
	Send(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment) error
	DelegateTask(ctx context.Context, in sessionsvc.DelegateTaskInput) (sessionsvc.DelegateTaskOutcome, error)
	PrepareTask(ctx context.Context, projectID domain.ProjectID) (string, error)
	CancelTaskPreparation(ctx context.Context, token string) error
	SetTaskAgent(ctx context.Context, token string, in *sessionsvc.DelegateTaskInput)
	ListPRListing(ctx context.Context, id domain.SessionID) (sessionsvc.PRListing, error)
	ClaimPR(ctx context.Context, id domain.SessionID, ref string, opts sessionsvc.ClaimPROptions) (sessionsvc.ClaimPRResult, error)
	StageAttachments(ctx context.Context, id domain.SessionID, attachments []ports.SpawnAttachment) ([]string, error)
	WorkspaceWatchPaths(ctx context.Context, id domain.SessionID) ([]string, error)
	GetWorkspaceManifest(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceManifest, error)
	RefreshWorkspaceManifest(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceManifest, error)
	ReconcileWorkspaceManifest(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceManifest, error)
	GetWorkspaceHistory(ctx context.Context, id domain.SessionID, view sessionsvc.WorkspaceView) (sessionsvc.WorkspaceHistory, error)
	ListWorkspaceBranches(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceBranches, error)
	ListWorkspaceFiles(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceFiles, error)
	GetWorkspaceFile(ctx context.Context, id domain.SessionID, path string, section sessionsvc.WorkspaceFileSection) (sessionsvc.WorkspaceFileDetail, error)
	GetWorkspaceFileAtCommit(ctx context.Context, id domain.SessionID, path, commitSHA string) (sessionsvc.WorkspaceFileDetail, error)
	UpdateWorkspaceFile(ctx context.Context, id domain.SessionID, input sessionsvc.UpdateWorkspaceFileInput) (sessionsvc.WorkspaceFileDetail, error)
	GetMemoryFile(ctx context.Context, id domain.SessionID, path, rootID string) (sessionsvc.WorkspaceFileDetail, error)
	UpdateMemoryFile(ctx context.Context, id domain.SessionID, input sessionsvc.UpdateWorkspaceFileInput, rootID string) (sessionsvc.WorkspaceFileDetail, error)
	ListPRFiles(ctx context.Context, id domain.SessionID, number int, sourceURL string) (sessionsvc.PRFiles, error)
	GetPRFile(ctx context.Context, id domain.SessionID, number int, sourceURL, path string, previousPath *string) (sessionsvc.WorkspaceFileDetail, error)
	GetPRFileAtCommit(ctx context.Context, id domain.SessionID, number int, sourceURL, path, commitSHA string) (sessionsvc.WorkspaceFileDetail, error)
	GetPRFileRevision(ctx context.Context, id domain.SessionID, number int, sourceURL, path string, side sessionsvc.WorkspaceFileBlobSide) (sessionsvc.WorkspaceFileRevision, error)
	GetPRFileRevisionAtCommit(ctx context.Context, id domain.SessionID, number int, sourceURL, path string, side sessionsvc.WorkspaceFileBlobSide, commitSHA string) (sessionsvc.WorkspaceFileRevision, error)
	GetWorkspaceFileBlob(ctx context.Context, id domain.SessionID, path string, side sessionsvc.WorkspaceFileBlobSide) (sessionsvc.WorkspaceFileBlob, error)
	GetWorkspaceDiffs(ctx context.Context, id domain.SessionID, input sessionsvc.WorkspaceDiffInput) (sessionsvc.WorkspaceDiffs, error)
	GetWorkspaceFileRevision(ctx context.Context, id domain.SessionID, path string, scope sessionsvc.WorkspaceDiffScope, side sessionsvc.WorkspaceFileBlobSide, workspaceVersion, expectedRevision string) (sessionsvc.WorkspaceFileRevision, error)
	GetWorkspaceSelectionFileRevision(ctx context.Context, id domain.SessionID, input sessionsvc.WorkspaceSelectionRevisionInput) (sessionsvc.WorkspaceFileRevision, error)
	GetWorkspaceSnapshotBlob(ctx context.Context, id domain.SessionID, input sessionsvc.WorkspaceSelectionRevisionInput) (sessionsvc.WorkspaceFileBlob, error)
	GetWorkspaceSnapshotFile(ctx context.Context, id domain.SessionID, input sessionsvc.WorkspaceSelectionRevisionInput) (sessionsvc.WorkspaceFileDetail, error)
	ListWorkspaceSnapshotTree(ctx context.Context, id domain.SessionID, input sessionsvc.WorkspaceSelectionRevisionInput, filter string) (sessionsvc.WorkspaceTree, error)
	GetWorkspaceCommitSelection(ctx context.Context, id domain.SessionID, view sessionsvc.WorkspaceView, commitSHAs []string, workspaceVersion string) (sessionsvc.WorkspaceCommitSelection, error)
	SearchWorkspaceFiles(ctx context.Context, id domain.SessionID, query, cursor string, limit int) (sessionsvc.WorkspaceFileSearch, error)
	SearchWorkspaceContent(ctx context.Context, id domain.SessionID, query string) ([]sessionsvc.WorkspaceContentHit, error)
	ResolveWorkspacePath(ctx context.Context, id domain.SessionID, rawPath string) (sessionsvc.WorkspacePathResolution, error)
	ListWorkspaceTree(ctx context.Context, id domain.SessionID, path string) (sessionsvc.WorkspaceTree, error)
	ListWorkspaceFilePaths(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceFilePaths, error)
	InvalidateWorkspaceCache(id domain.SessionID)
	Pin(ctx context.Context, id domain.SessionID) (domain.Session, error)
	Unpin(ctx context.Context, id domain.SessionID) (domain.Session, error)
}

type sessionMessageOptionsSender interface {
	SendWithOptions(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment, options ports.MessageDeliveryOptions) error
}

// sessionMessageDeliveryStateSender also reports what the daemon knew about
// the message's delivery when the send returned.
type sessionMessageDeliveryStateSender interface {
	SendWithDeliveryState(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment, options ports.MessageDeliveryOptions) (ports.MessageDeliveryState, error)
}

type sessionPRSubscriptionService interface {
	CreatePRSubscription(ctx context.Context, id domain.SessionID, in sessionsvc.CreatePRSubscriptionInput) (sessionsvc.CreatePRSubscriptionResult, error)
	ListPRSubscriptions(ctx context.Context, id domain.SessionID, includeClosed bool) ([]domain.PRSubscription, error)
	CancelPRSubscription(ctx context.Context, id domain.SessionID, subscriptionID string) (domain.PRSubscription, error)
}

// ActivityRecorder applies an agent activity-state signal to a session. It is
// satisfied directly by *lifecycle.Manager: an activity signal is a pure
// lifecycle reduction (no runtime/workspace teardown), so it bypasses
// SessionService rather than threading a no-op passthrough through the session
// manager.
type ActivityRecorder interface {
	ApplyActivitySignal(ctx context.Context, id domain.SessionID, s ports.ActivitySignal) error
}

// PRRefresher re-reads a session's pull requests early, when a local signal
// says they probably just changed on the provider.
type PRRefresher interface {
	RequestSessionRefresh(id domain.SessionID)
}

// CreatedPRClaimer attaches the pull requests an agent's finished command
// opened to its session. It claims in the background, and never takes a PR
// from another active session.
type CreatedPRClaimer interface {
	ClaimCreatedPRs(id domain.SessionID, urls []string)
}

// ManagedPreviewServer is the deterministic server lifecycle attached to a
// worker. It is separate from static file rendering and browser automation.
type ManagedPreviewServer interface {
	Start(ctx context.Context, sessionID domain.SessionID, workspacePath, configurationName string, projectEnv map[string]string) (previewserver.Status, error)
	Stop(ctx context.Context, sessionID domain.SessionID) (previewserver.Status, error)
	Status(sessionID domain.SessionID) previewserver.Status
}

// SessionCapabilityValidator verifies the daemon-issued token injected only
// into the owning worker session.
type SessionCapabilityValidator interface {
	Valid(sessionID domain.SessionID, token, verifier string) bool
}

// ShellPreviewCapabilityValidator checks the separate, preview-only bearer
// held by a live session-scoped user shell.
type ShellPreviewCapabilityValidator interface {
	ValidPreviewCapability(ctx context.Context, sessionID domain.SessionID, token string) (bool, error)
}

// UsageHookRecorder consumes transcript metadata from the same native hook
// callback without changing activity-state semantics.
type UsageHookRecorder interface {
	RecordHook(ctx context.Context, id domain.SessionID, signal usagesvc.HookSignal) error
}

// SideArtifactOwner maps a side chat's own session ID to the session its artifacts belong to.
type SideArtifactOwner interface {
	SideArtifactSession(hostID domain.SessionID) (domain.SessionID, bool)
	ClaimSideArtifacts(ctx context.Context, hostID domain.SessionID, paths []string)
}

// SessionsController owns the session routes. Nil keeps routes registered but
// returns OpenAPI-backed 501s.
type SessionsController struct {
	Svc      SessionService
	Projects interface {
		Get(context.Context, domain.ProjectID) (projectsvc.GetResult, error)
	}
	Activity                 ActivityRecorder
	PRRefresh                PRRefresher
	CreatedPRs               CreatedPRClaimer
	NativeSessions           ports.AgentNativeSessionResolver
	TerminalReplies          ports.AgentResolver // adapters whose Stop hook omits the reply
	DataDir                  string
	Usage                    UsageHookRecorder
	Attachments              *attachmentstore.Store
	PreviewServer            ManagedPreviewServer
	Capabilities             SessionCapabilityValidator
	ShellPreviewCapabilities ShellPreviewCapabilityValidator
	// AgentBrowser is the host's agent browser and its credential
	// (config.AgentBrowserURL); nil when the host has none.
	AgentBrowser      *url.URL
	AgentBrowserToken string
	// ArtifactVersions serves artifact version history; nil leaves those routes unimplemented.
	ArtifactVersions ArtifactVersionService
	// SideChats saves a side chat's artifacts to its parent session; nil leaves them unregistrable.
	SideChats SideArtifactOwner
	// Canvas stores each session's design canvas; nil leaves the canvas routes unimplemented.
	Canvas *canvas.Store
	// Snapshots prepares artifacts for a client publishing them elsewhere;
	// nil leaves the artifact-snapshots routes unimplemented.
	Snapshots *artifactsnapshot.Store
	// ShareLinks nil leaves the share-links routes unimplemented.
	ShareLinks *sessionartifacts.ShareLinks
	HostID     string
	// LatestMessages fills each listed chat session's latestMessage; nil
	// leaves chats with only what their metadata holds.
	LatestMessages SessionLatestMessageReader
	// ReadStates holds how far each session has been read; nil leaves sessions
	// without read state and the read route unimplemented.
	ReadStates SessionReadStateStore
	// Notify tells the user a Cloud agent started a session here; nil sends nothing.
	Notify func(context.Context, ports.NotificationIntent) error
	// CloudAccess asks the owner before a Cloud session starts a session here.
	CloudAccess CloudAccessStore
}

// SessionReadStateStore reads and moves sessions' read positions.
type SessionReadStateStore interface {
	SessionReadStates(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]domain.SessionReadState, error)
	MarkSessionRead(ctx context.Context, id domain.SessionID, upTo time.Time) error
	MarkSessionUnread(ctx context.Context, id domain.SessionID) error
}

// SessionLatestMessageReader reads chat sessions' newest transcript text in
// one batch, keyed by session.
type SessionLatestMessageReader interface {
	SessionLatestMessages(ctx context.Context, ids []domain.SessionID) (map[domain.SessionID]string, error)
}

// Register mounts the session routes on the supplied router.
func (c *SessionsController) Register(r chi.Router) {
	r.Get("/sessions", c.list)
	r.Post("/sessions", c.spawn)
	r.Post("/cloud-spawns", c.cloudSpawn)
	r.Post("/sessions/cleanup", c.cleanup)
	r.Get("/sessions/{sessionId}", c.get)
	r.Get("/sessions/{sessionId}/preview", c.preview)
	r.Post("/sessions/{sessionId}/preview", c.setPreview)
	r.Delete("/sessions/{sessionId}/preview", c.clearPreview)
	r.Get("/sessions/{sessionId}/preview/server", c.previewServerStatus)
	r.Post("/sessions/{sessionId}/preview/server", c.startPreviewServer)
	r.Delete("/sessions/{sessionId}/preview/server", c.stopPreviewServer)
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		r.Method(method, "/sessions/{sessionId}/preview/files/*", http.HandlerFunc(c.previewFile))
		r.Method(method, "/sessions/{sessionId}/preview/artifacts/*", http.HandlerFunc(c.previewArtifactFile))
		r.Method(method, "/sessions/{sessionId}/artifact-files/*", http.HandlerFunc(c.artifactFile))
	}
	r.Get("/kept-artifacts", c.listKeptArtifacts)
	r.Delete("/sessions/{sessionId}/artifact-files", c.deleteArtifactFile)
	r.Put("/sessions/{sessionId}/artifact-files", c.updateArtifactFile)
	c.registerCanvasRoutes(r)
	c.registerArtifactSnapshotRoutes(r)
	c.registerShareLinkRoutes(r)
	r.Post("/sessions/{sessionId}/artifact-registrations", c.registerArtifacts)
	r.Get("/sessions/{sessionId}/artifact-versions", c.listArtifactVersions)
	r.Get("/sessions/{sessionId}/artifact-versions/{version}", c.getArtifactVersion)
	r.Post("/sessions/{sessionId}/artifact-versions/restore", c.restoreArtifactVersion)
	r.Post("/sessions/{sessionId}/artifact-versions/sync", c.syncArtifactVersions)
	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete} {
		r.Method(method, "/sessions/{sessionId}/preview/app/*", http.HandlerFunc(c.previewApp))
	}
	for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodPost} {
		r.Method(method, "/sessions/{sessionId}/agent-browser/*", http.HandlerFunc(c.agentBrowser))
	}
	r.Post("/sessions/{sessionId}/attachments", c.stageAttachments)
	r.Post("/sessions/{sessionId}/attachments/leases", c.updateAttachmentLeases)
	r.Post("/attachment-uploads", c.uploadAttachment)
	r.Post("/sessions/{sessionId}/conversation/file-references/resolve", c.resolveFileReference)
	r.Get("/sessions/{sessionId}/workspace/manifest", c.getWorkspaceManifest)
	r.Get("/sessions/{sessionId}/workspace/history", c.getWorkspaceHistory)
	r.Post("/sessions/{sessionId}/workspace/history/selection", c.getWorkspaceCommitSelection)
	r.Get("/sessions/{sessionId}/workspace/branches", c.listWorkspaceBranches)
	r.Get("/sessions/{sessionId}/workspace/files", c.listWorkspaceFiles)
	r.Get("/sessions/{sessionId}/workspace/paths", c.listWorkspaceFilePaths)
	r.Get("/sessions/{sessionId}/workspace/file", c.getWorkspaceFile)
	r.Put("/sessions/{sessionId}/workspace/file", c.updateWorkspaceFile)
	r.Get("/sessions/{sessionId}/memory/file", c.getMemoryFile)
	r.Put("/sessions/{sessionId}/memory/file", c.updateMemoryFile)
	r.Get("/sessions/{sessionId}/workspace/file/blob", c.getWorkspaceFileBlob)
	r.Post("/sessions/{sessionId}/workspace/diffs", c.getWorkspaceDiffs)
	r.Get("/sessions/{sessionId}/workspace/file/revision", c.getWorkspaceFileRevision)
	r.Get("/sessions/{sessionId}/workspace/search", c.searchWorkspaceFiles)
	r.Get("/sessions/{sessionId}/workspace/search/content", c.searchWorkspaceContent)
	r.Get("/sessions/{sessionId}/workspace/resolve", c.resolveWorkspacePath)
	r.Get("/sessions/{sessionId}/workspace/tree", c.listWorkspaceTree)
	r.Get("/sessions/{sessionId}/pr/{prNumber}/files", c.listPRFiles)
	r.Get("/sessions/{sessionId}/pr/{prNumber}/file", c.getPRFile)
	r.Get("/sessions/{sessionId}/pr/{prNumber}/file/revision", c.getPRFileRevision)
	r.Get("/sessions/{sessionId}/pr", c.listPRs)
	r.Post("/sessions/{sessionId}/pr/claim", c.claimPR)
	r.Put("/sessions/{sessionId}/blockers", c.setBlockers)
	r.Get("/sessions/{sessionId}/pr/subscriptions", c.listPRSubscriptions)
	r.Post("/sessions/{sessionId}/pr/subscriptions", c.createPRSubscription)
	r.Delete("/sessions/{sessionId}/pr/subscriptions/{subscriptionId}", c.cancelPRSubscription)
	r.Get("/sessions/{sessionId}/transfer", c.transferState)
	r.Post("/sessions/{sessionId}/transfer/prepare", c.prepareTransfer)
	r.Get("/sessions/{sessionId}/transfer/{transferId}/archive", c.transferArchive)
	r.Put("/sessions/transfer/{transferId}/archive", c.putTransferArchive)
	r.Post("/sessions/transfer/{transferId}/cancel", c.cancelReceive)
	r.Post("/sessions/transfer/receive", c.receiveTransfer)
	r.Post("/sessions/{sessionId}/transfer/commit", c.commitTransfer)
	r.Post("/sessions/{sessionId}/transfer/cancel", c.cancelTransfer)
	r.Post("/sessions/{sessionId}/move", c.startHostMove)
	r.Get("/sessions/{sessionId}/move", c.getHostMove)
	r.Delete("/sessions/{sessionId}/move", c.cancelHostMove)
	r.Post("/sessions/{sessionId}/move-request", c.requestMove)
	r.Get("/sessions/{sessionId}/move-request", c.getMoveRequest)
	r.Delete("/sessions/{sessionId}/move-request", c.clearMoveRequest)
	r.Post("/projects/{id}/move", c.startProjectMove)
	r.Get("/projects/{id}/move", c.getProjectMove)
	r.Patch("/sessions/{sessionId}", c.rename)
	r.Delete("/sessions/{sessionId}", c.deleteSession)
	r.Patch("/sessions/{sessionId}/merge-policy", c.setMergePolicy)
	r.Patch("/sessions/{sessionId}/auto-inject-review", c.setAutoInjectReviewPolicy)
	r.Patch("/sessions/{sessionId}/auto-inject-ci", c.setAutoInjectCIPolicy)
	r.Patch("/sessions/{sessionId}/parent", c.setParent)
	r.Patch("/sessions/{sessionId}/auto-fix", c.setAutoFix)
	r.Put("/sessions/{sessionId}/reviewer", c.setReviewer)
	r.Put("/sessions/{sessionId}/auto-review", c.setAutoReview)
	r.Post("/sessions/{sessionId}/restore", c.restore)
	r.Post("/sessions/{sessionId}/exit-agent", c.exitAgent)
	r.Post("/sessions/{sessionId}/resume-agent", c.resumeAgent)
	r.Get("/sessions/{sessionId}/interface-transition", c.interfaceTransitionStatus)
	r.Get("/sessions/{sessionId}/saved-terminal", c.savedTerminal)
	r.Post("/sessions/{sessionId}/interface-transition", c.startInterfaceTransition)
	r.Delete("/sessions/{sessionId}/interface-transition", c.cancelInterfaceTransition)
	r.Put("/sessions/{sessionId}/interface-transition/{transitionId}/notice-acknowledgement", c.acknowledgeInterfaceTransitionNotice)
	r.Post("/sessions/{sessionId}/kill", c.kill)
	r.Post("/sessions/{sessionId}/rollback", c.rollback)
	r.Post("/sessions/{sessionId}/send", c.send)
	r.Post("/sessions/{sessionId}/activity", c.activity)
	r.Post("/sessions/{sessionId}/activity/codewhale", c.codewhaleActivity)
	r.Post("/sessions/{sessionId}/pin", c.pin)
	r.Delete("/sessions/{sessionId}/pin", c.unpin)
	r.Post("/sessions/{sessionId}/read", c.markRead)
	r.Get("/orchestrators", c.listOrchestrators)
	r.Post("/orchestrators", c.spawnOrchestrator)
	r.Post("/projects/{id}/orchestrator/ensure-chat", c.ensureChatOrchestrator)
	r.Post("/orchestrators/delegate", c.delegateTask)
	r.Post("/projects/{id}/tasks/prepare", c.prepareTask)
	r.Delete("/task-preparations/{token}", c.cancelTaskPreparation)
	r.Put("/task-preparations/{token}/agent", c.setTaskAgent)
	r.Delete("/task-preparations/{token}/agent", c.stopTaskAgent)
	r.Get("/orchestrators/{id}", c.getOrchestrator)
}

// RegisterStreams mounts long-lived session streams outside the REST timeout
// middleware. Worktree and artifact notifications remain active only while a
// client is actually viewing that session's files or artifacts.
func (c *SessionsController) RegisterStreams(r chi.Router) {
	r.Get("/sessions/{sessionId}/workspace/events", c.streamWorkspaceChanges)
	r.Get("/sessions/{sessionId}/artifact-events", c.streamArtifactChanges)
	r.Get("/sessions/{sessionId}/canvas/events", c.streamCanvasChanges)
}

func (c *SessionsController) list(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions")
		return
	}
	filter, err := parseSessionListFilter(r)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_QUERY", err.Error(), nil)
		return
	}
	page, err := c.Svc.ListPage(r.Context(), filter)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	views, err := c.withReadStates(r, c.withLatestMessages(r, sessionViews(r, c.HostID, page.Sessions)))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	// Every client polls this list; one that has not changed costs a 304.
	writeJSONWithETag(w, r, ListSessionsResponse{
		Sessions:   views,
		NextCursor: page.NextCursor,
		Archived:   archiveSummaryView(page.Archived),
		PRState:    filter.PRState,
		Total:      page.Total,
		Version:    page.Version,
	})
}

func archiveSummaryView(in *sessionsvc.ArchiveSummary) *SessionArchiveSummary {
	if in == nil {
		return nil
	}
	byProject := make(map[string]int, len(in.ByProject))
	for project, count := range in.ByProject {
		byProject[string(project)] = count
	}
	return &SessionArchiveSummary{Total: in.Total, ByProject: byProject}
}

func (c *SessionsController) spawn(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions")
		return
	}
	// Bound the body before decoding: this route is served on the LAN listener
	// (AO Mobile), not just loopback, and the attachment caps only run after the
	// whole body is decoded. MaxBytesReader stops the read past the limit so an
	// oversized base64 payload can't allocate in full first.
	r.Body = http.MaxBytesReader(w, r.Body, maxSpawnBodyBytes)
	var in SpawnSessionRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	c.startSession(w, r, in, nil)
}

func (c *SessionsController) cloudSpawn(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/cloud-spawns")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxSpawnBodyBytes)
	var in CloudSpawnRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if in.ProjectID == "" || in.Kind == domain.KindSubagent {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "CLOUD_SPAWN_INVALID", "A Cloud start needs a project and can't start a subagent", nil)
		return
	}
	origin, ok := cloudOrigin(w, r, in.Origin)
	if !ok || in.Walled && !cloudAccessAllowed(w, r, c.CloudAccess, origin, in.Origin, in.Prompt) {
		return
	}
	origin.Walled = in.Walled
	c.startSession(w, r, SpawnSessionRequest{ProjectID: in.ProjectID, Kind: in.Kind, Harness: in.Harness, Prompt: in.Prompt, Mode: in.Mode,
		DisplayName: in.DisplayName, DisplayNameExplicit: strings.TrimSpace(in.DisplayName) != "", Model: in.Model, Effort: in.Effort,
		Branch: in.Branch, ClientRequestID: in.ClientRequestID}, &origin)
}

func (c *SessionsController) startSession(w http.ResponseWriter, r *http.Request, in SpawnSessionRequest, origin *domain.CloudOrigin) {
	if !validClientRequestID(in.ClientRequestID) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_CLIENT_REQUEST_ID", "clientRequestId must be 1-128 visible characters", nil)
		return
	}
	mode, err := domain.ParseSessionMode(string(in.Mode))
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "SESSION_MODE_INVALID", err.Error(), nil)
		return
	}
	in.Mode = mode
	if !in.ApprovalMode.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_APPROVAL_MODE", "approvalMode is invalid", nil)
		return
	}
	if !in.RequestedOutput.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_REQUESTED_OUTPUT", "requestedOutput must be \"artifact\" or omitted", nil)
		return
	}
	if len(in.Prompt) > maxPromptLen {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "PROMPT_TOO_LONG", "Prompt must be 100 KiB or fewer", nil)
		return
	}
	if text, token := relayed(r, in.Prompt); token {
		in.Prompt, in.SenderSessionID = text, ""
		// A subagent works for the session it names; any other session would start as its child.
		if in.Kind != domain.KindSubagent {
			in.ParentSessionID = ""
		}
	}
	// displayName is optional at the API (the desktop new-task dialog omits it
	// and the read model falls back to the session id). `ao spawn` makes it
	// required CLI-side. When present, it is held to the same length cap here so
	// a direct API call cannot exceed it.
	displayName := strings.TrimSpace(in.DisplayName)
	if utf8.RuneCountInString(displayName) > maxDisplayNameLen {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "DISPLAY_NAME_TOO_LONG", fmt.Sprintf("displayName must be %d characters or fewer", maxDisplayNameLen), nil)
		return
	}
	if in.Kind == "" {
		in.Kind = domain.KindWorker
	}
	if in.Isolation != "" && (in.Kind != domain.KindSubagent || in.Isolation != "shared" && in.Isolation != "worktree") {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_ISOLATION", "isolation must be \"shared\" or \"worktree\", and is for a subagent only", nil)
		return
	}
	if in.BrowserTemporary && c.AgentBrowser != nil {
		envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "validation", "TEMPORARY_BROWSER_UNSUPPORTED", "This computer has one browser that all its sessions share, so a session cannot start in a temporary browser", nil)
		return
	}
	attachments, attachErr := decodeSpawnAttachments(in.Attachments)
	if attachErr != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", attachErr.code, attachErr.message, nil)
		return
	}
	files, space, ok := receiveMessageFiles(w, r, c.Attachments, in.ClientRequestID, len(attachments) > 0 || in.Kind == domain.KindSubagent)
	if !ok {
		return
	}
	var retainSpace func() func()
	if space != nil {
		retainSpace = space.retain
		defer space.done()
		// Even an async spawn takes its canonical links before returning.
		// A refused or replayed request has no use for its pending uploads.
		defer func() {
			for _, file := range files {
				c.Attachments.DiscardUpload(context.WithoutCancel(r.Context()), file.Upload)
			}
		}()
	}
	attachments = append(attachments, files...)
	requestHash := ""
	if in.ClientRequestID != "" {
		keyless := in
		keyless.ClientRequestID = ""
		keyless.Attachments = nil
		route := "session"
		if origin != nil {
			route = fmt.Sprintf("cloud-session:%t:%s", origin.Walled, origin.SessionID)
		}
		requestHash = clientRequestFingerprint(route, keyless, attachments)
	}
	// A standalone worker has no project to start in the background.
	async := in.Async && in.ProjectID != ""
	sess, promptBytes, systemPromptBytes, err := c.Svc.Spawn(r.Context(), ports.SpawnConfig{ProjectID: in.ProjectID, IssueID: in.IssueID, ParentSessionID: in.ParentSessionID, TrackerProvider: in.TrackerProvider, Kind: in.Kind, Harness: in.Harness, Branch: in.Branch, BaseBranch: strings.TrimSpace(in.BaseBranch), RequestedMode: in.Mode, Prompt: in.Prompt, RequestedOutput: in.RequestedOutput, DisplayName: displayName, DisplayNameExplicit: in.DisplayNameExplicit && displayName != "", TerminateOnPRMerge: in.TerminateOnPRMerge, Attachments: attachments, RetainAttachmentSpace: retainSpace, AgentConfig: ports.AgentConfig{Model: in.Model, Effort: in.Effort, Permissions: in.ApprovalMode}, EffortOverride: strings.TrimSpace(in.Effort) != "", AgentAccountID: strings.TrimSpace(in.AccountID), ClientRequestID: in.ClientRequestID, ClientRequestHash: requestHash, Async: async, FastMode: in.FastMode, AutoCompactWindow: in.AutoCompactWindow, IsolateSubagent: in.Isolation == "worktree", SenderSessionID: in.SenderSessionID, AwaitSubagent: in.AwaitResult, CloudOrigin: origin, BrowserTemporary: in.BrowserTemporary, Folder: in.Folder})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if origin != nil && sess.CloudOrigin != nil && c.Notify != nil {
		name := cmp.Or(sess.DisplayName, string(sess.ID))
		_ = c.Notify(r.Context(), ports.NotificationIntent{Type: domain.NotificationOrchestratorMessage, SessionID: sess.ID, ProjectID: sess.ProjectID,
			SourceKey: "cloud_spawn:" + string(sess.ID), SessionDisplayName: name, Title: fmt.Sprintf("%s started %s from Cloud", origin.Name, name)})
	}
	envelope.WriteJSON(w, http.StatusCreated, SpawnSessionResponse{Session: sessionView(r, c.HostID, sess), PromptBytes: promptBytes, SystemPromptBytes: systemPromptBytes})
}

// attachmentError carries a client-facing API error code + message for a
// rejected attachment payload.
type attachmentError struct {
	code    string
	message string
}

// extensionForMimeType returns a file extension for a MIME type. For known
// MIME types, it returns a standard extension. For unknown types, it attempts
// to extract a reasonable extension from the MIME type, or falls back to ".bin".
func extensionForMimeType(mimeType string) string {
	mimeType = strings.ToLower(strings.TrimSpace(mimeType))

	// Preferred extensions for MIME types with multiple options
	preferredExts := map[string]string{
		"image/jpeg":      ".jpg",
		"image/jpg":       ".jpg",
		"text/plain":      ".txt",
		"video/quicktime": ".mov",
		// Go's table also lists .f4v for MP4, and which comes first differs by platform.
		"video/mp4": ".mp4",
	}

	// Check if we have a preferred extension for this MIME type
	if pref, ok := preferredExts[mimeType]; ok {
		return pref
	}

	// Try the standard mime package
	exts, err := mime.ExtensionsByType(mimeType)
	if err == nil && len(exts) > 0 {
		// Prefer common extensions when available
		for _, ext := range exts {
			switch ext {
			case ".jpg", ".jpeg", ".png", ".gif", ".pdf", ".txt", ".json", ".xml", ".html", ".css", ".js", ".md", ".zip", ".tar", ".gz":
				return ext
			}
		}
		return exts[0] // Return the primary extension if no preferred match
	}

	// Fallback: extract from the MIME type itself
	// e.g., "application/pdf" -> ".pdf", "text/plain" -> ".plain"
	parts := strings.SplitN(mimeType, "/", 2)
	if len(parts) == 2 {
		subtype := parts[1]
		// Handle common suffixes like "+xml", "+json"
		if idx := strings.Index(subtype, "+"); idx >= 0 {
			subtype = subtype[:idx]
		}
		return "." + subtype
	}

	// Ultimate fallback for unknown MIME types
	return ".bin"
}

// decodeAttachment validates a single file attachment shared by spawn,
// delegate, stage, send, and chat requests: it enforces the blocked-MIME-type
// rule, base64-decodes inline data, and checks an upload id's shape. maxBytes
// caps inline data (0 leaves it to the body limit); a caller with a cap, such
// as native chat images, which go to the model inline, takes no uploads.
// Callers handling multiple attachments are responsible for the count and
// total-size caps.
func decodeAttachment(a AttachmentInput, maxBytes int) (ports.SpawnAttachment, *attachmentError) {
	mimeType := strings.ToLower(strings.TrimSpace(a.MimeType))
	if blockedAttachmentMimes[mimeType] {
		return ports.SpawnAttachment{}, &attachmentError{"UNSUPPORTED_ATTACHMENT_TYPE", "unsupported attachment type"}
	}
	ext := extensionForMimeType(mimeType)
	if upload := strings.TrimSpace(a.UploadID); upload != "" {
		if maxBytes > 0 || strings.TrimSpace(a.Data) != "" {
			return ports.SpawnAttachment{}, &attachmentError{"INVALID_ATTACHMENT_DATA", "attachment must carry either data or an uploadId"}
		}
		if attachmentstore.ValidateUploadID(upload) != nil {
			return ports.SpawnAttachment{}, &attachmentError{"INVALID_ATTACHMENT_UPLOAD", "attachment uploadId is invalid"}
		}
		return ports.SpawnAttachment{Ext: ext, Upload: upload}, nil
	}
	data, err := base64.StdEncoding.DecodeString(strings.TrimSpace(a.Data))
	if err != nil {
		return ports.SpawnAttachment{}, &attachmentError{"INVALID_ATTACHMENT_DATA", "attachment data is not valid base64"}
	}
	if len(data) == 0 {
		return ports.SpawnAttachment{}, &attachmentError{"INVALID_ATTACHMENT_DATA", "attachment is empty"}
	}
	if maxBytes > 0 && len(data) > maxBytes {
		return ports.SpawnAttachment{}, &attachmentError{"ATTACHMENT_TOO_LARGE", "attachment is too large"}
	}
	return ports.SpawnAttachment{Ext: ext, Data: data}, nil
}

// decodeSpawnAttachments decodes workspace file attachments, which have no
// size cap: inline data is bounded by the request body limit, and an upload
// was streamed to disk.
func decodeSpawnAttachments(in []AttachmentInput) ([]ports.SpawnAttachment, *attachmentError) {
	return decodeAttachments(in, 0, 0)
}

// decodeAttachments enforces the count cap and the caller's size caps (0 for
// none), accepting any MIME type except explicitly blocked ones (e.g., SVG).
func decodeAttachments(in []AttachmentInput, maxFileBytes, maxTotalBytes int) ([]ports.SpawnAttachment, *attachmentError) {
	if len(in) == 0 {
		return nil, nil
	}
	if len(in) > maxAttachments {
		return nil, &attachmentError{"TOO_MANY_ATTACHMENTS", "too many attachments"}
	}
	out := make([]ports.SpawnAttachment, 0, len(in))
	total := 0
	for _, a := range in {
		attachment, err := decodeAttachment(a, maxFileBytes)
		if err != nil {
			return nil, err
		}
		total += len(attachment.Data)
		if maxTotalBytes > 0 && total > maxTotalBytes {
			return nil, &attachmentError{"ATTACHMENTS_TOO_LARGE", "attachments are too large"}
		}
		out = append(out, attachment)
	}
	return out, nil
}

// uploadAttachment streams a request body to disk and answers with the id a
// spawn, stage, delegate, or send names as uploadId in place of inline data.
// The body is the file's raw bytes. Nothing is read into memory, so there is
// no size cap; the only deadline is uploadIdleTimeout between reads.
func (c *SessionsController) uploadAttachment(w http.ResponseWriter, r *http.Request) {
	if c.Attachments == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/attachment-uploads")
		return
	}
	rc := http.NewResponseController(w)
	defer func() { _ = rc.SetReadDeadline(time.Time{}) }()
	id, size, err := c.Attachments.Upload(r.Context(), idleDeadlineReader{rc: rc, body: r.Body, idle: uploadIdleTimeout})
	if err != nil {
		if errors.Is(err, attachmentstore.ErrEmpty) {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_ATTACHMENT_DATA", "attachment is empty", nil)
			return
		}
		envelope.WriteError(w, r, errors.Errorf("store attachment upload: %w", err))
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, AttachmentUploadResponse{UploadID: id, Bytes: size})
}

// idleDeadlineReader pushes the connection's read deadline out before every
// read, so an upload fails only when its client stops sending.
type idleDeadlineReader struct {
	rc    *http.ResponseController
	body  io.Reader
	idle  time.Duration
	until time.Time
}

func (r idleDeadlineReader) Read(p []byte) (int, error) {
	now := time.Now()
	deadline := now.Add(r.idle)
	if !r.until.IsZero() && r.until.Before(deadline) {
		if !now.Before(r.until) {
			return 0, context.DeadlineExceeded
		}
		deadline = r.until
	}
	_ = r.rc.SetReadDeadline(deadline)
	return r.body.Read(p)
}

// writeAttachmentWriteError answers a failed attachment write, naming an
// upload that is gone (swept after UploadTTL, or from another machine) so the
// client can say to attach the file again.
func writeAttachmentWriteError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, attachmentstore.ErrUploadNotFound) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "ATTACHMENT_UPLOAD_NOT_FOUND",
			"An attached file is no longer on this machine. Attach it again.", nil)
		return
	}
	envelope.WriteError(w, r, err)
}

func (c *SessionsController) get(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}")
		return
	}
	sess, err := c.Svc.Get(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	views, err := c.withReadStates(r, c.withLatestMessages(r, []SessionView{sessionView(r, c.HostID, sess)}))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: views[0]})
}

func (c *SessionsController) preview(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/preview")
		return
	}
	sess, err := c.Svc.Get(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	// Selection is session-owned. Discovering a repository index here can
	// replace a running app (or an empty selection) with unrelated source HTML.
	res := SessionPreviewResponse{SessionID: sessionID(r)}
	if selected, ok := previewutil.StoredEntryFromPreview(sess.Metadata.PreviewURL, sess.ID); ok {
		root := sess.Metadata.WorkspacePath
		if selected.Scope == previewutil.StoredEntryScopeArtifact {
			root = sess.Metadata.ArtifactDir
		}
		if _, exists := previewutil.EntryAtPath(root, selected.Path); exists {
			res.Entry = selected.Path
			res.Source = string(selected.Scope)
			if selected.Scope == previewutil.StoredEntryScopeArtifact {
				res.PreviewURL, err = previewutil.ArtifactFileURL("http://"+r.Host, sessionID(r), selected.Path)
			} else {
				res.PreviewURL, err = previewFileURL(r, sessionID(r), selected.Path)
			}
			if err != nil {
				writePreviewResolveError(w, r, err)
				return
			}
		}
	} else if target, parseErr := url.Parse(strings.TrimSpace(sess.Metadata.PreviewURL)); parseErr == nil &&
		(target.Scheme == "http" || target.Scheme == "https") && target.Host != "" {
		res.PreviewURL = target.String()
	}

	envelope.WriteJSON(w, http.StatusOK, res)
}

// previewArtifactFile keeps artifact scope in the route so relative CSS,
// scripts, and images cannot fall back to same-named workspace files.
func (c *SessionsController) previewArtifactFile(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/sessions/{sessionId}/preview/artifacts/*")
		return
	}
	rec, _, err := c.artifactRecord(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	asset := chi.URLParam(r, "*")
	if r.URL.RawPath != "" {
		if asset, err = url.PathUnescape(asset); err != nil {
			envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PREVIEW_FILE_NOT_FOUND", "Preview file not found", nil)
			return
		}
	}
	c.serveRootedPreviewFile(w, r, rec.Metadata.ArtifactDir, asset)
}

func (c *SessionsController) previewFile(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, r.Method, "/api/v1/sessions/{sessionId}/preview/files/*")
		return
	}
	// Only artifact files outlive their session; workspace previews need it.
	fromArtifacts := r.URL.Query().Get("source") == "artifact"
	if !fromArtifacts {
		if assetPath, _, pathErr := wildcardPath(r); pathErr == nil {
			if name, ok := attachmentstore.NameFromWorkspacePath(assetPath); ok {
				if svc, ok := c.Svc.(attachmentSessionService); ok {
					rec, err := svc.GetAttachmentRecord(r.Context(), sessionID(r))
					if err != nil {
						envelope.WriteError(w, r, err)
						return
					}
					if c.Attachments != nil {
						file, info, openErr := c.Attachments.Open(r.Context(), rec.ID, name)
						if openErr == nil {
							defer func() { _ = file.Close() }()
							serveOpenedPreviewFile(w, r, file, info, assetPath)
							return
						}
					}
					c.serveRootedPreviewFile(w, r, rec.Metadata.WorkspacePath, assetPath)
					return
				}
			}
		}
	}
	version := ""
	if fromArtifacts {
		version = r.URL.Query().Get(artifactVersionQuery)
	}
	var sess domain.Session
	var rec domain.SessionRecord
	var err error
	switch {
	case version != "":
		sess, _, err = c.artifactSession(r.Context(), sessionID(r))
	case fromArtifacts:
		rec, _, err = c.artifactRecord(r.Context(), sessionID(r))
	default:
		rec, err = c.previewRecord(r.Context(), sessionID(r))
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	assetPath, _, err := wildcardPath(r)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PREVIEW_NOT_FOUND", "Preview not found", nil)
		return
	}
	if version != "" {
		c.serveArtifactVersionFile(w, r, sess, assetPath, version)
		return
	}
	if fromArtifacts {
		serveArtifactPreviewFile(w, r, rec.Metadata.ArtifactDir, assetPath)
		return
	}
	if name, ok := attachmentstore.NameFromWorkspacePath(assetPath); ok && c.Attachments != nil {
		file, info, openErr := c.Attachments.Open(r.Context(), rec.ID, name)
		if openErr == nil {
			defer func() { _ = file.Close() }()
			serveOpenedPreviewFile(w, r, file, info, assetPath)
			return
		}
	}
	// __ao_artifacts__/ is a reserved marker AO itself prepends when it builds
	// an artifact preview link (see ArtifactEntryPath), but it was a valid
	// workspace-relative path before artifact previews existed. A real
	// workspace file at that exact path must keep winning, so only route to
	// the artifact directory when no such workspace file actually exists.
	if rel, ok := previewutil.ArtifactEntryRelative(assetPath); ok {
		if _, existsInWorkspace := previewutil.EntryAtPath(rec.Metadata.WorkspacePath, assetPath); !existsInWorkspace {
			c.serveRootedPreviewFile(w, r, rec.Metadata.ArtifactDir, rel)
			return
		}
	}
	c.serveRootedPreviewFile(w, r, rec.Metadata.WorkspacePath, assetPath)
}

// previewGzipWriters reuses compressors: each holds about 800 KB of state, and
// a preview's first load compresses hundreds of modules at once.
var previewGzipWriters = sync.Pool{New: func() any {
	gz, _ := gzip.NewWriterLevel(nil, gzip.BestSpeed)
	return gz
}}

// previewGzipMaxBytes bounds the bodies compressPreviewResponse compresses: it
// holds each whole while compressing it, and its gzip until the client has it.
// At 4 MiB that gzip is about 1 MB, one compressor's worth, and the bound still
// takes in a Vite dev server's pre-bundled dependencies (react-dom and
// lucide-react are about 1 MB). A larger body passes as sent.
const previewGzipMaxBytes = 4 << 20

// compressPreviewResponse gzips a dev server's uncompressed code and text
// before it crosses the network to the desktop. Dev servers rarely compress,
// and their unminified modules shrink several times. Only a body whose length
// the dev server announced, 1 KiB to 4 MiB, is compressed, and it is
// compressed whole before any of it is sent: a compressor is busy only while
// it runs, never while a slow link drains its output. A streamed body (SSR,
// RSC payloads, event and token streams) announces no length and must reach
// the client as written. A range is left as sent: its offsets count the
// uncompressed bytes.
func compressPreviewResponse(res *http.Response) {
	contentType := strings.ToLower(res.Header.Get("Content-Type"))
	compressible := strings.HasPrefix(contentType, "text/") || strings.Contains(contentType, "javascript") ||
		strings.Contains(contentType, "json") || strings.Contains(contentType, "svg") || strings.Contains(contentType, "wasm")
	// A 204 or 304 has ContentLength 0; a HEAD carries the GET's length.
	if !compressible || strings.Contains(contentType, "event-stream") || res.ContentLength < 1024 || res.ContentLength > previewGzipMaxBytes ||
		res.StatusCode == http.StatusPartialContent || res.Header.Get("Content-Encoding") != "" || res.Request == nil ||
		res.Request.Method == http.MethodHead || res.Request.Header.Get("Range") != "" || !acceptsGzip(res.Request.Header.Get("Accept-Encoding")) {
		return
	}
	body := make([]byte, res.ContentLength)
	_, err := io.ReadFull(res.Body, body)
	_ = res.Body.Close()
	if err != nil {
		// The dev server cut the body short, and nothing is sent yet: abort,
		// so the browser cannot take a shorter module for the whole one.
		panic(http.ErrAbortHandler)
	}
	var compressed bytes.Buffer
	gz, _ := previewGzipWriters.Get().(*gzip.Writer) // New makes nothing else
	gz.Reset(&compressed)
	_, _ = gz.Write(body) // into memory: cannot fail
	_ = gz.Close()
	gz.Reset(nil) // the pool keeps the compressor, not the response it wrote
	previewGzipWriters.Put(gz)
	// With a length, ReverseProxy copies in 32 KiB writes and never flushes.
	res.Body = io.NopCloser(&compressed)
	res.ContentLength = int64(compressed.Len())
	res.Header.Set("Content-Length", strconv.Itoa(compressed.Len()))
	res.Header.Set("Content-Encoding", "gzip")
	res.Header.Add("Vary", "Accept-Encoding")
	// The bytes differ now, so a strong validator would be a lie.
	if etag := res.Header.Get("ETag"); strings.HasPrefix(etag, `"`) {
		res.Header.Set("ETag", "W/"+etag)
	}
}

func acceptsGzip(acceptEncoding string) bool {
	for _, part := range strings.Split(acceptEncoding, ",") {
		coding, params, _ := strings.Cut(part, ";")
		if !strings.EqualFold(strings.TrimSpace(coding), "gzip") {
			continue
		}
		// A weight of 0 refuses gzip, however it is written: q=0, Q=0.000.
		for _, param := range strings.Split(params, ";") {
			if name, weight, _ := strings.Cut(param, "="); strings.EqualFold(strings.TrimSpace(name), "q") {
				q, err := strconv.ParseFloat(strings.TrimSpace(weight), 64)
				return err == nil && q > 0
			}
		}
		return true
	}
	return false
}

// previewTransport carries the desktop's previews and agent browser to this
// host's loopback servers. A desktop's HTTP/2 fan-in sends a preview's
// requests up to 100 at once, and DefaultTransport keeps only 2 idle
// connections per host: it would dial the rest again every burst.
var previewTransport = func() *http.Transport {
	transport := &http.Transport{}
	if defaultTransport, ok := http.DefaultTransport.(*http.Transport); ok {
		transport = defaultTransport.Clone()
	}
	transport.MaxIdleConnsPerHost = 100
	return transport
}()

// previewApp reaches only the running, session-owned managed preview process.
// The selected URL comes from the manager, never from a caller-supplied port.
func (c *SessionsController) previewApp(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil || c.PreviewServer == nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PREVIEW_NOT_FOUND", "Preview not found", nil)
		return
	}
	// Every module a dev server serves passes through here: read the stored
	// row only, not the full session read model.
	sess, err := c.Svc.GetRecord(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	status := c.PreviewServer.Status(sess.ID)
	target, err := url.Parse(status.URL)
	if err != nil || status.State != previewserver.StateReady || status.TargetKind != previewserver.TargetApp ||
		status.URL != sess.Metadata.PreviewURL || target == nil || target.Scheme != "http" ||
		!isPreviewLoopback(target.Hostname()) || target.User != nil || target.Port() == "" ||
		strconv.Itoa(status.Port) != target.Port() || sess.IsTerminated {
		w.Header().Set("X-AO-Preview-Managed-Required", "1")
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "PREVIEW_MANAGED_REQUIRED", "Run ao preview start in this session to open a remote live preview", nil)
		return
	}
	tail, escaped, err := wildcardPath(r)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PREVIEW_NOT_FOUND", "Preview not found", nil)
		return
	}
	proxy := &httputil.ReverseProxy{
		Transport: previewTransport,
		Rewrite: func(req *httputil.ProxyRequest) {
			appAuthorization := req.Out.Header.Get("X-AO-Preview-App-Authorization")
			hadPreviewOrigin := req.Out.Header.Get("X-AO-Preview-App-Origin") != ""
			req.SetURL(target)
			req.Out.Host = target.Host
			// Forward the client's escapes once: "%40" stays "%40", not "%2540".
			req.Out.URL.Path = "/" + strings.TrimPrefix(tail, "/")
			req.Out.URL.RawPath = ""
			if escaped != "" {
				req.Out.URL.RawPath = "/" + strings.TrimPrefix(escaped, "/")
			}
			req.Out.URL.RawQuery = req.In.URL.RawQuery
			// AO credentials authenticate the tunnel, not the agent-run web app.
			req.Out.Header.Del("Authorization")
			req.Out.Header.Del("Proxy-Authorization")
			req.Out.Header.Del("X-AO-Preview-App-Authorization")
			req.Out.Header.Del("X-AO-Preview-App-Origin")
			req.Out.Header.Del("Origin")
			if appAuthorization != "" {
				req.Out.Header.Set("Authorization", appAuthorization)
			}
			if hadPreviewOrigin {
				req.Out.Header.Set("Origin", target.Scheme+"://"+target.Host)
			}
			req.Out.Header.Del(browserCapabilityHeader)
			cookies := req.Out.Cookies()
			req.Out.Header.Del("Cookie")
			for _, cookie := range cookies {
				if cookie.Name != "ao_conn" {
					req.Out.AddCookie(cookie)
				}
			}
		},
		ModifyResponse: func(res *http.Response) error {
			// Cloudflare can obfuscate email addresses in HTML before the remote
			// Browser receives it. Its decoder URL would resolve on the preview
			// origin, where the agent's app does not serve Cloudflare assets.
			// A response without a Content-Type is typed after this hook: the
			// server sniffs its body, which can make it text/html. Reading the
			// body here would hold back a streamed response, so it is protected
			// without knowing its type; no-transform is harmless on other types.
			contentType := res.Header.Values("Content-Type")
			if len(contentType) == 0 || strings.TrimSpace(contentType[0]) == "" || isHTMLMediaType(contentType[0]) {
				if !hasCacheDirective(res.Header.Values("Cache-Control"), "no-transform") {
					res.Header.Add("Cache-Control", "no-transform")
				}
			}
			// Remote proxies publish this app on a separate origin, where the
			// sandbox is removed in favor of their existing preview policy.
			res.Header.Add("Content-Security-Policy", "sandbox allow-scripts allow-forms")
			res.Header.Set("X-AO-Preview-API-Sandbox", "1")
			if location := res.Header.Get("Location"); location != "" {
				if redirect, parseErr := url.Parse(location); parseErr == nil && redirect.IsAbs() && isPreviewLoopback(redirect.Hostname()) {
					if redirect.Port() != target.Port() {
						return errors.New("preview redirect to another local port")
					}
					res.Header.Set("Location", redirect.RequestURI())
				}
			}
			compressPreviewResponse(res)
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Preview target unavailable or redirected to another local port", http.StatusBadGateway)
		},
	}
	proxy.ServeHTTP(w, r)
}

// isHTMLMediaType reports whether contentType names an HTML or XHTML document.
// Only the type before the first ";" decides: clients and Cloudflare treat a
// response as HTML even when its parameters are malformed or repeated, which
// mime.ParseMediaType rejects without returning the type.
func isHTMLMediaType(contentType string) bool {
	mediaType, _, _ := strings.Cut(contentType, ";")
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	return mediaType == "text/html" || mediaType == "application/xhtml+xml"
}

// previewServedContentType is the Content-Type http.ServeContent sends for
// content: a type already set on the response, else the type of name's
// extension, else a sniff of the first 512 bytes. A sniff rewinds content, as
// ServeContent does before serving it.
func previewServedContentType(h http.Header, name string, content io.ReadSeeker) (string, error) {
	if values, set := h["Content-Type"]; set {
		if len(values) == 0 {
			return "", nil
		}
		return values[0], nil
	}
	if contentType := fileContentType(filepath.Ext(name)); contentType != "" {
		return contentType, nil
	}
	var head [512]byte
	n, _ := io.ReadFull(content, head[:])
	if _, err := content.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	return http.DetectContentType(head[:n]), nil
}

func hasCacheDirective(values []string, directive string) bool {
	for _, value := range values {
		quoted, escaped, start := false, false, 0
		for i := 0; i <= len(value); i++ {
			if i == len(value) || (value[i] == ',' && !quoted) {
				if strings.EqualFold(strings.TrimSpace(value[start:i]), directive) {
					return true
				}
				start = i + 1
				continue
			}
			switch {
			case escaped:
				escaped = false
			case quoted && value[i] == '\\':
				escaped = true
			case value[i] == '"':
				quoted = !quoted
			}
		}
	}
	return false
}

// inlineArtifactOrigin serves the session's artifact directory on its inline
// origin, the one the chat thread frames an HTML artifact from: the request
// path is the artifact path, files only, read-only, in the inline sandbox.
func (c *SessionsController) inlineArtifactOrigin(w http.ResponseWriter, r *http.Request, id domain.SessionID) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		envelope.WriteAPIError(w, r, http.StatusMethodNotAllowed, "method_not_allowed", "METHOD_NOT_ALLOWED",
			r.Method+" not allowed on an artifact origin", nil)
		return
	}
	if c.Svc == nil {
		writeArtifactFileNotFound(w, r)
		return
	}
	if version := r.URL.Query().Get(artifactVersionQuery); version != "" {
		c.serveInlineArtifactVersion(w, r, id, version)
		return
	}
	rec, _, err := c.artifactRecord(r.Context(), id)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	asset := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	serveArtifactFile(w, r, inlineArtifactContentSecurityPolicy, rec.Metadata.ArtifactDir, asset)
}

func isPreviewLoopback(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// PreviewOrigin serves a workspace preview from its isolated *.localhost
// origin. It returns false when the request host is not a preview origin so the
// daemon router can continue handling its normal API and control surfaces.
//
// The selected entry's directory is mounted at the origin root. For example,
// dist/index.html is reachable at both /dist/ (the persisted URL) and /, while
// /assets/app.css maps to dist/assets/app.css. This mirrors a production static
// server and fixes root-relative URLs without rewriting user-generated files.
func (c *SessionsController) PreviewOrigin(w http.ResponseWriter, r *http.Request) bool {
	if id, ok := previewutil.SessionIDFromInlineArtifactHost(r.Host); ok {
		c.inlineArtifactOrigin(w, r, id)
		return true
	}
	id, artifactOrigin := previewutil.SessionIDFromArtifactHost(r.Host)
	if !artifactOrigin {
		var ok bool
		id, ok = previewutil.SessionIDFromHost(r.Host)
		if !ok {
			return false
		}
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		envelope.WriteAPIError(w, r, http.StatusMethodNotAllowed, "method_not_allowed", "METHOD_NOT_ALLOWED",
			r.Method+" not allowed on preview origin", nil)
		return true
	}
	if c.Svc == nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PREVIEW_NOT_FOUND", "Preview not found", nil)
		return true
	}
	version := ""
	if artifactOrigin {
		version = r.URL.Query().Get(artifactVersionQuery)
	}
	var sess domain.Session
	var rec domain.SessionRecord
	var err error
	switch {
	case version != "":
		sess, _, err = c.artifactSession(r.Context(), id)
	case artifactOrigin:
		// A deleted session's kept artifacts are still served here.
		rec, _, err = c.artifactRecord(r.Context(), id)
	default:
		rec, err = c.previewRecord(r.Context(), id)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return true
	}
	if artifactOrigin {
		// The host alone declares scope on this origin, so the request path
		// is served verbatim from ArtifactDir: there is no marker to strip
		// and nothing a real workspace path could collide with.
		asset := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
		if version != "" {
			c.serveArtifactVersionFile(w, r, sess, asset, version)
			return true
		}
		c.serveRootedPreviewFile(w, r, rec.Metadata.ArtifactDir, asset)
		return true
	}
	entry, ok := previewOriginEntry(rec, r.URL.Path)
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "NO_PREVIEW_ENTRY", "No preview entry point found in session workspace", nil)
		return true
	}
	switch entry.Scope {
	case previewutil.StoredEntryScopeArtifact:
		asset := previewOriginArtifactAssetPath(entry.Path, r.URL.Path)
		c.serveRootedPreviewFile(w, r, rec.Metadata.ArtifactDir, asset)
	default:
		asset := previewOriginAssetPath(entry.Path, r.URL.Path)
		c.serveRootedPreviewFile(w, r, rec.Metadata.WorkspacePath, asset)
	}
	return true
}

func previewOriginEntry(sess domain.SessionRecord, requestPath string) (previewutil.StoredEntry, bool) {
	requested := strings.TrimPrefix(path.Clean("/"+requestPath), "/")
	if rel, ok := previewutil.ArtifactEntryRelative(requested); ok {
		// __ao_artifacts__/ is a reserved marker AO itself prepends when it
		// builds an artifact preview link (see ArtifactEntryPath), but it was
		// a valid workspace-relative path before artifact previews existed.
		// A real workspace file at that exact literal request path must keep
		// winning over the artifact directory, mirroring the same collision
		// guard below for the stored-PreviewURL path and previewFile's guard
		// for the legacy /preview/files route.
		if _, existsInWorkspace := previewutil.EntryAtPath(sess.Metadata.WorkspacePath, requested); existsInWorkspace {
			return previewutil.StoredEntry{Scope: previewutil.StoredEntryScopeWorkspace, Path: requested}, true
		}
		if _, exists := previewutil.EntryAtPath(sess.Metadata.ArtifactDir, rel); exists {
			return previewutil.StoredEntry{Scope: previewutil.StoredEntryScopeArtifact, Path: rel}, true
		}
	}
	if entry, ok := previewutil.StoredEntryFromPreview(sess.Metadata.PreviewURL, sess.ID); ok {
		switch entry.Scope {
		case previewutil.StoredEntryScopeArtifact:
			// __ao_artifacts__/ is a reserved marker AO itself prepends when
			// it builds an artifact preview link, but it was a valid
			// workspace-relative path before artifact previews existed. A
			// real workspace file at that exact literal path must keep
			// winning over the artifact directory, mirroring previewFile's
			// same collision guard for the legacy /preview/files route.
			if literal, ok := previewutil.ArtifactEntryPath(entry.Path); ok {
				if _, existsInWorkspace := previewutil.EntryAtPath(sess.Metadata.WorkspacePath, literal); existsInWorkspace {
					return previewutil.StoredEntry{Scope: previewutil.StoredEntryScopeWorkspace, Path: literal}, true
				}
			}
			if _, exists := previewutil.EntryAtPath(sess.Metadata.ArtifactDir, entry.Path); exists {
				return entry, true
			}
		default:
			if _, exists := previewutil.EntryAtPath(sess.Metadata.WorkspacePath, entry.Path); exists {
				return entry, true
			}
		}
	}
	if entry, ok := discoverPreviewEntry(sess.Metadata.WorkspacePath); ok {
		return previewutil.StoredEntry{Scope: previewutil.StoredEntryScopeWorkspace, Path: entry}, true
	}
	return previewutil.StoredEntry{}, false
}

func previewOriginAssetPath(entry, requestPath string) string {
	requested := strings.TrimPrefix(path.Clean("/"+requestPath), "/")
	if requested == "" || requested == "." {
		return entry
	}
	root := path.Dir(entry)
	if root == "." {
		return requested
	}
	if requested == root {
		return entry
	}
	requested = strings.TrimPrefix(requested, root+"/")
	return path.Join(root, requested)
}

func previewOriginArtifactAssetPath(entry, requestPath string) string {
	requested := strings.TrimPrefix(path.Clean("/"+requestPath), "/")
	if rel, ok := previewutil.ArtifactEntryRelative(requested); ok {
		return previewOriginAssetPath(entry, rel)
	}
	return previewOriginAssetPath(entry, requestPath)
}

// serveWorkspacePreviewFile is the single serving path for both the legacy API
// route and isolated preview origins. OpenRoot keeps symlink traversal and the
// subsequent read on the same workspace-confined file handle.
func (c *SessionsController) serveRootedPreviewFile(w http.ResponseWriter, r *http.Request, rootPath, assetPath string) {
	file, info, clean, err := previewutil.OpenWorkspaceFile(rootPath, assetPath)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PREVIEW_FILE_NOT_FOUND", "Preview file not found", nil)
		return
	}
	defer func() { _ = file.Close() }()
	serveOpenedPreviewFile(w, r, file, info, clean)
}

// serveArtifactPreviewFile serves an artifact file as serveRootedPreviewFile
// does, naming in previewutil.ResolvedPathHeader the path the opened file
// is at, read from the open handle itself, for a shared page's files: it
// always names the bytes served. When it cannot be read, the header is left out.
func serveArtifactPreviewFile(w http.ResponseWriter, r *http.Request, rootPath, assetPath string) {
	file, info, clean, err := previewutil.OpenWorkspaceFile(rootPath, assetPath)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PREVIEW_FILE_NOT_FOUND", "Preview file not found", nil)
		return
	}
	defer func() { _ = file.Close() }()
	if resolved, ok := previewutil.ResolvedPath(rootPath, file); ok {
		w.Header().Set(previewutil.ResolvedPathHeader, resolved)
	}
	serveOpenedPreviewFile(w, r, file, info, clean)
}

func serveOpenedPreviewFile(w http.ResponseWriter, r *http.Request, file *os.File, info fs.FileInfo, clean string) {
	sandboxLegacyPreview(w, r)

	if !previewutil.IsMarkdownPath(clean) || previewRawRequested(r) {
		// Last-Modified alone cannot distinguish replacements within one second.
		w.Header().Set("ETag", fmt.Sprintf(`"%d-%d"`, info.Size(), info.ModTime().UnixNano()))
		w.Header().Set("Access-Control-Expose-Headers", fileExposedHeaders)
		// Decide on the type ServeContent sends, sniffed HTML included, and hand
		// it that type so the policy and the response cannot disagree.
		contentType, err := previewServedContentType(w.Header(), info.Name(), file)
		if err != nil {
			envelope.WriteError(w, r, errors.Errorf("read preview file: %w", err))
			return
		}
		cacheControl := "private, no-cache"
		if isHTMLMediaType(contentType) {
			cacheControl += ", no-transform"
		}
		if contentType != "" {
			w.Header().Set("Content-Type", contentType)
		}
		w.Header().Set("Cache-Control", cacheControl)
		http.ServeContent(w, r, info.Name(), info.ModTime(), file)
		return
	}

	source, err := io.ReadAll(file)
	if err != nil {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PREVIEW_FILE_NOT_FOUND", "Preview file not found", nil)
		return
	}
	rendered, err := previewutil.RenderMarkdown(source, filepath.Base(clean))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-transform")
	if r.Method != http.MethodHead {
		_, _ = w.Write(rendered) //nolint:gosec // G705: legacy documents are sandboxed; isolated previews have no daemon API authority
	}
}

// Legacy API URLs must not give workspace HTML, Markdown or SVG the API's
// origin. The sandbox permits scripts/forms but deliberately omits same-origin.
// Normal isolated preview origins retain their own module/asset behavior.
func sandboxLegacyPreview(w http.ResponseWriter, r *http.Request) {
	if _, ok := previewutil.SessionIDFromHost(r.Host); ok {
		return
	}
	if _, ok := previewutil.SessionIDFromArtifactHost(r.Host); ok {
		return
	}
	if _, ok := previewutil.SessionIDFromInlineArtifactHost(r.Host); ok {
		return
	}
	w.Header().Add("Content-Security-Policy", "sandbox allow-scripts allow-forms")
	w.Header().Set("X-AO-Preview-API-Sandbox", "1")
	w.Header().Set("X-Content-Type-Options", "nosniff")
}

func previewRawRequested(r *http.Request) bool {
	raw := r.URL.Query().Get("raw")
	if raw == "" {
		return false
	}
	enabled, err := strconv.ParseBool(raw)
	return err == nil && enabled
}

func (c *SessionsController) listWorkspaceFiles(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/files")
		return
	}
	files, err := c.Svc.ListWorkspaceFiles(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceFilesResponse(files))
}

func (c *SessionsController) listWorkspaceFilePaths(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/paths")
		return
	}
	paths, err := c.Svc.ListWorkspaceFilePaths(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if paths.Paths == nil {
		paths.Paths = []string{}
	}
	writeJSONWithETag(w, r, ListWorkspaceFilePathsResponse{SessionID: paths.SessionID, Paths: paths.Paths, Truncated: paths.Truncated})
}

func (c *SessionsController) getWorkspaceManifest(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/manifest")
		return
	}
	manifest, err := c.Svc.GetWorkspaceManifest(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceManifestResponse(manifest))
}

func (c *SessionsController) getWorkspaceHistory(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/history")
		return
	}
	view, err := workspaceViewQuery(r.URL.Query())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	history, err := c.Svc.GetWorkspaceHistory(r.Context(), sessionID(r), view)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceHistoryResponse(history))
}

func (c *SessionsController) getWorkspaceCommitSelection(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/workspace/history/selection")
		return
	}
	var in WorkspaceCommitSelectionRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	view := workspaceView(in.Branch, in.PRNumber, in.SourceURL, in.ExpectedTipSHA, in.ExpectedBaseSHA)
	selection, err := c.Svc.GetWorkspaceCommitSelection(r.Context(), sessionID(r), view, in.CommitSHAs, strings.TrimSpace(in.WorkspaceVersion))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceCommitSelectionResponse(selection))
}

func (c *SessionsController) listWorkspaceBranches(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/branches")
		return
	}
	branches, err := c.Svc.ListWorkspaceBranches(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceBranchesResponse(branches))
}

// workspaceView builds the view a JSON body selects. The service validates it.
func workspaceView(branch string, prNumber int, sourceURL, expectedTipSHA, expectedBaseSHA string) sessionsvc.WorkspaceView {
	return sessionsvc.WorkspaceView{
		Branch:          strings.TrimSpace(branch),
		PRNumber:        prNumber,
		SourceURL:       strings.TrimSpace(sourceURL),
		ExpectedTipSHA:  strings.TrimSpace(expectedTipSHA),
		ExpectedBaseSHA: strings.TrimSpace(expectedBaseSHA),
	}
}

// workspaceViewQuery parses the branch or pull request a workspace read
// selects. It only parses; the service validates the selection.
func workspaceViewQuery(query url.Values) (sessionsvc.WorkspaceView, error) {
	view := workspaceView(query.Get("branch"), 0, query.Get("sourceUrl"), query.Get("expectedTipSha"), query.Get("expectedBaseSha"))
	if query.Has("branch") && view.Branch == "" {
		return sessionsvc.WorkspaceView{}, apierr.Invalid("INVALID_WORKSPACE_BRANCH", "branch must not be empty", nil)
	}
	if raw := strings.TrimSpace(query.Get("prNumber")); raw != "" {
		number, err := strconv.Atoi(raw)
		if err != nil || number <= 0 {
			return sessionsvc.WorkspaceView{}, apierr.Invalid("INVALID_WORKSPACE_VIEW", "prNumber must be a positive integer", nil)
		}
		view.PRNumber = number
	}
	return view, nil
}

func (c *SessionsController) getWorkspaceFile(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/file")
		return
	}
	// Spaces at either end are part of a real file name; only a blank path is rejected.
	relPath := r.URL.Query().Get("path")
	if strings.TrimSpace(relPath) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "WORKSPACE_PATH_REQUIRED", "path is required", nil)
		return
	}
	section := sessionsvc.WorkspaceFileSection(strings.TrimSpace(r.URL.Query().Get("section")))
	commitSHA := strings.TrimSpace(r.URL.Query().Get("commitSha"))
	var file sessionsvc.WorkspaceFileDetail
	var err error
	if workspaceSnapshotRequested(r.URL.Query()) {
		input, parseErr := workspaceSnapshotQuery(r.URL.Query())
		if parseErr != nil {
			envelope.WriteError(w, r, parseErr)
			return
		}
		file, err = c.Svc.GetWorkspaceSnapshotFile(r.Context(), sessionID(r), input)
	} else if commitSHA != "" {
		file, err = c.Svc.GetWorkspaceFileAtCommit(r.Context(), sessionID(r), relPath, commitSHA)
	} else {
		file, err = c.Svc.GetWorkspaceFile(r.Context(), sessionID(r), relPath, section)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceFileResponse(file))
}

func (c *SessionsController) updateWorkspaceFile(w http.ResponseWriter, r *http.Request) {
	c.updateSessionTextFile(w, r, "/api/v1/sessions/{sessionId}/workspace/file", func(ctx context.Context, id domain.SessionID, input sessionsvc.UpdateWorkspaceFileInput) (sessionsvc.WorkspaceFileDetail, error) {
		return c.Svc.UpdateWorkspaceFile(ctx, id, input)
	})
}

func (c *SessionsController) getMemoryFile(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/memory/file")
		return
	}
	// Spaces at either end are part of a real file name; only a blank path is rejected.
	relPath := r.URL.Query().Get("path")
	if strings.TrimSpace(relPath) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "WORKSPACE_PATH_REQUIRED", "path is required", nil)
		return
	}
	rootID := strings.TrimSpace(r.URL.Query().Get("rootId"))
	file, err := c.Svc.GetMemoryFile(r.Context(), sessionID(r), relPath, rootID)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceFileResponse(file))
}

func (c *SessionsController) updateMemoryFile(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/sessions/{sessionId}/memory/file")
		return
	}
	var in struct {
		Path                    string  `json:"path"`
		Content                 *string `json:"content"`
		ExpectedFileFingerprint string  `json:"expectedFileFingerprint"`
		RootID                  string  `json:"rootId"`
	}
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if in.Content == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "WORKSPACE_CONTENT_REQUIRED", "content is required", nil)
		return
	}
	c.writeUpdatedSessionFile(w, r, in.Path, func() (sessionsvc.WorkspaceFileDetail, error) {
		return c.Svc.UpdateMemoryFile(r.Context(), sessionID(r), sessionsvc.UpdateWorkspaceFileInput{
			Path:                    in.Path,
			Content:                 *in.Content,
			ExpectedFileFingerprint: strings.TrimSpace(in.ExpectedFileFingerprint),
		}, strings.TrimSpace(in.RootID))
	})
}

func (c *SessionsController) updateSessionTextFile(
	w http.ResponseWriter,
	r *http.Request,
	route string,
	update func(ctx context.Context, id domain.SessionID, input sessionsvc.UpdateWorkspaceFileInput) (sessionsvc.WorkspaceFileDetail, error),
) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", route)
		return
	}
	var in UpdateWorkspaceFileRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	c.writeUpdatedSessionFile(w, r, in.Path, func() (sessionsvc.WorkspaceFileDetail, error) {
		return update(r.Context(), sessionID(r), sessionsvc.UpdateWorkspaceFileInput{
			Path:                    in.Path,
			Content:                 in.Content,
			ExpectedFileFingerprint: strings.TrimSpace(in.ExpectedFileFingerprint),
		})
	})
}

func (c *SessionsController) writeUpdatedSessionFile(w http.ResponseWriter, r *http.Request, relPath string, run func() (sessionsvc.WorkspaceFileDetail, error)) {
	if strings.TrimSpace(relPath) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "WORKSPACE_PATH_REQUIRED", "path is required", nil)
		return
	}
	file, err := run()
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceFileResponse(file))
}

func (c *SessionsController) listPRFiles(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/pr/{prNumber}/files")
		return
	}
	number, err := strconv.Atoi(chi.URLParam(r, "prNumber"))
	if err != nil || number <= 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_PR_NUMBER", "prNumber must be a positive integer", nil)
		return
	}
	files, err := c.Svc.ListPRFiles(r.Context(), sessionID(r), number, strings.TrimSpace(r.URL.Query().Get("sourceUrl")))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, prFilesResponse(files))
}

func (c *SessionsController) getPRFile(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/pr/{prNumber}/file")
		return
	}
	number, err := strconv.Atoi(chi.URLParam(r, "prNumber"))
	if err != nil || number <= 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_PR_NUMBER", "prNumber must be a positive integer", nil)
		return
	}
	// Spaces at either end are part of a real file name; only a blank path is rejected.
	relPath := r.URL.Query().Get("path")
	if strings.TrimSpace(relPath) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "WORKSPACE_PATH_REQUIRED", "path is required", nil)
		return
	}
	query := r.URL.Query()
	var previousPath *string
	if query.Has("previousPath") {
		value := query.Get("previousPath")
		previousPath = &value
	}
	var file sessionsvc.WorkspaceFileDetail
	if commitSHA := strings.TrimSpace(query.Get("commitSha")); commitSHA != "" {
		file, err = c.Svc.GetPRFileAtCommit(r.Context(), sessionID(r), number, strings.TrimSpace(query.Get("sourceUrl")), relPath, commitSHA)
	} else {
		file, err = c.Svc.GetPRFile(r.Context(), sessionID(r), number, strings.TrimSpace(query.Get("sourceUrl")), relPath, previousPath)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceFileResponse(file))
}

func (c *SessionsController) getPRFileRevision(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/pr/{prNumber}/file/revision")
		return
	}
	number, err := strconv.Atoi(chi.URLParam(r, "prNumber"))
	if err != nil || number <= 0 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_PR_NUMBER", "prNumber must be a positive integer", nil)
		return
	}
	query := r.URL.Query()
	relPath := query.Get("path")
	if strings.TrimSpace(relPath) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "WORKSPACE_PATH_REQUIRED", "path is required", nil)
		return
	}
	side := sessionsvc.WorkspaceFileBlobSide(strings.TrimSpace(query.Get("side")))
	if side == "" {
		side = sessionsvc.WorkspaceBlobAfter
	}
	var revision sessionsvc.WorkspaceFileRevision
	if commitSHA := strings.TrimSpace(query.Get("commitSha")); commitSHA != "" {
		revision, err = c.Svc.GetPRFileRevisionAtCommit(r.Context(), sessionID(r), number, strings.TrimSpace(query.Get("sourceUrl")), relPath, side, commitSHA)
	} else {
		revision, err = c.Svc.GetPRFileRevision(r.Context(), sessionID(r), number, strings.TrimSpace(query.Get("sourceUrl")), relPath, side)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	envelope.WriteJSON(w, http.StatusOK, workspaceFileRevisionResponse(revision))
}

func (c *SessionsController) getWorkspaceDiffs(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/workspace/diffs")
		return
	}
	var in WorkspaceDiffRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	diffs, err := c.Svc.GetWorkspaceDiffs(r.Context(), sessionID(r), sessionsvc.WorkspaceDiffInput{
		Scope:            sessionsvc.WorkspaceDiffScope(in.Scope),
		Paths:            in.Paths,
		ContextLines:     in.ContextLines,
		IgnoreWhitespace: in.IgnoreWhitespace,
		WorkspaceVersion: in.WorkspaceVersion,
		CommitSHA:        strings.TrimSpace(in.CommitSHA),
		CommitSHAs:       in.CommitSHAs,
		View:             workspaceView(in.Branch, in.PRNumber, in.SourceURL, in.ExpectedTipSHA, in.ExpectedBaseSHA),
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceDiffsResponse(diffs))
}

func (c *SessionsController) getWorkspaceFileRevision(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/file/revision")
		return
	}
	query := r.URL.Query()
	relPath := query.Get("path")
	if strings.TrimSpace(relPath) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "WORKSPACE_PATH_REQUIRED", "path is required", nil)
		return
	}
	side := sessionsvc.WorkspaceFileBlobSide(strings.TrimSpace(query.Get("side")))
	if side == "" {
		side = sessionsvc.WorkspaceBlobAfter
	}
	view, err := workspaceViewQuery(query)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	commitSHA := strings.TrimSpace(query.Get("commitSha"))
	var commitSHAs []string
	for _, sha := range strings.Split(query.Get("commitShas"), ",") {
		if sha = strings.TrimSpace(sha); sha != "" {
			commitSHAs = append(commitSHAs, sha)
		}
	}
	scope := sessionsvc.WorkspaceDiffScope(strings.TrimSpace(query.Get("scope")))
	workspaceVersion := strings.TrimSpace(query.Get("workspaceVersion"))
	expectedRevision := strings.TrimSpace(query.Get("expectedRevision"))
	var revision sessionsvc.WorkspaceFileRevision
	// A branch or pull request view, or ticked commits, read a commit
	// selection; anything else reads the checked-out comparison as before.
	if query.Get("snapshot") == "true" || view.Branch != "" || view.PRNumber != 0 || view.SourceURL != "" || commitSHA != "" || len(commitSHAs) > 0 {
		revision, err = c.Svc.GetWorkspaceSelectionFileRevision(r.Context(), sessionID(r), sessionsvc.WorkspaceSelectionRevisionInput{
			Snapshot: query.Get("snapshot") == "true", Path: relPath, Side: side, Scope: scope, View: view, CommitSHA: commitSHA, CommitSHAs: commitSHAs, WorkspaceVersion: workspaceVersion, ExpectedRevision: expectedRevision,
		})
	} else {
		revision, err = c.Svc.GetWorkspaceFileRevision(r.Context(), sessionID(r), relPath, scope, side, workspaceVersion, expectedRevision)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	envelope.WriteJSON(w, http.StatusOK, workspaceFileRevisionResponse(revision))
}

func (c *SessionsController) searchWorkspaceFiles(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/search")
		return
	}
	query := r.URL.Query()
	limit := 0
	if raw := strings.TrimSpace(query.Get("limit")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_WORKSPACE_SEARCH_LIMIT", "limit is invalid", nil)
			return
		}
		limit = parsed
	}
	result, err := c.Svc.SearchWorkspaceFiles(r.Context(), sessionID(r), query.Get("query"), query.Get("cursor"), limit)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceFileSearchResponse(result))
}

func (c *SessionsController) searchWorkspaceContent(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/search/content")
		return
	}
	hits, err := c.Svc.SearchWorkspaceContent(r.Context(), sessionID(r), r.URL.Query().Get("query"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	resp := WorkspaceContentSearchResponse{Results: make([]WorkspaceContentSearchHitResponse, 0, len(hits))}
	for _, hit := range hits {
		resp.Results = append(resp.Results, WorkspaceContentSearchHitResponse{Path: hit.Path, Line: hit.Line, Text: hit.Text})
	}
	envelope.WriteJSON(w, http.StatusOK, resp)
}

// resolveWorkspacePath classifies a path from chat as a workspace file, a
// session artifact, or neither, so the renderer can open it without knowing
// where the session's worktree lives.
func (c *SessionsController) resolveWorkspacePath(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/resolve")
		return
	}
	result, err := c.Svc.ResolveWorkspacePath(r.Context(), sessionID(r), r.URL.Query().Get("path"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, WorkspacePathResolutionResponse{
		SessionID: result.SessionID,
		Kind:      result.Kind,
		Path:      result.Path,
		RootID:    result.RootID,
	})
}

// listWorkspaceTree returns one directory level of the session workspace's
// full file tree, git-status decorated. Unlike listWorkspaceFiles (changed
// files only), path is optional: an empty or missing path lists the
// workspace root.
func (c *SessionsController) listWorkspaceTree(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/tree")
		return
	}
	relPath := r.URL.Query().Get("path")
	if strings.TrimSpace(relPath) == "" {
		relPath = ""
	}
	var tree sessionsvc.WorkspaceTree
	var err error
	if workspaceSnapshotRequested(r.URL.Query()) || r.URL.Query().Has("commitSha") {
		input, parseErr := workspaceSnapshotQuery(r.URL.Query())
		if parseErr != nil {
			envelope.WriteError(w, r, parseErr)
			return
		}
		tree, err = c.Svc.ListWorkspaceSnapshotTree(r.Context(), sessionID(r), input, r.URL.Query().Get("filter"))
	} else {
		tree, err = c.Svc.ListWorkspaceTree(r.Context(), sessionID(r), relPath)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, workspaceTreeResponse(tree))
}

// getWorkspaceFileBlob streams one side of an image file's diff. The renderer
// points an <img> straight at this route, so the response is the raw bytes with
// their media type rather than a JSON envelope.
func (c *SessionsController) getWorkspaceFileBlob(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/file/blob")
		return
	}
	// Spaces at either end are part of a real file name; only a blank path is rejected.
	relPath := r.URL.Query().Get("path")
	if strings.TrimSpace(relPath) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "WORKSPACE_PATH_REQUIRED", "path is required", nil)
		return
	}
	side := sessionsvc.WorkspaceFileBlobSide(strings.TrimSpace(r.URL.Query().Get("side")))
	if side == "" {
		side = sessionsvc.WorkspaceBlobAfter
	}
	var blob sessionsvc.WorkspaceFileBlob
	var err error
	if workspaceSnapshotRequested(r.URL.Query()) || r.URL.Query().Has("commitSha") {
		input, parseErr := workspaceSnapshotQuery(r.URL.Query())
		if parseErr != nil {
			envelope.WriteError(w, r, parseErr)
			return
		}
		input.Side = side
		blob, err = c.Svc.GetWorkspaceSnapshotBlob(r.Context(), sessionID(r), input)
	} else {
		blob, err = c.Svc.GetWorkspaceFileBlob(r.Context(), sessionID(r), relPath, side)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	h := w.Header()
	h.Set("Content-Type", blob.MediaType)
	h.Set("Content-Length", strconv.Itoa(len(blob.Data)))
	// The worktree changes under the viewer, and the URL carries no content
	// hash, so a cached response would show a stale image after every edit.
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(blob.Data)
}

// branchStateReconciler refreshes a session's persisted branch facts.
type branchStateReconciler interface {
	ReconcileSessionBranchState(ctx context.Context, id domain.SessionID) error
}

func (c *SessionsController) streamWorkspaceChanges(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/workspace/events")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		envelope.WriteAPIError(w, r, http.StatusInternalServerError, "internal", "SSE_UNSUPPORTED", "Streaming is not supported by this server", nil)
		return
	}
	paths, err := c.Svc.WorkspaceWatchPaths(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	changes, err := workspacewatch.Watch(r.Context(), paths...)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	// The watcher cannot report edits made before it existed. Reconcile both
	// workspace caches after the watch is installed and before telling the client
	// it can stop fallback polling.
	if _, err := c.Svc.ReconcileWorkspaceManifest(r.Context(), sessionID(r)); err != nil {
		envelope.WriteError(w, r, err)
		return
	}

	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	if _, err := fmt.Fprint(w, "event: ready\ndata: {}\n\n"); err != nil {
		return
	}
	flusher.Flush()

	keepAlive := time.NewTicker(15 * time.Second)
	defer keepAlive.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case _, ok := <-changes:
			if !ok {
				return
			}
			c.Svc.InvalidateWorkspaceCache(sessionID(r))
			payload := struct {
				Kind             string `json:"kind"`
				WorkspaceVersion string `json:"workspaceVersion,omitempty"`
				Refreshing       bool   `json:"refreshing"`
				Overflow         bool   `json:"overflow"`
			}{Kind: "dirty", Refreshing: true, Overflow: true}
			data, _ := json.Marshal(payload)
			if _, err := fmt.Fprintf(w, "event: workspace_changed\ndata: %s\n\n", data); err != nil {
				return
			}
			flusher.Flush()
			if manifest, refreshErr := c.Svc.RefreshWorkspaceManifest(r.Context(), sessionID(r)); refreshErr == nil {
				payload.Kind = "version"
				payload.WorkspaceVersion = manifest.WorkspaceVersion
				payload.Refreshing = false
				data, _ = json.Marshal(payload)
				if _, err := fmt.Fprintf(w, "event: workspace_changed\ndata: %s\n\n", data); err != nil {
					return
				}
				flusher.Flush()
			}
			// The same watch sees commits and pushes. Branch facts refresh after
			// the file list so a commit never delays it, and their change
			// streams to every client as session_updated.
			if reconciler, ok := c.Svc.(branchStateReconciler); ok {
				_ = reconciler.ReconcileSessionBranchState(r.Context(), sessionID(r))
			}
		case <-keepAlive.C:
			if _, err := fmt.Fprint(w, "event: heartbeat\ndata: {}\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// setPreview persists the browser preview URL the desktop app opens for a
// session and fans out a session_updated CDC event so the dashboard's browser
// panel reacts live. The target is resolved as follows:
//
//   - An empty url opens the workspace's static entry point (index.html and
//     friends), falling back to the session's existing preview target only
//     when no entry point exists.
//   - An explicit workspace-local path (e.g. `index.html`, `./dist/index.html`)
//     is served through the preview/files route so local files load.
//   - Absolute paths and file: URLs are accepted only when their fully resolved
//     target remains inside the fully resolved session workspace or artifact
//     directory. They use that root's confined preview origin rather than an
//     automatable file: URL.
//   - External http(s) URLs and host:port dev servers are kept verbatim.
//
// Every call bumps the session's preview revision, so re-running `ao preview`
// with the same target still refreshes the panel.
func (c *SessionsController) setPreview(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/preview")
		return
	}
	var in SetSessionPreviewRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	// Get first so a missing session is rejected with the normal 404 before any
	// write, and so autodetect/local resolution has the workspace path to probe.
	sess, err := c.Svc.Get(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	// Passive preview intentionally accepts an explicit external URL or an
	// existing workspace-local file. Arbitrary local files are rejected by every
	// browser surface because the target remains available to session automation.
	// Managed process execution uses the separately capability-protected
	// /preview/server route.
	previewURL := strings.TrimSpace(in.URL)
	if previewURL == "" {
		if entry, ok := discoverPreviewEntry(sess.Metadata.WorkspacePath); ok {
			previewURL, err = previewFileURL(r, sessionID(r), entry)
			if err != nil {
				writePreviewResolveError(w, r, err)
				return
			}
		} else if existing := strings.TrimSpace(sess.Metadata.PreviewURL); existing != "" {
			var resolveErr error
			previewURL, resolveErr = resolvePreviewTarget(r, sessionID(r), sess.Metadata.WorkspacePath, sess.Metadata.ArtifactDir, existing, false)
			if resolveErr != nil {
				writePreviewResolveError(w, r, resolveErr)
				return
			}
		} else {
			envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "NO_PREVIEW_ENTRY", "No preview entry point found in session workspace", nil)
			return
		}
	} else {
		var resolveErr error
		previewURL, resolveErr = resolvePreviewTarget(r, sessionID(r), sess.Metadata.WorkspacePath, sess.Metadata.ArtifactDir, previewURL, in.RequireWorkspaceFile)
		if resolveErr != nil {
			writePreviewResolveError(w, r, resolveErr)
			return
		}
	}
	updated, err := c.Svc.SetPreview(r.Context(), sessionID(r), previewURL)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: sessionView(r, c.HostID, updated)})
}

// clearPreview resets a session's browser preview to empty (`ao preview
// clear`). Unlike setPreview with an empty url it never autodetects: it persists
// an empty target so the desktop browser panel returns to its blank state. The
// write still bumps the preview revision, so the panel hears the change over
// CDC even though the url field is now empty.
func (c *SessionsController) clearPreview(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/sessions/{sessionId}/preview")
		return
	}
	updated, err := c.Svc.SetPreview(r.Context(), sessionID(r), "")
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: sessionView(r, c.HostID, updated)})
}

func (c *SessionsController) previewServerStatus(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil || c.PreviewServer == nil || c.Capabilities == nil {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/sessions/{sessionId}/preview/server")
		return
	}
	if !c.authorizePreviewServer(w, r) {
		return
	}
	envelope.WriteJSON(w, http.StatusOK, previewServerStatusResponse(c.PreviewServer.Status(sessionID(r))))
}

func (c *SessionsController) startPreviewServer(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil || c.PreviewServer == nil || c.Capabilities == nil {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/sessions/{sessionId}/preview/server")
		return
	}
	var in StartPreviewServerRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if !c.authorizePreviewServer(w, r) {
		return
	}
	sess, err := c.Svc.Get(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	var projectEnv map[string]string
	if sess.ProjectID != "" && c.Projects != nil {
		project, err := c.Projects.Get(r.Context(), sess.ProjectID)
		if err != nil {
			envelope.WriteError(w, r, err)
			return
		}
		if project.Project != nil && project.Project.Config != nil {
			projectEnv = project.Project.Config.Env
		}
	}
	previous := c.PreviewServer.Status(sessionID(r))
	status, err := c.PreviewServer.Start(
		r.Context(),
		sessionID(r),
		sess.Metadata.WorkspacePath,
		strings.TrimSpace(in.Configuration),
		projectEnv,
	)
	if err != nil {
		currentStatus := c.PreviewServer.Status(sessionID(r))
		if previous.URL != "" &&
			(currentStatus.State != previewserver.StateReady || currentStatus.URL != previous.URL) {
			if current, getErr := c.Svc.Get(r.Context(), sessionID(r)); getErr == nil &&
				current.Metadata.PreviewURL == previous.URL {
				clearCtx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 2*time.Second)
				_, _ = c.Svc.SetPreview(clearCtx, sessionID(r), "")
				cancel()
			}
		}
		writePreviewServerError(w, r, err)
		return
	}
	if status.TargetKind == previewserver.TargetApp {
		if _, err := c.Svc.SetPreview(r.Context(), sessionID(r), status.URL); err != nil {
			_, _ = c.PreviewServer.Stop(context.Background(), sessionID(r))
			envelope.WriteError(w, r, err)
			return
		}
	}
	envelope.WriteJSON(w, http.StatusOK, previewServerStatusResponse(status))
}

func (c *SessionsController) stopPreviewServer(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil || c.PreviewServer == nil || c.Capabilities == nil {
		apispec.NotImplemented(w, r, http.MethodDelete, "/api/v1/sessions/{sessionId}/preview/server")
		return
	}
	if !c.authorizePreviewServer(w, r) {
		return
	}
	previous := c.PreviewServer.Status(sessionID(r))
	status, err := c.PreviewServer.Stop(r.Context(), sessionID(r))
	if err != nil {
		writePreviewServerError(w, r, err)
		return
	}
	current, getErr := c.Svc.Get(r.Context(), sessionID(r))
	if getErr != nil {
		envelope.WriteError(w, r, getErr)
		return
	}
	if previous.URL != "" && current.Metadata.PreviewURL == previous.URL {
		if _, err := c.Svc.SetPreview(r.Context(), sessionID(r), ""); err != nil {
			envelope.WriteError(w, r, err)
			return
		}
	}
	envelope.WriteJSON(w, http.StatusOK, previewServerStatusResponse(status))
}

func (c *SessionsController) authorizePreviewServer(w http.ResponseWriter, r *http.Request) bool {
	id := sessionID(r)
	sess, err := c.Svc.Get(r.Context(), id)
	if err != nil {
		envelope.WriteError(w, r, err)
		return false
	}
	if sess.IsTerminated {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "SESSION_TERMINATED", "Session is terminated", nil)
		return false
	}
	if c.Capabilities.Valid(
		id,
		strings.TrimSpace(r.Header.Get(browserCapabilityHeader)),
		sess.Metadata.BrowserCapabilityVerifier,
	) {
		return true
	}
	if c.ShellPreviewCapabilities != nil {
		valid, err := c.ShellPreviewCapabilities.ValidPreviewCapability(
			r.Context(), id, strings.TrimSpace(r.Header.Get("X-AO-Preview-Capability")),
		)
		if err != nil {
			envelope.WriteError(w, r, err)
			return false
		}
		if valid {
			return true
		}
	}
	envelope.WriteAPIError(
		w,
		r,
		http.StatusForbidden,
		"forbidden",
		"PREVIEW_CAPABILITY_INVALID",
		"Preview capability is invalid",
		nil,
	)
	return false
}

func previewServerStatusResponse(status previewserver.Status) PreviewServerStatusResponse {
	logs := status.Logs
	if logs == nil {
		logs = []string{}
	}
	return PreviewServerStatusResponse{
		SessionID:     status.SessionID,
		State:         string(status.State),
		Configuration: status.Configuration,
		TargetKind:    string(status.TargetKind),
		URL:           status.URL,
		Port:          status.Port,
		StartedAt:     status.StartedAt,
		Error:         status.Error,
		Logs:          logs,
	}
}

func writePreviewServerError(w http.ResponseWriter, r *http.Request, err error) {
	var serviceErr previewserver.Error
	if !errors.As(err, &serviceErr) {
		envelope.WriteError(w, r, err)
		return
	}
	status := http.StatusUnprocessableEntity
	typeName := "unprocessable"
	switch serviceErr.Code {
	case "PREVIEW_CONFIG_NOT_FOUND", "PREVIEW_CONFIGURATION_NOT_FOUND":
		status = http.StatusNotFound
		typeName = "not_found"
	case "PREVIEW_CONFIGURATION_REQUIRED":
		status = http.StatusBadRequest
		typeName = "bad_request"
	case "PREVIEW_NOT_READY":
		status = http.StatusGatewayTimeout
		typeName = "timeout"
	case "PREVIEW_START_CANCELED":
		status = http.StatusRequestTimeout
		typeName = "timeout"
	case "PREVIEW_START_FAILED", "PREVIEW_EXITED", "PREVIEW_STOP_FAILED":
		status = http.StatusInternalServerError
		typeName = "internal_error"
	}
	envelope.WriteAPIError(w, r, status, typeName, serviceErr.Code, serviceErr.Message, nil)
}

func (c *SessionsController) listPRs(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/sessions/{sessionId}/pr")
		return
	}
	listing, err := c.Svc.ListPRListing(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	linked := make([]SessionPRReference, len(listing.Linked))
	for i, ref := range listing.Linked {
		linked[i] = SessionPRReference{URL: ref.URL, Provider: ref.Provider, Host: ref.Host, Repo: ref.Repository, Number: ref.Number}
	}
	envelope.WriteJSON(w, http.StatusOK, ListSessionPRsResponse{SessionID: sessionID(r), PRs: sessionPRSummaries(listing.Tracked), LinkedPRs: linked})
}

func (c *SessionsController) claimPR(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/pr/claim")
		return
	}
	var in ClaimPRRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if strings.TrimSpace(in.PR) == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "PR_REQUIRED", "pr is required", nil)
		return
	}
	allowTakeover := true
	if in.AllowTakeover != nil {
		allowTakeover = *in.AllowTakeover
	}
	res, err := c.Svc.ClaimPR(r.Context(), sessionID(r), in.PR, sessionsvc.ClaimPROptions{AllowTakeover: allowTakeover})
	if err != nil {
		writeSessionPRError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ClaimPRResponse{OK: true, SessionID: sessionID(r), PRs: sessionPRFacts(res.PRs), BranchChanged: res.BranchChanged, TakenOverFrom: nonNilSessionIDs(res.TakenOverFrom)})
}

// blockerSetter is the SessionService capability behind setBlockers.
type blockerSetter interface {
	SetBlockers(ctx context.Context, id domain.SessionID, prs, sessions []string) ([]domain.PRBlockLink, error)
}

// setBlockers replaces the PRs and sessions a session waits on.
func (c *SessionsController) setBlockers(w http.ResponseWriter, r *http.Request) {
	setter, ok := c.Svc.(blockerSetter)
	if !ok {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/sessions/{sessionId}/blockers")
		return
	}
	var in SetBlockersRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	blockers, err := setter.SetBlockers(r.Context(), sessionID(r), in.PRs, in.Sessions)
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "SESSION_BLOCKERS_FAILED", "Unable to set the session's blockers")
		return
	}
	if blockers == nil {
		blockers = []domain.PRBlockLink{}
	}
	envelope.WriteJSON(w, http.StatusOK, SetBlockersResponse{SessionID: sessionID(r), Blockers: blockers})
}

func (c *SessionsController) listPRSubscriptions(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(sessionPRSubscriptionService)
	if !ok {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/sessions/{sessionId}/pr/subscriptions")
		return
	}
	all := r.URL.Query().Get("all") == "true"
	subs, err := svc.ListPRSubscriptions(r.Context(), sessionID(r), all)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := make([]PRSubscriptionDTO, len(subs))
	for i, sub := range subs {
		out[i] = prSubscriptionDTO(sub)
	}
	envelope.WriteJSON(w, http.StatusOK, ListPRSubscriptionsResponse{Subscriptions: out})
}

func (c *SessionsController) createPRSubscription(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(sessionPRSubscriptionService)
	if !ok {
		apispec.NotImplemented(w, r, http.MethodPost, "/api/v1/sessions/{sessionId}/pr/subscriptions")
		return
	}
	var in CreatePRSubscriptionRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	events := make([]domain.PRSubscriptionEvent, len(in.Events))
	for i, e := range in.Events {
		events[i] = domain.PRSubscriptionEvent(e)
	}
	res, err := svc.CreatePRSubscription(r.Context(), sessionID(r), sessionsvc.CreatePRSubscriptionInput{
		PR:      in.PR,
		Events:  events,
		Note:    in.Note,
		HeadSHA: in.HeadSHA,
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if refresh, ok := c.PRRefresh.(interface{ RequestReviewRefresh(string) }); ok {
		refresh.RequestReviewRefresh(res.Subscription.PRURL)
	}
	envelope.WriteJSON(w, http.StatusCreated, CreatePRSubscriptionResponse{
		Subscription: prSubscriptionDTO(res.Subscription),
		CurrentState: PRSubscriptionCurrentState{
			CI:           string(res.CurrentCI),
			Review:       string(res.CurrentReview),
			Mergeability: string(res.CurrentMergeability),
			HeadSHA:      res.CurrentHeadSHA,
		},
		Next: "Subscription active. If you are waiting, report --waiting when required and end your turn. Orchestrator will wake you when the event occurs.",
	})
}

func (c *SessionsController) cancelPRSubscription(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(sessionPRSubscriptionService)
	if !ok {
		apispec.NotImplemented(w, r, http.MethodDelete, "/api/v1/sessions/{sessionId}/pr/subscriptions/{subscriptionId}")
		return
	}
	sub, err := svc.CancelPRSubscription(r.Context(), sessionID(r), chi.URLParam(r, "subscriptionId"))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, CancelPRSubscriptionResponse{Subscription: prSubscriptionDTO(sub)})
}

func prSubscriptionDTO(sub domain.PRSubscription) PRSubscriptionDTO {
	events := make([]string, len(sub.Events))
	for i, e := range sub.Events {
		events[i] = string(e)
	}
	out := PRSubscriptionDTO{
		ID:           sub.ID,
		SessionID:    sub.SessionID,
		PRURL:        sub.PRURL,
		PRNumber:     sub.PRNumber,
		Events:       events,
		Note:         sub.Note,
		HeadSHA:      sub.HeadSHA,
		Status:       string(sub.Status),
		FiredEvent:   string(sub.FiredEvent),
		FiredSummary: sub.FiredSummary,
		CreatedAt:    sub.CreatedAt,
	}
	if !sub.ClosedAt.IsZero() {
		closed := sub.ClosedAt
		out.ClosedAt = &closed
	}
	return out
}

func (c *SessionsController) rename(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/sessions/{sessionId}")
		return
	}
	var in RenameSessionRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "DISPLAY_NAME_REQUIRED", "displayName is required", nil)
		return
	}
	if utf8.RuneCountInString(displayName) > maxDisplayNameLen {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "DISPLAY_NAME_TOO_LONG", fmt.Sprintf("displayName must be %d characters or fewer", maxDisplayNameLen), nil)
		return
	}
	if err := c.Svc.Rename(r.Context(), sessionID(r), displayName); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, RenameSessionResponse{OK: true, SessionID: sessionID(r), DisplayName: displayName})
}

func (c *SessionsController) setMergePolicy(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/sessions/{sessionId}/merge-policy")
		return
	}
	var in SetSessionMergePolicyRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	sess, err := c.Svc.SetTerminateOnPRMerge(r.Context(), sessionID(r), in.TerminateOnPRMerge)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SetSessionMergePolicyResponse{
		OK:                 true,
		SessionID:          sessionID(r),
		TerminateOnPRMerge: in.TerminateOnPRMerge,
		Session:            sessionView(r, c.HostID, sess),
	})
}

func (c *SessionsController) setAutoInjectReviewPolicy(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/sessions/{sessionId}/auto-inject-review")
		return
	}
	var in SetSessionAutoInjectReviewRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	sess, err := c.Svc.SetAutoInjectReview(r.Context(), sessionID(r), in.AutoInjectReview)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SetSessionAutoInjectReviewResponse{
		OK:               true,
		SessionID:        sessionID(r),
		AutoInjectReview: in.AutoInjectReview,
		Session:          sessionView(r, c.HostID, sess),
	})
}

func (c *SessionsController) setAutoInjectCIPolicy(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/sessions/{sessionId}/auto-inject-ci")
		return
	}
	// Decode through a pointer so an omitted required field remains distinct
	// from the valid explicit value {"autoInjectCI":false}. The public request
	// DTO stays non-pointer so the generated OpenAPI schema remains a required,
	// non-nullable boolean.
	var in struct {
		AutoInjectCI *bool `json:"autoInjectCI"`
	}
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if in.AutoInjectCI == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "AUTO_INJECT_CI_REQUIRED", "autoInjectCI is required", nil)
		return
	}
	autoInjectCI := *in.AutoInjectCI
	sess, err := c.Svc.SetAutoInjectCI(r.Context(), sessionID(r), autoInjectCI)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SetSessionAutoInjectCIResponse{
		OK:           true,
		SessionID:    sessionID(r),
		AutoInjectCI: autoInjectCI,
		Session:      sessionView(r, c.HostID, sess),
	})
}

func (c *SessionsController) setParent(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/sessions/{sessionId}/parent")
		return
	}
	// Decode through a pointer so an omitted field is an error, while an
	// explicit "" clears the link.
	var in struct {
		ParentSessionID *domain.SessionID `json:"parentSessionId"`
	}
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if in.ParentSessionID == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "PARENT_SESSION_ID_REQUIRED", "parentSessionId is required; send \"\" to clear it", nil)
		return
	}
	parent := domain.SessionID(strings.TrimSpace(string(*in.ParentSessionID)))
	if parentOutOfReach(r.Context(), parent, c.Svc.GetRecord) {
		envelope.WriteError(w, r, apierr.NotFound("PARENT_SESSION_NOT_FOUND", "Unknown parent session"))
		return
	}
	sess, err := c.Svc.SetParent(r.Context(), sessionID(r), parent)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: sessionView(r, c.HostID, sess)})
}

// parentOutOfReach reports whether a caller with a grant names a parent in a
// project the grant does not reach. The access gate checked only the session
// in the path, so the parent is checked here, before SetParent's own checks
// could tell a missing session from an orchestrator or a session elsewhere.
// An unknown parent answers the same, so the refusal reveals nothing about
// sessions out of reach. Clearing the parent, and callers without a grant,
// are never refused here.
func parentOutOfReach(ctx context.Context, parent domain.SessionID, record func(context.Context, domain.SessionID) (domain.SessionRecord, error)) bool {
	grant := access.CallerFrom(ctx).Grant
	if grant == nil || parent == "" {
		return false
	}
	action, _ := access.ActionByID("session.set-parent")
	rec, err := record(ctx, parent)
	return err != nil || grant.Check(action, string(rec.ProjectID), true) != nil
}

func (c *SessionsController) setAutoFix(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PATCH", "/api/v1/sessions/{sessionId}/auto-fix")
		return
	}
	var in SetSessionAutoFixRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if in.AutoInjectCI == nil && in.AutoInjectReview == nil && in.AutoInjectConflicts == nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "AUTO_FIX_REQUIRED", "At least one of autoInjectCI, autoInjectReview and autoInjectConflicts is required", nil)
		return
	}
	sess, err := c.Svc.SetAutoFix(r.Context(), sessionID(r), domain.AutoFixSwitches{CI: in.AutoInjectCI, Review: in.AutoInjectReview, Conflicts: in.AutoInjectConflicts})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SetSessionAutoFixResponse{OK: true, SessionID: sessionID(r), Session: sessionView(r, c.HostID, sess)})
}

func (c *SessionsController) setReviewer(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/sessions/{sessionId}/reviewer")
		return
	}
	var in SetSessionReviewerRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	sess, err := c.Svc.SetReviewerHarness(r.Context(), sessionID(r), in.Harness, in.AgentConfig)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: sessionView(r, c.HostID, sess)})
}

func (c *SessionsController) setAutoReview(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/sessions/{sessionId}/auto-review")
		return
	}
	var in SetSessionAutoReviewRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if !in.enabledPresent {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "AUTO_REVIEW_ENABLED_REQUIRED", "enabled is required", nil)
		return
	}
	sess, err := c.Svc.SetAutoReview(r.Context(), sessionID(r), in.Enabled)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: sessionView(r, c.HostID, sess)})
}

func (c *SessionsController) restore(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/restore")
		return
	}
	var in RestoreSessionRequest
	if !decodeOptionalJSON(w, r, &in) {
		return
	}
	picks := sessionsvc.RestoreSettings{
		Model:  strings.TrimSpace(domain.SanitizeControlChars(in.Model)),
		Effort: strings.TrimSpace(domain.SanitizeControlChars(in.Effort)),
	}
	// An oversized pick is refused, not dropped: dropping it would restore on the saved model.
	if capActivityMeta(picks.Model) != picks.Model || capActivityMeta(picks.Effort) != picks.Effort {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "RESTORE_PICK_TOO_LONG", "model and effort must be at most 256 bytes", nil)
		return
	}
	out, err := c.Svc.RestoreWithSettings(r.Context(), sessionID(r), picks)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, RestoreSessionResponse{OK: true, SessionID: sessionID(r), RestoreMode: out.Mode, Session: sessionView(r, c.HostID, out.Session)})
}

func (c *SessionsController) pin(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/pin")
		return
	}
	sess, err := c.Svc.Pin(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: sessionView(r, c.HostID, sess)})
}

func (c *SessionsController) markRead(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil || c.ReadStates == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/read")
		return
	}
	var in MarkSessionReadRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if !in.valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "READ_CHANGE_REQUIRED", "set exactly one of upTo or unread", nil)
		return
	}
	sess, err := c.Svc.Get(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if in.Unread {
		err = c.ReadStates.MarkSessionUnread(r.Context(), sess.ID)
	} else {
		err = c.ReadStates.MarkSessionRead(r.Context(), sess.ID, *in.UpTo)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	views, err := c.withReadStates(r, []SessionView{sessionView(r, c.HostID, sess)})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: views[0]})
}

func (c *SessionsController) unpin(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/sessions/{sessionId}/pin")
		return
	}
	sess, err := c.Svc.Unpin(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: sessionView(r, c.HostID, sess)})
}

func (c *SessionsController) resumeAgent(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/resume-agent")
		return
	}
	out, err := c.Svc.ResumeAgent(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ResumeAgentResponse{
		OK:         true,
		SessionID:  sessionID(r),
		ResumeMode: out.Mode,
		Session:    sessionView(r, c.HostID, out.Session),
	})
}

func (c *SessionsController) exitAgent(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/exit-agent")
		return
	}
	out, err := c.Svc.ExitAgent(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, ExitAgentResponse{
		OK:        true,
		SessionID: sessionID(r),
		Session:   sessionView(r, c.HostID, out.Session),
	})
}

func (c *SessionsController) kill(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/kill")
		return
	}
	var in KillSessionRequest
	if err := decodeJSON(r, &in); err != nil && !errors.Is(err, io.EOF) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	ctx := sessionsvc.WithActionCaller(r.Context(), in.CallerSessionID)
	// The children choice is checked first and applied only once the session
	// itself is archived, so a refused archive changes none of the sessions it
	// started.
	if err := sessionsvc.CheckArchiveChildren(in.Children); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	result, err := c.Svc.RequestKill(ctx, sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	// As with the artifacts below, the session is already archived, so a
	// failure here must not fail the request. The response names it instead, so
	// the caller can say which of the sessions it started were left as they were.
	childrenError := ""
	if err := c.Svc.SettleChildrenForArchive(ctx, sessionID(r), in.Children); err != nil {
		slog.WarnContext(r.Context(), "settle the sessions an archived session started", "session", sessionID(r), "children", in.Children, "err", err)
		childrenError = err.Error()
	}
	// The session is already archived here, so a failed delete must not fail
	// the request: the caller would roll back an archive that happened. The
	// response reports it instead and the files stay on disk.
	ids := make(map[string]domain.CountedArtifact, len(in.DeleteArtifactFiles))
	conflictingIDs := false
	for _, file := range in.DeleteArtifactFiles {
		ref := domain.CountedArtifact{ID: file.ID, DeleteToken: file.DeleteToken}
		if id, seen := ids[file.Path]; seen && id != ref {
			conflictingIDs = true
		}
		ids[file.Path] = ref
	}
	artifactsDeleted := false
	var kept []string
	if conflictingIDs {
		slog.WarnContext(r.Context(), "skip deleting session artifacts after archive: a file has conflicting references", "session", sessionID(r))
	} else if in.DeleteArtifacts || len(ids) > 0 {
		if kept, err = c.Svc.DeleteArtifacts(r.Context(), sessionID(r), ids); err != nil {
			slog.WarnContext(r.Context(), "delete session artifacts after archive", "session", sessionID(r), "err", err)
		} else {
			artifactsDeleted = true
		}
	}
	envelope.WriteJSON(w, http.StatusOK, KillSessionResponse{OK: true, SessionID: sessionID(r), Freed: result.Freed, CleanupPending: result.CleanupPending, ArtifactsDeleted: artifactsDeleted, KeptArtifactIDs: kept, ChildrenError: childrenError})
}

// rollback undoes a partially-completed spawn: if the session row is still in
// seed state (no workspace, no runtime handle yet), the row is deleted
// outright. If anything observable has landed it falls back to Kill so the
// runtime/workspace are torn down. Used by `ao spawn --claim-pr` to undo a
// session whose claim step failed, avoiding the orphan terminated row a
// plain Kill would leave behind.
func (c *SessionsController) rollback(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/rollback")
		return
	}
	out, err := c.Svc.RollbackSpawn(r.Context(), sessionID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, RollbackSessionResponse{OK: true, SessionID: sessionID(r), Deleted: out.Deleted, Killed: out.Killed})
}

// sessionDeleteService is optional so unrelated controller fakes keep
// implementing the stable SessionService surface.
type sessionDeleteService interface {
	Delete(ctx context.Context, id domain.SessionID, cleanup bool) error
}

// sessionKeepingDeleteService deletes a session but keeps its artifacts.
type sessionKeepingDeleteService interface {
	DeleteKeepingArtifacts(ctx context.Context, id domain.SessionID, cleanup bool) error
}

// deleteSession permanently removes a terminated session's record. The service
// refuses a live session, and one whose worktree is not cleaned up yet unless
// the caller asks it to clean it up first.
func (c *SessionsController) deleteSession(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(sessionDeleteService)
	if !ok {
		apispec.NotImplemented(w, r, http.MethodDelete, "/api/v1/sessions/{sessionId}")
		return
	}
	cleanup := r.URL.Query().Get("cleanup") == "true"
	var err error
	if r.URL.Query().Get("keepArtifacts") == "true" {
		keeping, ok := c.Svc.(sessionKeepingDeleteService)
		if !ok {
			apispec.NotImplemented(w, r, http.MethodDelete, "/api/v1/sessions/{sessionId}")
			return
		}
		err = keeping.DeleteKeepingArtifacts(r.Context(), sessionID(r), cleanup)
	} else {
		err = svc.Delete(r.Context(), sessionID(r), cleanup)
	}
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, DeleteSessionResponse{OK: true, SessionID: sessionID(r)})
}

func (c *SessionsController) cleanup(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/cleanup")
		return
	}
	out, err := c.Svc.Cleanup(r.Context(), domain.ProjectID(r.URL.Query().Get("project")))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	skipped := make([]CleanupSkippedSession, 0, len(out.Skipped))
	for _, skip := range out.Skipped {
		skipped = append(skipped, CleanupSkippedSession{SessionID: skip.SessionID, Code: string(skip.Code), Reason: skip.Reason})
	}
	envelope.WriteJSON(w, http.StatusOK, CleanupSessionsResponse{
		OK: true, Cleaned: out.Cleaned, AlreadyGone: out.AlreadyGone, Skipped: skipped,
	})
}

func (c *SessionsController) send(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/send")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxSendBodyBytes)
	var in SendSessionMessageRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if in.Message == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "MESSAGE_REQUIRED", "Message is required", nil)
		return
	}
	if len(in.Message) > maxMessageLen {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "MESSAGE_TOO_LONG", "Message is too long", nil)
		return
	}
	if text, token := relayed(r, in.Message); token {
		in.Message, in.SenderSessionID = text, ""
	}
	var attachment *ports.SpawnAttachment
	if in.Attachment != nil {
		decoded, attachErr := decodeAttachment(*in.Attachment, 0)
		if attachErr != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", attachErr.code, attachErr.message, nil)
			return
		}
		attachment = &decoded
	}
	images, release, ok := c.stageMessageFiles(w, r, in.ClientMessageID, attachment != nil, &in.Message)
	if !ok {
		return
	}
	if release != nil {
		defer release()
	}
	message := domain.SanitizeControlChars(in.Message)
	name := senderName(r, in.SenderName, in.SenderSessionID)
	host := senderHost(r, in.SenderHost, in.SenderSessionID)
	var err error
	var delivery ports.MessageDeliveryState
	if in.ClientMessageID != "" || in.UserAuthored || in.SenderSessionID != "" || name != "" || host.HostID != "" {
		// A message someone sends wakes a chat agent that is not running.
		options := ports.MessageDeliveryOptions{ClientMessageID: in.ClientMessageID, Content: images, AuthoredByUser: in.UserAuthored, SenderSessionID: in.SenderSessionID, SenderName: name, SenderHost: host, WakeIfExited: true}
		switch sender := c.Svc.(type) {
		case sessionMessageDeliveryStateSender:
			delivery, err = sender.SendWithDeliveryState(r.Context(), sessionID(r), message, attachment, options)
		case sessionMessageOptionsSender:
			err = sender.SendWithOptions(r.Context(), sessionID(r), message, attachment, options)
		default:
			apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/send")
			return
		}
	} else {
		err = c.Svc.Send(r.Context(), sessionID(r), message, attachment)
	}
	if errors.Is(err, chatsvc.ErrControllerHandoff) || errors.Is(err, sessionmanager.ErrInterfaceTransitionInProgress) {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "CHAT_INTERFACE_TRANSITION",
			"the session is switching agents or interfaces; send again after the handoff completes", nil)
		return
	}
	if errors.Is(err, ports.ErrChatConfigOptionInvalid) {
		// A setting the session cannot apply, such as a model its agent does not
		// offer: the caller can fix it, as the chat composer's send path says.
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation",
			"CHAT_CONFIG_OPTION_INVALID", err.Error(), nil)
		return
	}
	if errors.Is(err, ports.ErrChatRuntimeSettingUnsupported) {
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict",
			"CHAT_RUNTIME_SETTING_UNSUPPORTED", err.Error(), nil)
		return
	}
	if err != nil {
		writeAttachmentWriteError(w, r, err)
		return
	}
	if recorder, ok := c.Svc.(UserMessageRecorder); ok {
		recordUserMessage(r.Context(), recorder, sessionID(r), in.SenderSessionID, false)
	}
	response := SendSessionMessageResponse{OK: true, SessionID: sessionID(r), Message: message, Delivery: string(delivery)}
	if queued, ok := c.Svc.(interface {
		MessageQueued(context.Context, domain.SessionID) bool
	}); ok && (delivery == "" || delivery == ports.MessageDeliveryQueued) && queued.MessageQueued(r.Context(), sessionID(r)) {
		response.Status = MessageQueuedStatus
	}
	if rec, getErr := c.Svc.GetRecord(r.Context(), sessionID(r)); getErr == nil {
		response.URL = sessionLinkURL(c.HostID, rec.ProjectID, rec.ID)
	}
	envelope.WriteJSON(w, http.StatusOK, response)
}

func (c *SessionsController) delegateTask(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/orchestrators/delegate")
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxSpawnBodyBytes)
	var in DelegateTaskRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if !validClientRequestID(in.ClientRequestID) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_CLIENT_REQUEST_ID", "clientRequestId must be 1-128 visible characters", nil)
		return
	}
	if in.ProjectID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "PROJECT_ID_REQUIRED", "projectId is required", nil)
		return
	}
	if len(in.Brief) > maxPromptLen {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "TASK_TOO_LONG", "Task must be 100 KiB or fewer", nil)
		return
	}
	if text, token := relayed(r, in.Brief); token {
		in.Brief = text
	}
	if utf8.RuneCountInString(strings.TrimSpace(in.Model)) > maxModelLen {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "MODEL_TOO_LONG", "Model must be 256 characters or fewer", nil)
		return
	}
	if in.Mode != "" {
		mode, err := domain.ParseSessionMode(string(in.Mode))
		if err != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_SESSION_MODE", "mode must be chat or tui", nil)
			return
		}
		in.Mode = mode
	}
	if !in.ApprovalMode.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_APPROVAL_MODE", "approvalMode is invalid", nil)
		return
	}
	attachments, attachErr := decodeSpawnAttachments(in.Attachments)
	if attachErr != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", attachErr.code, attachErr.message, nil)
		return
	}
	requestHash := ""
	if in.ClientRequestID != "" {
		keyless := in
		keyless.ClientRequestID = ""
		keyless.TaskPreparation = ""
		keyless.Attachments = nil
		requestHash = clientRequestFingerprint("delegate", keyless, attachments)
	}

	out, err := c.Svc.DelegateTask(r.Context(), sessionsvc.DelegateTaskInput{
		ClientRequestID:   in.ClientRequestID,
		ClientRequestHash: requestHash,
		ProjectID:         in.ProjectID,
		Brief:             domain.SanitizeControlChars(in.Brief),
		BaseBranch:        strings.TrimSpace(in.BaseBranch),
		Branch:            domain.SanitizeControlChars(strings.TrimSpace(in.Branch)),
		RequestedAgent:    in.Agent,
		Model:             domain.SanitizeControlChars(strings.TrimSpace(in.Model)),
		Effort:            sanitizedOptionalString(in.Effort),
		ApprovalMode:      in.ApprovalMode,
		RequestedMode:     in.Mode,
		AccountID:         strings.TrimSpace(in.AccountID),
		Attachments:       attachments,
		TaskPreparation:   domain.TaskPreparationToken(strings.TrimSpace(in.TaskPreparation)),
		FastMode:          in.FastMode,
		AutoCompactWindow: in.AutoCompactWindow,
		Folder:            in.Folder,
	})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	resp := DelegateTaskResponse{OK: true, WorkerID: out.WorkerID, OrchestratorID: out.OrchestratorID}
	if out.Session != nil {
		view := sessionView(r, c.HostID, *out.Session)
		resp.Session = &view
	}
	envelope.WriteJSON(w, http.StatusAccepted, resp)
}

func validClientRequestID(id string) bool {
	return id == "" || len(id) <= maxIdempotencyKey && strings.TrimSpace(id) == id && strings.IndexFunc(id, unicode.IsControl) < 0
}

func clientRequestFingerprint(route string, request any, attachments []ports.SpawnAttachment) string {
	h := sha256.New()
	_ = json.NewEncoder(h).Encode(struct {
		Route   string
		Request any
	}{route, request})
	for _, attachment := range attachments {
		_, _ = fmt.Fprintf(h, "%d:%s:%d:", len(attachment.Ext), attachment.Ext, len(attachment.Data))
		_, _ = h.Write(attachment.Data)
		// An upload is named, not hashed: its id is unique to its bytes, and a
		// retry of the same request names the same upload.
		if attachment.Fingerprint != "" {
			_, _ = fmt.Fprintf(h, "file:%s:", attachment.Fingerprint)
		} else if attachment.Upload != "" {
			_, _ = fmt.Fprintf(h, "upload:%d:%s:", len(attachment.Upload), attachment.Upload)
		}
	}
	return "v1:" + hex.EncodeToString(h.Sum(nil))
}

func (c *SessionsController) prepareTask(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/projects/{id}/tasks/prepare")
		return
	}
	token, err := c.Svc.PrepareTask(r.Context(), projectID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusAccepted, PrepareTaskResponse{OK: true, TaskPreparation: token})
}

// setTaskAgent answers before the agent has started: the send does not depend on it.
func (c *SessionsController) setTaskAgent(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "PUT", "/api/v1/task-preparations/{token}/agent")
		return
	}
	var in SetTaskAgentRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if !in.ApprovalMode.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_APPROVAL_MODE", "approvalMode is invalid", nil)
		return
	}
	c.Svc.SetTaskAgent(r.Context(), chi.URLParam(r, "token"), &sessionsvc.DelegateTaskInput{
		RequestedAgent:    in.Agent,
		Model:             domain.SanitizeControlChars(strings.TrimSpace(in.Model)),
		Effort:            sanitizedOptionalString(in.Effort),
		ApprovalMode:      in.ApprovalMode,
		RequestedMode:     in.Mode,
		AccountID:         strings.TrimSpace(in.AccountID),
		FastMode:          in.FastMode,
		AutoCompactWindow: in.AutoCompactWindow,
	})
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionsController) stopTaskAgent(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/task-preparations/{token}/agent")
		return
	}
	c.Svc.SetTaskAgent(r.Context(), chi.URLParam(r, "token"), nil)
	w.WriteHeader(http.StatusNoContent)
}

func (c *SessionsController) cancelTaskPreparation(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "DELETE", "/api/v1/task-preparations/{token}")
		return
	}
	if err := c.Svc.CancelTaskPreparation(r.Context(), chi.URLParam(r, "token")); err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func sanitizedOptionalString(value *string) *string {
	if value == nil {
		return nil
	}
	sanitized := domain.SanitizeControlChars(strings.TrimSpace(*value))
	return &sanitized
}

// activity records an agent activity-state signal reported by an agent hook
// (via `ao hooks <agent> <event>`). It funnels through the single
// lifecycle.Manager so the reaper and hooks never race on the session's
// activity/termination columns.
func (c *SessionsController) activity(w http.ResponseWriter, r *http.Request) {
	if c.Activity == nil && c.Usage == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/activity")
		return
	}
	var in SetActivityRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	state := domain.ActivityState(in.State)
	if state != "" {
		switch state {
		case domain.ActivityActive, domain.ActivityIdle, domain.ActivityWaitingInput, domain.ActivityBlocked, domain.ActivityExited:
		default:
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_ACTIVITY_STATE", "Unknown activity state", nil)
			return
		}
	}
	agentSessionID := capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.AgentSessionID)))
	checkpointOrigin := domain.ConversationCheckpointOrigin(strings.TrimSpace(string(in.ConversationCheckpointOrigin)))
	if !checkpointOrigin.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_CONVERSATION_CHECKPOINT_ORIGIN", "Conversation checkpoint origin must be human or coordination", nil)
		return
	}
	if state == "" && agentSessionID == "" && in.Usage == nil && in.SubagentID == "" && !in.PRMayHaveChanged {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "ACTIVITY_OR_SESSION_ID_REQUIRED", "Activity state, agent session ID, or subagent ID is required", nil)
		return
	}
	// The correlation fields ride the same lenient decode: absent on old CLIs.
	// They are externally-supplied strings headed for logs and in-memory maps,
	// so sanitize control chars and cap their length (a truncated id could
	// never match its pre/post counterpart, so overlong values are dropped by
	// the CLI; the cap here is defense against non-AO callers).
	sig := ports.ActivitySignal{
		Timestamp:                    in.ObservedAt,
		Valid:                        state != "",
		State:                        state,
		Event:                        capActivityMeta(domain.SanitizeControlChars(in.Event)),
		ToolName:                     capActivityMeta(domain.SanitizeControlChars(in.ToolName)),
		ToolUseID:                    capActivityMeta(domain.SanitizeControlChars(in.ToolUseID)),
		SubagentID:                   capActivityMeta(domain.SanitizeControlChars(in.SubagentID)),
		AgentSessionID:               agentSessionID,
		LatestUserPrompt:             capActivityText(domain.SanitizeControlChars(strings.TrimSpace(in.LatestUserPrompt)), 16<<10),
		LatestAssistantUpdate:        capActivityText(domain.SanitizeControlChars(strings.TrimSpace(in.LatestAssistantUpdate)), 16<<10),
		FinalAssistantMessage:        capActivityText(domain.SanitizeControlChars(strings.TrimSpace(in.FinalAssistantMessage)), 16<<10),
		TurnUserRequest:              capActivityText(domain.SanitizeControlChars(strings.TrimSpace(in.TurnUserRequest)), 16<<10),
		ExpectedHarness:              domain.AgentHarness(capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.Harness)))),
		ConversationCheckpointOrigin: checkpointOrigin,
		CoordinationID:               capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.CoordinationID))),
		ProviderTurnID:               capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.ProviderTurnID))),
		SubmissionID:                 capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.SubmissionID))),
		TranscriptPath:               capActivityText(domain.SanitizeControlChars(strings.TrimSpace(in.TranscriptPath)), 4096),
		LaunchID:                     capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.LaunchID))),
		NativeEntrypoint:             capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.Entrypoint))),
		ProcessID:                    max(in.ProcessID, 0),
	}
	if in.RunningSubagentIDs != nil && len(*in.RunningSubagentIDs) <= 128 {
		running := make([]string, 0, len(*in.RunningSubagentIDs))
		for _, id := range *in.RunningSubagentIDs {
			clean := capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(id)))
			if clean == "" {
				running = nil
				break
			}
			running = append(running, clean)
		}
		if running != nil {
			sig.RunningSubagentIDs = &running
		}
	}
	if sig.Event == "stop" && sig.SubagentID == "" && sig.FinalAssistantMessage == "" {
		sig.FinalAssistantMessage = c.terminalTurnReply(r.Context(), sessionID(r), sig.ExpectedHarness, sig.AgentSessionID)
	}
	var activityErr error
	if c.Activity != nil && (sig.Valid || sig.AgentSessionID != "" || sig.SubagentID != "") {
		activityErr = c.Activity.ApplyActivitySignal(r.Context(), sessionID(r), sig)
		if err := activityErr; err != nil && !errors.Is(err, ports.ErrActivityProjectionContention) {
			if errors.Is(err, ports.ErrSessionNotFound) {
				envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "SESSION_NOT_FOUND", "Unknown session", nil)
				return
			}
			envelope.WriteError(w, r, err)
			return
		}
	}
	if c.Usage != nil {
		usageSignal := usagesvc.HookSignal{
			Event:           sig.Event,
			LaunchID:        sig.LaunchID,
			NativeSessionID: agentSessionID,
		}
		if in.Usage != nil {
			usageSignal.Harness = domain.AgentHarness(capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(string(in.Usage.Harness)))))
			usageSignal.ProviderHint = capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.Usage.ProviderID)))
			usageSignal.TranscriptPath = capUsagePath(domain.SanitizeControlChars(strings.TrimSpace(in.Usage.TranscriptPath)))
			usageSignal.ModelID = capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.Usage.ModelID)))
			usageSignal.SubagentID = capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.Usage.SubagentID)))
			usageSignal.SubagentTranscriptPath = capUsagePath(domain.SanitizeControlChars(strings.TrimSpace(in.Usage.SubagentTranscriptPath)))
		}
		if err := c.Usage.RecordHook(r.Context(), sessionID(r), usageSignal); err != nil {
			if errors.Is(err, usagesvc.ErrUsageSessionNotFound) {
				envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "SESSION_NOT_FOUND", "Unknown session", nil)
				return
			}
			slog.Default().Warn(
				"usage hook processing failed",
				"session", sessionID(r),
				"event", sig.Event,
				"err", err,
			)
		}
	}
	if activityErr != nil {
		// The projection never committed, so the hook can retry the same payload.
		// Usage observation is independent and must still run on contention.
		w.Header().Set("Retry-After", "1")
		envelope.WriteAPIError(w, r, http.StatusServiceUnavailable, "unavailable", "ACTIVITY_PROJECTION_BUSY", "Concurrent session updates prevented this activity signal from committing; retry the hook", nil)
		return
	}
	if in.PRMayHaveChanged && c.PRRefresh != nil {
		c.PRRefresh.RequestSessionRefresh(sessionID(r))
	}
	if urls := createdPRURLs(in.CreatedPRs); len(urls) > 0 && c.CreatedPRs != nil {
		c.CreatedPRs.ClaimCreatedPRs(sessionID(r), urls)
	}
	envelope.WriteJSON(w, http.StatusOK, SetActivityResponse{OK: true, SessionID: sessionID(r), State: in.State})
}

// maxCreatedPRs and maxCreatedPRURLLen bound the created pull requests one
// hook may report. The session service validates each URL when it claims.
const (
	maxCreatedPRs      = 16
	maxCreatedPRURLLen = 2048
)

func createdPRURLs(reported []string) []string {
	var urls []string
	for _, raw := range reported {
		prURL := strings.TrimSpace(raw)
		if prURL == "" || len(prURL) > maxCreatedPRURLLen || len(urls) == maxCreatedPRs {
			continue
		}
		urls = append(urls, prURL)
	}
	return urls
}

// codewhaleActivity translates Codewhale's v0.10 lifecycle outbox webhook into
// AO's provider-neutral activity signal. The launch id lives in the callback
// URL because Codewhale's event envelope has no supervisor-generation field.
func (c *SessionsController) codewhaleActivity(w http.ResponseWriter, r *http.Request) {
	if c.Activity == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/sessions/{sessionId}/activity/codewhale")
		return
	}
	launchID := capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(r.URL.Query().Get("launchId"))))
	if launchID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "LAUNCH_ID_REQUIRED", "Codewhale lifecycle callbacks require a launchId", nil)
		return
	}
	var in CodewhaleLifecycleWebhookRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if in.Event.SchemaVersion != 1 {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "UNSUPPORTED_CODEWHALE_LIFECYCLE_SCHEMA", "Unsupported Codewhale lifecycle schema", nil)
		return
	}

	hookThreadID := capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.Event.ThreadID)))
	if hookThreadID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "CODEWHALE_THREAD_ID_REQUIRED", "Codewhale lifecycle callbacks require a thread_id", nil)
		return
	}
	signal := ports.ActivitySignal{
		Timestamp:      in.Event.Timestamp,
		Event:          capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.Event.Event))),
		ProviderTurnID: capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(in.Event.TurnID))),
		LaunchID:       launchID,
	}
	if signal.Timestamp.IsZero() {
		signal.Timestamp = in.At
	}
	switch strings.TrimSpace(in.Event.Kind) {
	case "session.started":
		signal.Event = "session-start"
	case "turn.started":
		signal.Valid = true
		signal.State = domain.ActivityActive
		signal.Event = "user-prompt-submit"
	case "turn.completed", "turn.failed", "turn.interrupted", "turn.stalled":
		signal.Valid = true
		signal.State = domain.ActivityWaitingInput
		signal.Event = "stop"
	case "session.ended":
		signal.Valid = true
		signal.State = domain.ActivityExited
		signal.Event = "session-end"
	case "subagent.spawned", "subagent.completed":
		// Provider-internal subagents remain opaque activity inside this AO
		// session until AO has a provider-neutral nested-session model.
		envelope.WriteJSON(w, http.StatusOK, SetActivityResponse{OK: true, SessionID: sessionID(r)})
		return
	default:
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "UNKNOWN_CODEWHALE_LIFECYCLE_EVENT", "Unknown Codewhale lifecycle event", nil)
		return
	}
	// Codewhale's thread_id is a per-process HookExecutor id (sess_*), not the
	// durable UUID accepted by --resume. Terminal turn/session events run after
	// Codewhale saves the conversation, so resolve that UUID from the launch's
	// isolated Runtime store before lifecycle persists a native resume handle.
	if c.NativeSessions != nil && (signal.Event == "stop" || signal.Event == "session-end") {
		nativeID, ok, err := c.NativeSessions.ResolveNativeSessionID(r.Context(), ports.NativeSessionResolveConfig{
			DataDir:   c.DataDir,
			SessionID: sessionID(r),
			LaunchID:  launchID,
		})
		if err != nil {
			envelope.WriteError(w, r, err)
			return
		}
		if ok {
			signal.AgentSessionID = capActivityMeta(domain.SanitizeControlChars(strings.TrimSpace(nativeID)))
		}
	}
	if err := c.Activity.ApplyActivitySignal(r.Context(), sessionID(r), signal); err != nil {
		if errors.Is(err, ports.ErrActivityProjectionContention) {
			w.Header().Set("Retry-After", "1")
			envelope.WriteAPIError(w, r, http.StatusServiceUnavailable, "unavailable", "ACTIVITY_PROJECTION_BUSY", "Concurrent session updates prevented this activity signal from committing", nil)
			return
		}
		if errors.Is(err, ports.ErrSessionNotFound) {
			envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "SESSION_NOT_FOUND", "Unknown session", nil)
			return
		}
		envelope.WriteError(w, r, err)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SetActivityResponse{OK: true, SessionID: sessionID(r), State: string(signal.State)})
}

// terminalTurnReply reads a main Stop's missing reply from the harness's
// native history, for adapters that keep it (ports.AgentTerminalReplyReader).
// The harness only selects the reader: the history it reads is located from
// AO's own data for this session, never from a hook-supplied path.
func (c *SessionsController) terminalTurnReply(ctx context.Context, id domain.SessionID, harness domain.AgentHarness, nativeID string) string {
	if c.TerminalReplies == nil || harness == "" || c.DataDir == "" {
		return ""
	}
	agent, ok := c.TerminalReplies.Agent(harness)
	if !ok {
		return ""
	}
	reader, ok := agent.(ports.AgentTerminalReplyReader)
	if !ok {
		return ""
	}
	reply := reader.TerminalTurnReply(ctx, ports.TerminalReplyConfig{DataDir: c.DataDir, SessionID: id, NativeSessionID: nativeID})
	return capActivityText(domain.SanitizeControlChars(strings.TrimSpace(reply)), 16<<10)
}

// capActivityMeta bounds an optional activity correlation string; overlong
// values are dropped, not truncated (see the comment at its call site).
func capActivityMeta(v string) string {
	const maxLen = 256
	if len(v) > maxLen {
		return ""
	}
	return v
}

func capUsagePath(v string) string {
	const maxLen = 4096
	if len(v) > maxLen {
		return ""
	}
	return v
}

func capActivityText(v string, maxLen int) string {
	if maxLen <= 0 || len(v) <= maxLen {
		return v
	}
	const marker = "\n[... truncated by AO ...]\n"
	budget := maxLen - len(marker)
	if budget <= 0 {
		return ""
	}
	head := budget / 2
	tail := budget - head
	return strings.ToValidUTF8(string([]byte(v)[:head])+marker+string([]byte(v)[len(v)-tail:]), "?")
}

// OrchestratorChatEnsurer makes sure a project's orchestrator runs in Chat.
// It is separate from SessionService so services that predate V2 need not
// implement it.
type OrchestratorChatEnsurer interface {
	EnsureChatOrchestrator(ctx context.Context, projectID domain.ProjectID, in sessionsvc.EnsureChatInput) (sessionsvc.EnsureChatResult, error)
}

// ensureChatOrchestrator starts or switches a project's orchestrator to Chat.
// It is idempotent: a second call while a switch runs joins it.
func (c *SessionsController) ensureChatOrchestrator(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(OrchestratorChatEnsurer)
	if c.Svc == nil || !ok {
		apispec.NotImplemented(w, r, "POST", "/api/v1/projects/{id}/orchestrator/ensure-chat")
		return
	}
	var in sessionsvc.EnsureChatInput
	if err := decodeJSON(r, &in); err != nil && !errors.Is(err, io.EOF) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	result, err := svc.EnsureChatOrchestrator(r.Context(), domain.ProjectID(chi.URLParam(r, "id")), in)
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "ORCHESTRATOR_ENSURE_CHAT_FAILED", "Unable to bring the orchestrator to Chat")
		return
	}
	envelope.WriteJSON(w, http.StatusOK, result)
}

func (c *SessionsController) spawnOrchestrator(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "POST", "/api/v1/orchestrators")
		return
	}
	var in SpawnOrchestratorRequest
	if err := decodeJSON(r, &in); err != nil {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_JSON", "Invalid JSON body", nil)
		return
	}
	if in.ProjectID == "" {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "PROJECT_ID_REQUIRED", "projectId is required", nil)
		return
	}
	if in.Mode != "" {
		if _, err := domain.ParseSessionMode(string(in.Mode)); err != nil {
			envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "SESSION_MODE_INVALID", err.Error(), nil)
			return
		}
	}
	if !in.ApprovalMode.Valid() {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_APPROVAL_MODE", "approvalMode is invalid", nil)
		return
	}
	sess, err := c.Svc.SpawnOrchestrator(r.Context(), in.ProjectID, in.Clean, in.Mode, in.ApprovalMode)
	if err != nil {
		envelope.WriteErrorWithCode(w, r, err, "ORCHESTRATOR_SPAWN_FAILED", "Unable to start orchestrator")
		return
	}
	envelope.WriteJSON(w, http.StatusCreated, SpawnOrchestratorResponse{
		Orchestrator: OrchestratorResponse{ID: sess.ID, ProjectID: sess.ProjectID},
	})
}

func (c *SessionsController) listOrchestrators(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/orchestrators")
		return
	}
	sessions, err := c.Svc.List(r.Context(), sessionsvc.ListFilter{OrchestratorOnly: true})
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	// The same latest line and read state as the sessions list: clients list orchestrators from here.
	views, err := c.withReadStates(r, c.withLatestMessages(r, sessionViews(r, c.HostID, sessions)))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	writeJSONWithETag(w, r, ListSessionsResponse{Sessions: views})
}

func (c *SessionsController) getOrchestrator(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil {
		apispec.NotImplemented(w, r, "GET", "/api/v1/orchestrators/{id}")
		return
	}
	sess, err := c.Svc.Get(r.Context(), orchestratorID(r))
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if sess.Kind != domain.KindOrchestrator {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "SESSION_NOT_FOUND", "Unknown session", nil)
		return
	}
	envelope.WriteJSON(w, http.StatusOK, SessionResponse{Session: sessionView(r, c.HostID, sess)})
}

func sessionID(r *http.Request) domain.SessionID {
	return domain.SessionID(chi.URLParam(r, "sessionId"))
}

func orchestratorID(r *http.Request) domain.SessionID {
	return domain.SessionID(chi.URLParam(r, "id"))
}

func parseSessionListFilter(r *http.Request) (sessionsvc.ListFilter, error) {
	q := r.URL.Query()
	// Bots are retired. Refuse their filter rather than ignore it, so an old
	// client asking for one bot's sessions never gets every session.
	if q.Has("botId") {
		return sessionsvc.ListFilter{}, errors.New("botId is no longer supported: Orchestrator V2 replaced standalone bots; filter by project instead")
	}
	filter := sessionsvc.ListFilter{
		ProjectID:       domain.ProjectID(q.Get("project")),
		ParentSessionID: domain.SessionID(q.Get("parentSessionId")),
	}
	if raw := q.Get("active"); raw != "" {
		active, err := strconv.ParseBool(raw)
		if err != nil {
			return sessionsvc.ListFilter{}, errors.New("active must be a boolean")
		}
		filter.Active = &active
	}
	if raw := q.Get("orchestratorOnly"); raw != "" {
		orchestratorOnly, err := strconv.ParseBool(raw)
		if err != nil {
			return sessionsvc.ListFilter{}, errors.New("orchestratorOnly must be a boolean")
		}
		filter.OrchestratorOnly = orchestratorOnly
	}
	if raw := q.Get("fresh"); raw != "" {
		fresh, err := strconv.ParseBool(raw)
		if err != nil {
			return sessionsvc.ListFilter{}, errors.New("fresh must be a boolean")
		}
		filter.Fresh = fresh
	}
	switch kind := domain.SessionKind(q.Get("kind")); kind {
	case "":
	case domain.KindWorker, domain.KindOrchestrator, domain.KindSubagent:
		filter.Kind = kind
	default:
		return sessionsvc.ListFilter{}, errors.New("kind must be worker, orchestrator or subagent")
	}
	if raw := q.Get("limit"); raw != "" {
		limit, err := strconv.Atoi(raw)
		if err != nil || limit < 1 || limit > sessionsvc.MaxListLimit {
			return sessionsvc.ListFilter{}, errors.Errorf("limit must be an integer from 1 to %d", sessionsvc.MaxListLimit)
		}
		filter.Limit = limit
	}
	switch state := domain.PRState(q.Get("prState")); state {
	case "":
	case domain.PRStateOpen, domain.PRStateDraft, domain.PRStateMerged, domain.PRStateClosed:
		filter.PRState = state
	default:
		return sessionsvc.ListFilter{}, errors.New("prState must be open, draft, merged or closed")
	}
	if filter.Cursor = q.Get("cursor"); filter.Cursor != "" && filter.Limit == 0 {
		return sessionsvc.ListFilter{}, errors.New("cursor requires limit")
	}
	return filter, nil
}

func writeSessionPRError(w http.ResponseWriter, r *http.Request, err error) {
	var claimed ports.PRClaimedByActiveSessionError
	switch {
	case errors.Is(err, sessionsvc.ErrInvalidPRRef):
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "bad_request", "INVALID_PR_REF", "PR reference must be a full PR/MR URL or a number resolved against the project origin or canonical repository. For a workspace child repository, pass its full PR/MR URL; a root without a remote cannot resolve numbers.", nil)
	case errors.Is(err, sessionsvc.ErrPRNotFound):
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PR_NOT_FOUND", "Unknown PR", nil)
	case errors.Is(err, sessionsvc.ErrPRNotOpen):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "PR_NOT_OPEN", "PR is not open", nil)
	case errors.As(err, &claimed):
		envelope.WriteAPIError(w, r, http.StatusConflict, "conflict", "PR_CLAIMED_BY_ACTIVE_SESSION", "PR is already claimed by active session "+string(claimed.Owner)+" (omit --no-takeover to steal)", map[string]any{"ownerSessionId": string(claimed.Owner)})
	case errors.Is(err, sessionsvc.ErrSessionNotClaimable):
		envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "unprocessable", "SESSION_NOT_CLAIMABLE", "Session cannot claim PRs", nil)
	case errors.Is(err, sessionsvc.ErrSessionNoWorkspace):
		envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "unprocessable", "SESSION_NO_WORKSPACE", "Session has no workspace", nil)
	case errors.Is(err, sessionsvc.ErrProjectMismatch):
		envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "unprocessable", "PR_PROJECT_MISMATCH", "PR repository must match the project origin, its explicit canonicalRepoURL, or a registered workspace child origin. For workspace projects, check the registered repositories with ao project get <project-id> --json and pass the child's full PR/MR URL. canonicalRepoURL requires a valid root origin and is not a child-repository allowlist. For single-repo forks, configure the upstream HTTPS repository URL with ao project set-config <project-id> --canonical-repo-url <url> (replaces config; preserve existing fields with --config-json). Git remotes alone do not grant trust.", nil)
	case errors.Is(err, sessionsvc.ErrSCMUnavailable):
		envelope.WriteAPIError(w, r, http.StatusServiceUnavailable, "unavailable", "SCM_UNAVAILABLE", "SCM unavailable", nil)
	default:
		envelope.WriteError(w, r, err)
	}
}

func discoverPreviewEntry(workspacePath string) (string, bool) {
	// Use DiscoverWebEntrypoint (index.html variants only), not DiscoverEntry
	// (which falls back to mostRecentPreviewable — the newest .md/.html in the
	// workspace). Bare `ao preview` (no args) hits this path, and agent
	// harnesses run that automatically on new sessions via the using-ao skill.
	// With the .md fallback, every new session in a Markdown-rich repo opened
	// its browser panel to an arbitrary repo doc (e.g. test/cli/README.md)
	// instead of staying empty. Mirrors the poller fix from PR #2860.
	// See issue #2859.
	entry, ok := previewutil.DiscoverWebEntrypoint(workspacePath)
	return entry.Path, ok
}

// resolveLocalPreview maps a workspace-local path (e.g. "index.html" or
// "./dist/index.html") to its preview/files proxy URL when the path resolves to
// a regular file inside the session workspace. It returns ok=false for anything
// that already looks like a URL (an http(s)/file scheme, or a host:port dev
// server) and for paths that do not point at a workspace file, so the caller
// keeps those targets verbatim. Explicit parent traversal is rejected by
// resolvePreviewTarget before this function is called.
func resolveLocalPreview(r *http.Request, id domain.SessionID, workspacePath, raw string) (string, bool, error) {
	if raw == "" || hasURLScheme(raw) {
		return "", false, nil
	}
	entry, ok := previewutil.EntryAtPath(workspacePath, raw)
	if !ok {
		return "", false, nil
	}
	resolved, err := previewFileURL(r, id, entry.Path)
	return resolved, true, err
}

func resolvePreviewTarget(r *http.Request, id domain.SessionID, workspacePath, artifactDir, raw string, requireWorkspaceFile bool) (string, error) {
	raw = strings.TrimSpace(raw)
	if filePath, isFileURL, err := previewFileURLPath(raw); isFileURL {
		if err != nil {
			return "", err
		}
		return absolutePreviewURL(r, id, workspacePath, artifactDir, filePath)
	}
	if isAbsolutePreviewPath(raw) {
		return absolutePreviewURL(r, id, workspacePath, artifactDir, raw)
	}
	if !hasURLScheme(raw) && containsParentPathSegment(raw) {
		return "", errPreviewFileOutsideWorkspace
	}
	if resolved, ok, err := resolveLocalPreview(r, id, workspacePath, raw); ok || err != nil {
		return resolved, err
	}
	if requireWorkspaceFile {
		return "", errPreviewFileNotFound
	}
	return raw, nil
}

func containsParentPathSegment(raw string) bool {
	raw = strings.ReplaceAll(raw, `\`, "/")
	for _, segment := range strings.Split(raw, "/") {
		if segment == ".." {
			return true
		}
	}
	return false
}

func isAbsolutePreviewPath(raw string) bool {
	return filepath.IsAbs(raw) || isWindowsAbsolutePath(raw)
}

func isWindowsAbsolutePath(raw string) bool {
	return len(raw) >= 3 && ((raw[0] >= 'a' && raw[0] <= 'z') || (raw[0] >= 'A' && raw[0] <= 'Z')) && raw[1] == ':' && (raw[2] == '\\' || raw[2] == '/')
}

func previewFileURLPath(raw string) (string, bool, error) {
	if len(raw) < len("file:") || !strings.EqualFold(raw[:len("file:")], "file:") {
		return "", false, nil
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return "", true, errPreviewFileNotFound
	}
	if parsed.Host != "" && !strings.EqualFold(parsed.Host, "localhost") {
		return "", true, errPreviewFileOutsideWorkspace
	}
	filePath := parsed.Path
	if len(filePath) > 1 && filePath[0] == '/' && isWindowsAbsolutePath(filePath[1:]) {
		filePath = filePath[1:]
	}
	filePath = filepath.FromSlash(filePath)
	if !isAbsolutePreviewPath(filePath) {
		return "", true, errPreviewFileNotFound
	}
	return filePath, true, nil
}

// absolutePreviewURL opens an absolute file path only when its fully resolved
// target is a file inside the fully resolved session workspace or session
// artifact directory. Each root keeps its own isolated preview origin.
func absolutePreviewURL(
	r *http.Request,
	id domain.SessionID,
	workspacePath,
	artifactDir,
	filePath string,
) (string, error) {
	fileAbs, err := filepath.Abs(filePath)
	if err != nil {
		return "", errPreviewFileNotFound
	}
	fileResolved, err := filepath.EvalSymlinks(fileAbs)
	if err != nil {
		return "", errPreviewFileNotFound
	}
	if root, rel, ok := resolvedRootRelative(workspacePath, fileResolved); ok {
		entry, found := previewutil.EntryAtPath(root, rel)
		if !found {
			return "", errPreviewFileNotFound
		}
		return previewFileURL(r, id, entry.Path)
	}
	// Deliverables live in the artifact directory, outside the workspace, and
	// agents open them by their absolute path.
	if root, rel, ok := resolvedRootRelative(artifactDir, fileResolved); ok {
		entry, found := previewutil.EntryAtPath(root, rel)
		if !found {
			return "", errPreviewFileNotFound
		}
		return previewutil.ArtifactFileURL("http://"+r.Host, id, entry.Path)
	}
	return "", errPreviewFileOutsideWorkspace
}

// resolvedRootRelative returns root with its symlinks resolved and target's
// slash path below it. It reports false for an empty or missing root and for a
// target that is root itself or outside it.
func resolvedRootRelative(root, target string) (string, string, bool) {
	if root == "" {
		return "", "", false
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", "", false
	}
	rootResolved, err := filepath.EvalSymlinks(rootAbs)
	if err != nil {
		return "", "", false
	}
	rel, err := filepath.Rel(rootResolved, target)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", "", false
	}
	return rootResolved, filepath.ToSlash(rel), true
}

func writePreviewResolveError(w http.ResponseWriter, r *http.Request, err error) {
	if errors.Is(err, errPreviewFileOutsideWorkspace) {
		envelope.WriteAPIError(w, r, http.StatusForbidden, "forbidden", "PREVIEW_FILE_OUTSIDE_WORKSPACE", "Preview files must stay inside the session workspace or artifact directory", nil)
		return
	}
	if errors.Is(err, errPreviewFileNotFound) {
		envelope.WriteAPIError(w, r, http.StatusNotFound, "not_found", "PREVIEW_FILE_NOT_FOUND", "Preview file not found", nil)
		return
	}
	if errors.Is(err, previewutil.ErrPreviewHostUnsupported) {
		envelope.WriteAPIError(w, r, http.StatusUnprocessableEntity, "unprocessable", "PREVIEW_SESSION_ID_UNSUPPORTED", "Session ID is too long for an isolated preview hostname", nil)
		return
	}
	envelope.WriteError(w, r, err)
}

// hasURLScheme reports whether raw begins with an RFC-3986 "scheme:" prefix
// (http:, https:, file:, or a host:port like localhost:5173). It mirrors the
// renderer's withDefaultScheme heuristic so the daemon and browser panel agree
// on what counts as a URL versus a workspace-relative path.
func hasURLScheme(raw string) bool {
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c == ':' {
			return i > 0
		}
		isSchemeChar := c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '+' || c == '.' || c == '-'
		if !isSchemeChar {
			return false
		}
	}
	return false
}

func previewFileURL(r *http.Request, id domain.SessionID, entry string) (string, error) {
	return previewutil.FileURL("http://"+r.Host, id, entry)
}

func sessionLinkURL(hostID string, projectID domain.ProjectID, id domain.SessionID) string {
	project := string(projectID)
	if project == "" {
		project = "__standalone__"
	}
	link := "https://orchestrator.inc/open/session/" + url.PathEscape(project) + "/" + url.PathEscape(string(id))
	if hostID != "" {
		link += "?host=" + url.QueryEscape(hostID)
	}
	return link
}

func sessionView(r *http.Request, hostID string, s domain.Session) SessionView {
	terminalGeneration := s.Metadata.RuntimeLaunchID
	view := SessionView{
		Session:            s,
		URL:                sessionLinkURL(hostID, s.ProjectID, s.ID),
		Branch:             s.Metadata.Branch,
		TerminalGeneration: terminalGeneration,
		StartedByUser:      s.StartedByUser,
		PreviewURL:         s.Metadata.PreviewURL,
		PreviewRevision:    s.Metadata.PreviewRevision,
		Model:              s.Metadata.Model,
		RoleAgent:          s.Metadata.RoleAgent,
		Effort:             s.Metadata.Effort,
		ModelPending: s.Harness == domain.HarnessMemcode && s.Mode == domain.SessionModeTUI && s.Metadata.ImportSource == nil &&
			s.Metadata.RuntimeLaunchID == "" && s.Metadata.Model == "" && !s.IsTerminated &&
			s.Activity.State != domain.ActivityExited && s.ProvisionState != domain.SessionProvisionFailed,
		LastUserMessageAt: func() *time.Time {
			if s.Metadata.LatestUserPromptAt.IsZero() {
				return nil
			}
			at := s.Metadata.LatestUserPromptAt
			return &at
		}(),
		LastInteractionAt: func() *time.Time {
			at := s.Metadata.LatestUserPromptAt
			if s.Metadata.LatestInteractionAt.After(at) {
				at = s.Metadata.LatestInteractionAt
			}
			if at.IsZero() {
				return nil
			}
			return &at
		}(),
		LatestMessage:                 metadataLatestMessage(s.Metadata, nil),
		LastEventAt:                   s.LastEventAt(),
		PRs:                           sessionPRFacts(s.PRs),
		ArtifactFiles:                 sessionArtifactFiles(r, s),
		ArtifactDeleteKeepsOtherFiles: true,
	}
	return view
}

// withLatestMessages replaces each chat session's latestMessage with its
// transcript's newest text. Best-effort: a failed read keeps what the session's
// own metadata gave, since the line is a glance and not worth failing a list.
func (c *SessionsController) withLatestMessages(r *http.Request, views []SessionView) []SessionView {
	titles := make(map[string]string, len(views))
	for _, v := range views {
		titles[string(v.ID)] = cmp.Or(v.TerminalTitle, v.DisplayName)
	}
	title := func(id string) string {
		if known, ok := titles[id]; ok || c.Svc == nil {
			return known
		}
		rec, err := c.Svc.GetRecord(r.Context(), domain.SessionID(id))
		if err == nil && access.SeesProject(r.Context(), string(rec.ProjectID)) {
			titles[id] = rec.DisplayName
		} else {
			titles[id] = ""
		}
		return titles[id]
	}
	for i, v := range views {
		if v.Mode != domain.SessionModeChat && strings.Contains(v.Metadata.LatestAssistantUpdate+v.Metadata.LatestUserPrompt, "ao://sessions/") {
			views[i].LatestMessage = metadataLatestMessage(v.Metadata, title)
		}
	}
	if c.LatestMessages == nil || len(views) == 0 {
		return views
	}
	ids := make([]domain.SessionID, 0, len(views))
	for _, v := range views {
		if v.Mode == domain.SessionModeChat {
			ids = append(ids, v.ID)
		}
	}
	if len(ids) == 0 {
		return views
	}
	texts, err := c.LatestMessages.SessionLatestMessages(r.Context(), ids)
	if err != nil {
		return views
	}
	for i := range views {
		if views[i].Mode != domain.SessionModeChat {
			continue
		}
		if text, ok := texts[views[i].ID]; ok {
			if line := latestMessageLine(text, title); line != "" || text == "" {
				views[i].LatestMessage = line
			}
		}
	}
	return views
}

// withReadStates fills each listed session's reply and read positions.
func (c *SessionsController) withReadStates(r *http.Request, views []SessionView) ([]SessionView, error) {
	if c.ReadStates == nil || len(views) == 0 {
		return views, nil
	}
	ids := make([]domain.SessionID, len(views))
	for i, v := range views {
		ids[i] = v.ID
	}
	states, err := c.ReadStates.SessionReadStates(r.Context(), ids)
	if err != nil {
		return nil, err
	}
	for i := range views {
		state, ok := states[views[i].ID]
		if !ok {
			continue
		}
		views[i].ReplyAt = optionalTime(state.ReplyAt)
		views[i].ReadAt = optionalTime(state.ReadAt)
		views[i].Unread = state.Unread()
	}
	return views, nil
}

// metadataLatestMessage is a terminal session's newest turn text as its agent's
// hooks reported it: the reply, or the prompt before one arrives.
func metadataLatestMessage(md domain.SessionMetadata, title func(string) string) string {
	if line := latestMessageLine(md.LatestAssistantUpdate, title); line != "" {
		return line
	}
	return latestMessageLine(md.LatestUserPrompt, title)
}

// latestMessageMaxRunes bounds the sidebar's one line; the row truncates further.
const latestMessageMaxRunes = 160

// latestMessageLine reduces transcript text to its first readable line, with
// markdown's leading markers and inline emphasis removed, so a row can show it
// as plain text. title names the sessions it links to.
func latestMessageLine(text string, title func(string) string) string {
	for _, line := range strings.Split(domain.SanitizeControlChars(text), "\n") {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "```") {
			continue
		}
		line = orchestratorv2.CleanAndNameSessionLinks(line, title, func(line string) string {
			line = strings.TrimLeft(line, "#>*-+ \t")
			line = strings.NewReplacer("**", "", "__", "", "`", "").Replace(line)
			return strings.Join(strings.Fields(line), " ")
		})
		if line == "" {
			continue
		}
		return domain.CapSingleLine(line, latestMessageMaxRunes-1)
	}
	return ""
}

func sessionViews(r *http.Request, hostID string, sessions []domain.Session) []SessionView {
	out := make([]SessionView, 0, len(sessions))
	for _, s := range sessions {
		out = append(out, sessionView(r, hostID, s))
	}
	return out
}

func sessionArtifactFiles(r *http.Request, s domain.Session) []SessionArtifactView {
	out := make([]SessionArtifactView, 0, len(s.ArtifactFiles))
	for _, artifact := range s.ArtifactFiles {
		view := SessionArtifactView{
			ID:            artifact.ID,
			DeleteToken:   artifact.DeleteToken,
			Path:          artifact.Path,
			Name:          artifact.Name,
			Kind:          artifact.Kind,
			Size:          artifact.Size,
			UpdatedAt:     artifact.UpdatedAt,
			ShareURL:      artifact.ShareURL,
			ShareAccess:   artifact.ShareAccess,
			Registered:    artifact.Registered,
			PreviousPaths: artifact.PreviousPaths,
		}
		// A distinct host (not a shared path-prefix marker) gives every
		// artifact link an unambiguous source identity: it can never collide
		// with a real workspace file, unlike the legacy __ao_artifacts__/
		// path-prefix form previewFile/previewOriginEntry still accept for
		// backward compatibility.
		if rawURL, ok := artifactRawURL(r, s.ID, artifact.Path); ok {
			view.RawURL = rawURL
		}
		if artifact.Kind == domain.SessionArtifactHTML {
			view.PreviewURL, _ = previewutil.ArtifactFileURL("http://"+r.Host, s.ID, artifact.Path)
			view.InlineURL, _ = previewutil.InlineArtifactFileURL("http://"+r.Host, s.ID, artifact.Path)
		}
		out = append(out, view)
	}
	return out
}

// artifactRawURL builds the raw-bytes fetch URL for one artifact file on the
// artifact preview origin, with ?raw=true so a markdown artifact returns its
// source text rather than server-rendered HTML (matching the ?raw=true
// behavior serveOpenedPreviewFile already applies on every preview route).
func artifactRawURL(r *http.Request, id domain.SessionID, filePath string) (string, bool) {
	raw, err := previewutil.ArtifactFileURL("http://"+r.Host, id, filePath)
	if err != nil {
		return "", false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", false
	}
	q := u.Query()
	q.Set("raw", "true")
	u.RawQuery = q.Encode()
	return u.String(), true
}

func sessionPRFacts(prs []domain.PRFacts) []SessionPRFacts {
	out := make([]SessionPRFacts, 0, len(prs))
	for _, pr := range prs {
		out = append(out, SessionPRFacts{URL: pr.URL, Number: pr.Number, State: prState(pr), CI: pr.CI, Review: pr.Review, Mergeability: pr.Mergeability, ReviewComments: pr.ReviewComments, UpdatedAt: pr.UpdatedAt, StackParent: pr.StackParent, Title: pr.Title, Additions: pr.Additions, Deletions: pr.Deletions, ChangedFiles: pr.ChangedFiles, Checks: sessionPRCheckCounts(pr.Checks)})
	}
	return out
}

func sessionPRCheckCounts(counts domain.PRCheckCounts) *SessionPRCheckCounts {
	if counts == (domain.PRCheckCounts{}) {
		return nil
	}
	out := SessionPRCheckCounts(counts)
	return &out
}

func sessionPRSummaries(prs []sessionsvc.PRSummary) []SessionPRSummary {
	out := make([]SessionPRSummary, 0, len(prs))
	for _, pr := range prs {
		out = append(out, NewSessionPRSummary(pr))
	}
	return out
}

func workspaceFilesResponse(files sessionsvc.WorkspaceFiles) ListWorkspaceFilesResponse {
	return ListWorkspaceFilesResponse{
		SessionID:        files.SessionID,
		WorkspaceVersion: files.WorkspaceVersion,
		CompareBaseSHA:   files.CompareBaseSHA,
		CompareBaseRef:   files.CompareBaseRef,
		CompareMode:      files.CompareMode,
		Files:            workspaceFileSummariesResponse(files.Files),
		Truncated:        files.Truncated,
		Sections:         workspaceFileSectionsResponse(files.Sections),
		Commits:          workspaceCommitsResponse(files.Commits),
		CommitsTruncated: files.CommitsTruncated,
		Summary:          WorkspaceSummary(files.Summary),
		Degraded:         files.Degraded,
		DegradedCode:     files.DegradedCode,
		Ahead:            files.Ahead,
		Behind:           files.Behind,
	}
}

func workspaceManifestResponse(manifest sessionsvc.WorkspaceManifest) WorkspaceManifestResponse {
	return WorkspaceManifestResponse{
		SessionID:        manifest.SessionID,
		WorkspaceVersion: manifest.WorkspaceVersion,
		CompareBaseSHA:   manifest.CompareBaseSHA,
		CompareBaseRef:   manifest.CompareBaseRef,
		CompareMode:      manifest.CompareMode,
		Files:            workspaceFileSummariesResponse(manifest.Files),
		Sections:         workspaceFileSectionsResponse(manifest.Sections),
		Summary:          WorkspaceSummary(manifest.Summary),
		Truncated:        manifest.Truncated,
		Stale:            manifest.Stale,
		Refreshing:       manifest.Refreshing,
		Degraded:         manifest.Degraded,
		DegradedCode:     manifest.DegradedCode,
	}
}

func workspaceHistoryResponse(history sessionsvc.WorkspaceHistory) WorkspaceHistoryResponse {
	var rangeSummary *WorkspaceSummary
	if history.RangeSummary != nil {
		summary := WorkspaceSummary(*history.RangeSummary)
		rangeSummary = &summary
	}
	return WorkspaceHistoryResponse{
		SessionID: history.SessionID, View: WorkspaceViewResponse(history.View), Commits: workspaceCommitsResponse(history.Commits),
		CommitsTruncated: history.CommitsTruncated, RangeSummary: rangeSummary, Ahead: history.Ahead, Behind: history.Behind,
	}
}

func workspaceBranchesResponse(branches sessionsvc.WorkspaceBranches) WorkspaceBranchesResponse {
	rows := make([]WorkspaceBranchResponse, 0, len(branches.Branches))
	for _, branch := range branches.Branches {
		rows = append(rows, WorkspaceBranchResponse{
			Kind: branch.Kind, Name: branch.Name, TipSHA: branch.TipSHA, UpdatedAt: optionalTime(branch.UpdatedAt),
			CheckedOut: branch.CheckedOut, Detached: branch.Detached, IsDefault: branch.IsDefault,
			PRNumber: branch.PRNumber, PRURL: branch.PRURL, PRTitle: branch.PRTitle,
		})
	}
	return WorkspaceBranchesResponse{
		SessionID: branches.SessionID, Supported: branches.Supported, DefaultBranch: branches.DefaultBranch, Branches: rows, Truncated: branches.Truncated,
	}
}

func prFilesResponse(files sessionsvc.PRFiles) ListPRFilesResponse {
	return ListPRFilesResponse{
		SessionID:        files.SessionID,
		Files:            workspaceFileSummariesResponse(files.Files),
		Commits:          workspaceCommitsResponse(files.Commits),
		CommitsTruncated: files.CommitsTruncated,
		Truncated:        files.Truncated,
		Summary:          WorkspaceSummary(files.Summary),
	}
}

func workspaceFileSummaryResponse(file sessionsvc.WorkspaceFileSummary) WorkspaceFileSummary {
	return WorkspaceFileSummary{
		Path:            file.Path,
		PreviousPath:    file.PreviousPath,
		Status:          file.Status,
		Additions:       file.Additions,
		Deletions:       file.Deletions,
		Size:            file.Size,
		Binary:          file.Binary,
		Editable:        file.Editable,
		FileFingerprint: file.FileFingerprint,
	}
}

func workspaceFileSummariesResponse(files []sessionsvc.WorkspaceFileSummary) []WorkspaceFileSummary {
	out := make([]WorkspaceFileSummary, 0, len(files))
	for _, file := range files {
		out = append(out, workspaceFileSummaryResponse(file))
	}
	return out
}

func workspaceFileSectionsResponse(sections sessionsvc.WorkspaceFileSections) WorkspaceFileSections {
	return WorkspaceFileSections{
		Uncommitted: workspaceFileSummariesResponse(sections.Uncommitted),
		Staged:      workspaceFileSummariesResponse(sections.Staged),
		Unstaged:    workspaceFileSummariesResponse(sections.Unstaged),
		Untracked:   workspaceFileSummariesResponse(sections.Untracked),
		Committed:   workspaceFileSummariesResponse(sections.Committed),
	}
}

func workspaceCommitsResponse(commits []sessionsvc.CommitSummary) []WorkspaceCommitSummary {
	out := make([]WorkspaceCommitSummary, 0, len(commits))
	for _, commit := range commits {
		out = append(out, WorkspaceCommitSummary{
			SHA:       commit.SHA,
			Subject:   commit.Subject,
			Author:    commit.Author,
			Timestamp: commit.Timestamp,
			Files:     workspaceFileSummariesResponse(commit.Files),
		})
	}
	return out
}

func workspaceFileResponse(file sessionsvc.WorkspaceFileDetail) WorkspaceFileResponse {
	return WorkspaceFileResponse{Historical: file.Historical,
		SessionID:        file.SessionID,
		Path:             file.Path,
		PreviousPath:     file.PreviousPath,
		Status:           file.Status,
		Additions:        file.Additions,
		Deletions:        file.Deletions,
		Size:             file.Size,
		Binary:           file.Binary,
		Deleted:          file.Deleted,
		Editable:         file.Editable,
		ImageMediaType:   file.ImageMediaType,
		Content:          file.Content,
		ContentTruncated: file.ContentTruncated,
		Diff:             file.Diff,
		DiffTruncated:    file.DiffTruncated,
		CompareBaseSHA:   file.CompareBaseSHA,
		CompareBaseRef:   file.CompareBaseRef,
		CompareMode:      file.CompareMode,
		WorkspaceVersion: file.WorkspaceVersion,
		FileFingerprint:  file.FileFingerprint,
	}
}

func workspaceCommitSelectionResponse(selection sessionsvc.WorkspaceCommitSelection) WorkspaceCommitSelectionResponse {
	response := WorkspaceCommitSelectionResponse{
		SessionID:  selection.SessionID,
		TipSHA:     selection.View.TipSHA,
		BaseSHA:    selection.View.BaseSHA,
		Contiguous: selection.Contiguous,
		Combinable: selection.Combinable,
		Files:      workspaceFileSummariesResponse(selection.Files),
		Summary:    WorkspaceSummary(selection.Summary),
		Truncated:  selection.Truncated,
	}
	if conflict := selection.Conflict; conflict != nil {
		paths := append([]string{}, conflict.Paths...)
		response.Conflict = &WorkspaceCommitConflictResponse{CommitSHA: conflict.CommitSHA, Paths: paths, Reason: conflict.Reason}
	}
	return response
}

func workspaceDiffsResponse(diffs sessionsvc.WorkspaceDiffs) WorkspaceDiffsResponse {
	groups := make([]WorkspaceDiffGroupResponse, 0, len(diffs.Groups))
	for _, group := range diffs.Groups {
		deferred := make([]WorkspaceDiffDeferredResponse, 0, len(group.Deferred))
		for _, item := range group.Deferred {
			deferred = append(deferred, WorkspaceDiffDeferredResponse{Path: item.Path, Reason: item.Reason})
		}
		groupErrors := make([]WorkspaceDiffErrorResponse, 0, len(group.Errors))
		for _, item := range group.Errors {
			groupErrors = append(groupErrors, WorkspaceDiffErrorResponse{Code: item.Code, Message: item.Message})
		}
		groups = append(groups, WorkspaceDiffGroupResponse{Repository: group.Repository, Patch: group.Patch, Truncated: group.Truncated, IncludedPaths: group.IncludedPaths, Deferred: deferred, Errors: groupErrors})
	}
	return WorkspaceDiffsResponse{SessionID: diffs.SessionID, WorkspaceVersion: diffs.WorkspaceVersion, Groups: groups}
}

func workspaceFileRevisionResponse(revision sessionsvc.WorkspaceFileRevision) WorkspaceFileRevisionResponse {
	return WorkspaceFileRevisionResponse{
		SessionID: revision.SessionID, Path: revision.Path, Side: revision.Side, Revision: revision.Revision,
		WorkspaceVersion: revision.WorkspaceVersion, MediaType: revision.MediaType, Encoding: revision.Encoding,
		Size: revision.Size, Exists: revision.Exists, Binary: revision.Binary, Truncated: revision.Truncated, Content: revision.Content,
	}
}

func workspaceFileSearchResponse(result sessionsvc.WorkspaceFileSearch) WorkspaceFileSearchResponse {
	items := make([]WorkspaceFileSearchResultResponse, 0, len(result.Results))
	for _, item := range result.Results {
		items = append(items, WorkspaceFileSearchResultResponse{Path: item.Path, Status: item.Status, Size: item.Size, Binary: item.Binary, FileFingerprint: item.FileFingerprint})
	}
	return WorkspaceFileSearchResponse{SessionID: result.SessionID, Query: result.Query, Results: items, NextCursor: result.NextCursor, Truncated: result.Truncated}
}

func workspaceTreeResponse(tree sessionsvc.WorkspaceTree) ListWorkspaceTreeResponse {
	out := make([]WorkspaceTreeEntry, 0, len(tree.Entries))
	for _, entry := range tree.Entries {
		out = append(out, WorkspaceTreeEntry{
			Name:       entry.Name,
			Path:       entry.Path,
			Type:       entry.Type,
			Status:     entry.Status,
			HasChanges: entry.HasChanges,
			Size:       entry.Size,
			Binary:     entry.Binary,
		})
	}
	return ListWorkspaceTreeResponse{Snapshot: tree.Snapshot,
		SessionID: tree.SessionID,
		Path:      tree.Path,
		Entries:   out,
		Truncated: tree.Truncated,
	}
}

func prState(pr domain.PRFacts) string {
	switch {
	case pr.Merged:
		return string(domain.PRStateMerged)
	case pr.Closed:
		return string(domain.PRStateClosed)
	case pr.Draft:
		return string(domain.PRStateDraft)
	default:
		return string(domain.PRStateOpen)
	}
}

func nonNilSessionIDs(ids []domain.SessionID) []domain.SessionID {
	if ids == nil {
		return []domain.SessionID{}
	}
	return ids
}

// workspaceSnapshotQuery shares the review's source and selection validation.
func workspaceSnapshotQuery(query url.Values) (sessionsvc.WorkspaceSelectionRevisionInput, error) {
	view, err := workspaceViewQuery(query)
	if err != nil {
		return sessionsvc.WorkspaceSelectionRevisionInput{}, err
	}
	return sessionsvc.WorkspaceSelectionRevisionInput{Path: query.Get("path"), View: view, CommitSHA: query.Get("commitSha"), CommitSHAs: strings.FieldsFunc(query.Get("commitShas"), func(r rune) bool { return r == ',' })}, nil
}

// Source selectors must never be silently answered with mutable worktree data.
func workspaceSnapshotRequested(query url.Values) bool {
	return query.Get("snapshot") == "true" || query.Has("branch") || query.Has("prNumber") || query.Has("sourceUrl") || query.Has("expectedTipSha") || query.Has("expectedBaseSha") || query.Has("commitShas")
}

// artifactSessionService finds the session whose artifact files a request
// reads, including a deleted session whose artifacts were kept.
type artifactSessionService interface {
	ArtifactSession(ctx context.Context, id domain.SessionID) (domain.Session, bool, error)
}

// artifactRecordService is artifactSessionService for a request that only
// reads a file, without the session's read model.
type artifactRecordService interface {
	ArtifactRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
}

var _ artifactRecordService = (*sessionsvc.Service)(nil)

type attachmentSessionService interface {
	GetAttachmentRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error)
}

// keptArtifactsService lists and forgets kept artifacts.
type keptArtifactsService interface {
	ListKeptArtifacts(ctx context.Context) ([]sessionsvc.KeptArtifacts, error)
	ForgetKeptArtifact(ctx context.Context, id domain.SessionID, path string) error
}

// artifactSession returns the session whose artifact files a request reads,
// and whether it is the stand-in for a deleted session's kept artifacts. Its
// files are view only.
func (c *SessionsController) artifactSession(ctx context.Context, id domain.SessionID) (domain.Session, bool, error) {
	if svc, ok := c.Svc.(artifactSessionService); ok {
		return svc.ArtifactSession(ctx, id)
	}
	sess, err := c.Svc.Get(ctx, id)
	return sess, false, err
}

// artifactRecord is artifactSession for a request that only reads a file.
func (c *SessionsController) artifactRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error) {
	if svc, ok := c.Svc.(artifactRecordService); ok {
		return svc.ArtifactRecord(ctx, id)
	}
	sess, kept, err := c.artifactSession(ctx, id)
	return sess.SessionRecord, kept, err
}

// previewRecord is the record of a session that still has a workspace to preview.
func (c *SessionsController) previewRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	rec, kept, err := c.artifactRecord(ctx, id)
	if err == nil && kept {
		return domain.SessionRecord{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return rec, err
}

// listKeptArtifacts lists the artifacts no session or project lists: those of
// sessions deleted with their artifacts kept, and of sessions in removed projects.
func (c *SessionsController) listKeptArtifacts(w http.ResponseWriter, r *http.Request) {
	svc, ok := c.Svc.(keptArtifactsService)
	if !ok {
		apispec.NotImplemented(w, r, http.MethodGet, "/api/v1/kept-artifacts")
		return
	}
	sets, err := svc.ListKeptArtifacts(r.Context())
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	out := make([]KeptArtifactsView, 0, len(sets))
	for _, set := range sets {
		files := domain.Session{ArtifactFiles: set.Files}
		files.ID = set.SessionID
		out = append(out, KeptArtifactsView{
			SessionID:      set.SessionID,
			ProjectID:      set.ProjectID,
			Title:          set.Title,
			SessionDeleted: set.SessionDeleted,
			At:             set.At,
			ArtifactFiles:  sessionArtifactFiles(r, files),
		})
	}
	envelope.WriteJSON(w, http.StatusOK, ListKeptArtifactsResponse{Sets: out})
}
