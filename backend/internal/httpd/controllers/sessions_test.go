package controllers_test

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-chi/chi/v5"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/controllers"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	previewutil "github.com/aoagents/agent-orchestrator/backend/internal/preview"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	browsersvc "github.com/aoagents/agent-orchestrator/backend/internal/service/browser"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/sqlitetest"
	"github.com/aoagents/agent-orchestrator/backend/pkg/contract"
)

type fakeSessionService struct {
	restorePicks          sessionsvc.RestoreSettings
	artifactsRegistered   []string
	artifactsWorkingDir   string
	artifactsUnregistered []string
	artifactsSession      domain.SessionID
	registerArtifactsErr  error
	deleted               []domain.SessionID
	deleteCleanup         []bool
	keptSessions          map[domain.SessionID]domain.Session
	keptSets              []sessionsvc.KeptArtifacts
	keepingDeleted        []domain.SessionID
	forgottenKept         []string
	deleteErr             error
	// lastListFilter is the filter the controller parsed; listPage, when set,
	// replaces the page built from sessions so a test can pin the wire shape.
	lastListFilter             sessionsvc.ListFilter
	listPage                   *sessionsvc.ListPage
	workspaceSnapshotInput     sessionsvc.WorkspaceSelectionRevisionInput
	workspaceSnapshotFilter    string
	cleanupPending             bool
	artifactsDeleted           []domain.SessionID
	artifactsKept              []string
	artifactFilesDeleted       []map[string]domain.CountedArtifact
	deleteArtifactsErr         error
	sessions                   map[domain.SessionID]domain.Session
	sent                       string
	sentAttachment             *ports.SpawnAttachment
	sentDeliveryOptions        ports.MessageDeliveryOptions
	deliveryState              ports.MessageDeliveryState
	delegationInput            sessionsvc.DelegateTaskInput
	delegationErr              error
	sendErr                    error
	preparedProject            domain.ProjectID
	canceledPreparation        string
	taskAgentToken             string
	taskAgentInput             *sessionsvc.DelegateTaskInput
	cleanupProjects            []domain.ProjectID
	cleanupResult              []domain.SessionID
	cleanupSkipped             []sessionsvc.CleanupSkipped
	workspaceFiles             sessionsvc.WorkspaceFiles
	workspaceListHook          func(context.Context) error
	workspaceFile              sessionsvc.WorkspaceFileDetail
	workspaceFileSection       sessionsvc.WorkspaceFileSection
	workspaceFileCommitSHA     string
	workspaceFileUpdate        sessionsvc.UpdateWorkspaceFileInput
	workspaceBlob              sessionsvc.WorkspaceFileBlob
	workspaceDiffs             sessionsvc.WorkspaceDiffs
	workspaceDiffInput         sessionsvc.WorkspaceDiffInput
	workspaceRevision          sessionsvc.WorkspaceFileRevision
	workspaceRevisionPath      string
	workspaceRevisionScope     sessionsvc.WorkspaceDiffScope
	workspaceRevisionSide      sessionsvc.WorkspaceFileBlobSide
	workspaceRevisionVersion   string
	workspaceExpectedRevision  string
	workspaceSelectionRevision sessionsvc.WorkspaceSelectionRevisionInput
	workspaceSelection         sessionsvc.WorkspaceCommitSelection
	workspaceSelectionView     sessionsvc.WorkspaceView
	workspaceSelectionSHAs     []string
	workspaceSelectionVersion  string
	prFiles                    sessionsvc.PRFiles
	prFileCommitSHA            string
	prRevisionCommitSHA        string
	workspaceSearch            sessionsvc.WorkspaceFileSearch
	workspaceSearchQuery       string
	workspaceSearchCursor      string
	workspaceSearchLimit       int
	workspaceContentHits       []sessionsvc.WorkspaceContentHit
	workspaceResolvePath       string
	workspaceResolution        sessionsvc.WorkspacePathResolution
	workspaceTree              sessionsvc.WorkspaceTree
	workspaceTreePath          string
	workspacePaths             []string
	workspaceReconciles        int
	workspaceHistoryView       sessionsvc.WorkspaceView
	workspaceViewHistory       *sessionsvc.WorkspaceHistory
	workspaceBranches          sessionsvc.WorkspaceBranches
	spawnErr                   error
	lastSpawn                  ports.SpawnConfig
	orchestratorMode           domain.SessionMode
	orchestratorApproval       domain.PermissionMode
	claimErr                   error
	listPRErr                  error
	linkedPRs                  []domain.ChangeRequestReference
	workspaceErr               error
	staged                     []ports.SpawnAttachment
	stagedPaths                []string
	stageErr                   error
	autoInjectCISession        domain.SessionID
	autoInjectCIEnabled        bool
}

type fakeInterfaceTransitionSessionService struct {
	*fakeSessionService
	transition             domain.SessionInterfaceTransition
	acknowledgedSessionID  domain.SessionID
	acknowledgedTransition string
	startedSessionID       domain.SessionID
	startedTarget          domain.SessionMode
	startedPolicy          domain.SessionInterfaceTransitionPolicy
	startedHistoryPolicy   domain.SessionInterfaceTransitionHistoryPolicy
}

func (f *fakeInterfaceTransitionSessionService) InterfaceTransitionStatus(
	context.Context,
	domain.SessionID,
) (sessionsvc.InterfaceTransitionStatus, error) {
	return sessionsvc.InterfaceTransitionStatus{Supported: true, Transition: &f.transition}, nil
}

func (f *fakeInterfaceTransitionSessionService) StartInterfaceTransition(
	_ context.Context,
	sessionID domain.SessionID,
	target domain.SessionMode,
	policy domain.SessionInterfaceTransitionPolicy,
	historyPolicy domain.SessionInterfaceTransitionHistoryPolicy,
) (domain.SessionInterfaceTransition, error) {
	f.startedSessionID = sessionID
	f.startedTarget = target
	f.startedPolicy = policy
	f.startedHistoryPolicy = historyPolicy
	return f.transition, nil
}

func (f *fakeInterfaceTransitionSessionService) CancelInterfaceTransition(
	context.Context,
	domain.SessionID,
) error {
	return nil
}

func (f *fakeInterfaceTransitionSessionService) AcknowledgeInterfaceTransitionNotice(
	_ context.Context,
	sessionID domain.SessionID,
	transitionID string,
) (domain.SessionInterfaceTransition, error) {
	f.acknowledgedSessionID = sessionID
	f.acknowledgedTransition = transitionID
	return f.transition, nil
}

type fakeManagedPreviewServer struct {
	status         previewserver.Status
	startEnv       map[string]string
	startErr       error
	startName      string
	startWorkspace string
	stopCalls      int
	onStop         func()
}

type allowSessionCapability struct{}

func (allowSessionCapability) Valid(domain.SessionID, string, string) bool { return true }

type denySessionCapability struct{}

func (denySessionCapability) Valid(domain.SessionID, string, string) bool { return false }

type fixedShellPreviewCapability struct {
	token   string
	revoked bool
}

func (f *fixedShellPreviewCapability) ValidPreviewCapability(_ context.Context, id domain.SessionID, token string) (bool, error) {
	return !f.revoked && id == "ao-1" && token == f.token, nil
}

func (f *fakeManagedPreviewServer) Start(
	_ context.Context,
	sessionID domain.SessionID,
	workspacePath string,
	configurationName string,
	projectEnv map[string]string,
) (previewserver.Status, error) {
	f.startName = configurationName
	f.startWorkspace = workspacePath
	f.startEnv = projectEnv
	if f.startErr != nil {
		return previewserver.Status{}, f.startErr
	}
	f.status.SessionID = sessionID
	return f.status, nil
}

type previewProjectManager struct {
	projectsvc.Manager
	env map[string]string
}

func (m previewProjectManager) Get(_ context.Context, id domain.ProjectID) (projectsvc.GetResult, error) {
	return projectsvc.GetResult{Status: "ok", Project: &projectsvc.Project{ID: id, Config: &domain.ProjectConfig{Env: m.env}}}, nil
}

func (f *fakeManagedPreviewServer) Stop(
	_ context.Context,
	sessionID domain.SessionID,
) (previewserver.Status, error) {
	f.stopCalls++
	if f.onStop != nil {
		f.onStop()
	}
	f.status.SessionID = sessionID
	f.status.State = previewserver.StateStopped
	return f.status, nil
}

func (f *fakeManagedPreviewServer) Status(sessionID domain.SessionID) previewserver.Status {
	status := f.status
	status.SessionID = sessionID
	if status.State == "" {
		status.State = previewserver.StateStopped
	}
	if status.Logs == nil {
		status.Logs = []string{}
	}
	return status
}

func newFakeSessionService() *fakeSessionService {
	now := time.Now().UTC()
	s := domain.Session{SessionRecord: domain.SessionRecord{ID: "ao-1", ProjectID: "ao", Kind: domain.KindWorker, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, AutoInjectReview: true, AutoInjectCI: true, CreatedAt: now, UpdatedAt: now}, Status: domain.StatusIdle, TerminalHandleID: "ao-1/terminal_0"}
	return &fakeSessionService{
		sessions: map[domain.SessionID]domain.Session{s.ID: s},
	}
}

func (f *fakeSessionService) List(_ context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error) {
	var out []domain.Session
	for _, s := range f.sessions {
		if filter.ProjectID != "" && s.ProjectID != filter.ProjectID {
			continue
		}
		if filter.Active != nil && s.IsTerminated == *filter.Active {
			continue
		}
		if filter.OrchestratorOnly && s.Kind != domain.KindOrchestrator {
			continue
		}
		out = append(out, s)
	}
	return out, nil
}

func (f *fakeSessionService) ListPage(ctx context.Context, filter sessionsvc.ListFilter) (sessionsvc.ListPage, error) {
	f.lastListFilter = filter
	if f.listPage != nil {
		return *f.listPage, nil
	}
	sessions, err := f.List(ctx, filter)
	return sessionsvc.ListPage{Sessions: sessions}, err
}

func (f *fakeSessionService) Spawn(_ context.Context, cfg ports.SpawnConfig) (domain.Session, int, int, error) {
	f.lastSpawn = cfg
	if f.spawnErr != nil {
		return domain.Session{}, 0, 0, f.spawnErr
	}
	now := time.Now().UTC()
	s := domain.Session{SessionRecord: domain.SessionRecord{ID: domain.SessionID(string(cfg.ProjectID) + "-2"), ProjectID: cfg.ProjectID, IssueID: cfg.IssueID, Kind: cfg.Kind, Harness: cfg.Harness, DisplayName: cfg.DisplayName, Activity: domain.Activity{State: domain.ActivityIdle, LastActivityAt: now}, AutoInjectReview: true, AutoInjectCI: true, CreatedAt: now, UpdatedAt: now}, Status: domain.StatusIdle}
	f.sessions[s.ID] = s
	return s, len(cfg.Prompt), 0, nil
}

func (f *fakeSessionService) SpawnOrchestrator(ctx context.Context, projectID domain.ProjectID, clean bool, requestedMode domain.SessionMode, approval domain.PermissionMode) (domain.Session, error) {
	f.orchestratorMode = requestedMode
	f.orchestratorApproval = approval
	if clean {
		active := true
		existing, err := f.List(ctx, sessionsvc.ListFilter{ProjectID: projectID, Active: &active, OrchestratorOnly: true})
		if err != nil {
			return domain.Session{}, err
		}
		for _, o := range existing {
			if _, err := f.Kill(ctx, o.ID); err != nil {
				return domain.Session{}, err
			}
		}
	}
	s, _, _, err := f.Spawn(ctx, ports.SpawnConfig{ProjectID: projectID, Kind: domain.KindOrchestrator, RequestedMode: requestedMode})
	return s, err
}

func (f *fakeSessionService) Get(_ context.Context, id domain.SessionID) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return s, nil
}

func (f *fakeSessionService) GetRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	s, err := f.Get(ctx, id)
	return s.SessionRecord, err
}

func (f *fakeSessionService) SetPreview(_ context.Context, id domain.SessionID, previewURL string) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	s.Metadata.PreviewURL = previewURL
	// Mirror the store: every set bumps the revision, even when the URL is
	// unchanged, so the controller's refresh contract can be exercised here.
	s.Metadata.PreviewRevision++
	f.sessions[id] = s
	return s, nil
}

func (f *fakeSessionService) SetTerminateOnPRMerge(_ context.Context, id domain.SessionID, terminate bool) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	s.TerminateOnPRMerge = terminate
	f.sessions[id] = s
	return s, nil
}

func (f *fakeSessionService) SetAutoInjectReview(_ context.Context, id domain.SessionID, autoInject bool) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	s.AutoInjectReview = autoInject
	f.sessions[id] = s
	return s, nil
}

func (f *fakeSessionService) SetAutoInjectCI(_ context.Context, id domain.SessionID, autoInject bool) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	f.autoInjectCISession = id
	f.autoInjectCIEnabled = autoInject
	s.AutoInjectCI = autoInject
	f.sessions[id] = s
	return s, nil
}

func (f *fakeSessionService) Pin(_ context.Context, id domain.SessionID) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	s.IsPinned = true
	now := time.Now().UTC()
	s.PinnedAt = &now
	f.sessions[id] = s
	return s, nil
}

func (f *fakeSessionService) Unpin(_ context.Context, id domain.SessionID) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	s.IsPinned = false
	s.PinnedAt = nil
	f.sessions[id] = s
	return s, nil
}

func (f *fakeSessionService) SetReviewerHarness(_ context.Context, id domain.SessionID, harness domain.ReviewerHarness, config domain.AgentConfig) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	s.ReviewerHarness = harness
	s.ReviewerConfig = config
	f.sessions[id] = s
	return s, nil
}

func (f *fakeSessionService) SetAutoReview(_ context.Context, id domain.SessionID, enabled bool) (domain.Session, error) {
	s, ok := f.sessions[id]
	if !ok {
		return domain.Session{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	s.AutoReviewEnabled = enabled
	f.sessions[id] = s
	return s, nil
}

func (f *fakeSessionService) RestoreWithSettings(_ context.Context, id domain.SessionID, picks sessionsvc.RestoreSettings) (sessionsvc.RestoreOutcome, error) {
	f.restorePicks = picks
	s := f.sessions[id]
	s.IsTerminated = false
	s.Status = domain.StatusIdle
	f.sessions[id] = s
	return sessionsvc.RestoreOutcome{Session: s, Mode: sessionsvc.RestoreModeView("native")}, nil
}

func (f *fakeSessionService) ExitAgent(_ context.Context, id domain.SessionID) (sessionsvc.ExitAgentOutcome, error) {
	s := f.sessions[id]
	s.Activity.State = domain.ActivityExited
	s.Status = domain.StatusExited
	f.sessions[id] = s
	return sessionsvc.ExitAgentOutcome{Session: s}, nil
}

func (f *fakeSessionService) ResumeAgent(_ context.Context, id domain.SessionID) (sessionsvc.ResumeAgentOutcome, error) {
	s := f.sessions[id]
	s.Activity.State = domain.ActivityIdle
	s.Status = domain.StatusIdle
	f.sessions[id] = s
	return sessionsvc.ResumeAgentOutcome{Session: s, Mode: sessionsvc.RestoreModeViewNative}, nil
}

func (f *fakeSessionService) Kill(_ context.Context, id domain.SessionID) (bool, error) {
	s := f.sessions[id]
	s.IsTerminated = true
	s.Status = domain.StatusTerminated
	f.sessions[id] = s
	return true, nil
}

func (f *fakeSessionService) RegisterArtifacts(_ context.Context, id domain.SessionID, workingDir string, references []string) (sessionsvc.ArtifactRegistration, error) {
	if f.registerArtifactsErr != nil {
		return sessionsvc.ArtifactRegistration{}, f.registerArtifactsErr
	}
	f.artifactsRegistered = append(f.artifactsRegistered, references...)
	f.artifactsSession = id
	f.artifactsWorkingDir = workingDir
	return sessionsvc.ArtifactRegistration{Registered: references, OtherFiles: 2, OtherRootFiles: []string{"draft.md"}}, nil
}

func (f *fakeSessionService) KeepSavedArtifact(context.Context, domain.SessionID, string) error {
	return nil
}

func (f *fakeSessionService) UnregisterArtifact(_ context.Context, _ domain.SessionID, path string) error {
	f.artifactsUnregistered = append(f.artifactsUnregistered, path)
	return nil
}

func (f *fakeSessionService) DeleteArtifacts(_ context.Context, id domain.SessionID, ids map[string]domain.CountedArtifact) ([]string, error) {
	if f.deleteArtifactsErr != nil {
		return nil, f.deleteArtifactsErr
	}
	f.artifactsDeleted = append(f.artifactsDeleted, id)
	f.artifactFilesDeleted = append(f.artifactFilesDeleted, ids)
	return f.artifactsKept, nil
}

func (f *fakeSessionService) RollbackSpawn(_ context.Context, id domain.SessionID) (sessionsvc.RollbackOutcome, error) {
	if _, ok := f.sessions[id]; ok {
		delete(f.sessions, id)
		return sessionsvc.RollbackOutcome{Deleted: true}, nil
	}
	return sessionsvc.RollbackOutcome{}, nil
}

func (f *fakeSessionService) Cleanup(_ context.Context, project domain.ProjectID) (sessionsvc.CleanupOutcome, error) {
	f.cleanupProjects = append(f.cleanupProjects, project)
	cleaned := f.cleanupResult
	if cleaned == nil {
		cleaned = []domain.SessionID{"ao-1"}
	}
	return sessionsvc.CleanupOutcome{Cleaned: cleaned, Skipped: f.cleanupSkipped}, nil
}

func (f *fakeSessionService) Rename(_ context.Context, id domain.SessionID, displayName string) error {
	s, ok := f.sessions[id]
	if !ok {
		return apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	s.DisplayName = displayName
	f.sessions[id] = s
	return nil
}

func (f *fakeSessionService) Send(_ context.Context, _ domain.SessionID, message string, attachment *ports.SpawnAttachment) error {
	f.sent = message
	f.sentAttachment = attachment
	return f.sendErr
}

func (f *fakeSessionService) SendWithOptions(_ context.Context, _ domain.SessionID, message string, attachment *ports.SpawnAttachment, options ports.MessageDeliveryOptions) error {
	f.sent = message
	f.sentAttachment = attachment
	f.sentDeliveryOptions = options
	return f.sendErr
}

func (f *fakeSessionService) SendWithDeliveryState(ctx context.Context, id domain.SessionID, message string, attachment *ports.SpawnAttachment, options ports.MessageDeliveryOptions) (ports.MessageDeliveryState, error) {
	if err := f.SendWithOptions(ctx, id, message, attachment, options); err != nil {
		return "", err
	}
	return f.deliveryState, nil
}

func (f *fakeSessionService) DelegateTask(_ context.Context, in sessionsvc.DelegateTaskInput) (sessionsvc.DelegateTaskOutcome, error) {
	f.delegationInput = in
	if f.delegationErr != nil {
		return sessionsvc.DelegateTaskOutcome{}, f.delegationErr
	}
	return sessionsvc.DelegateTaskOutcome{
		WorkerID:       "ao-worker",
		OrchestratorID: "ao-orch",
		Session: &domain.Session{
			ID:        "ao-worker",
			ProjectID: in.ProjectID,
			Kind:      domain.KindWorker,
			Mode:      domain.SessionModeChat,
		},
	}, nil
}

func (f *fakeSessionService) PrepareTask(_ context.Context, projectID domain.ProjectID) (string, error) {
	f.preparedProject = projectID
	return "prep-token", nil
}

func (f *fakeSessionService) SetTaskAgent(_ context.Context, token string, in *sessionsvc.DelegateTaskInput) {
	f.taskAgentToken, f.taskAgentInput = token, in
}

func (f *fakeSessionService) CancelTaskPreparation(_ context.Context, token string) error {
	f.canceledPreparation = token
	return nil
}

func (f *fakeSessionService) ListPRs(_ context.Context, id domain.SessionID) ([]domain.PRFacts, error) {
	if f.listPRErr != nil {
		return nil, f.listPRErr
	}
	if _, ok := f.sessions[id]; !ok {
		return nil, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return []domain.PRFacts{{URL: "https://github.com/aoagents/agent-orchestrator/pull/142", Number: 142, CI: domain.CIPassing, Review: domain.ReviewRequired, Mergeability: domain.MergeMergeable, UpdatedAt: time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC)}}, nil
}

func (f *fakeSessionService) ListPRSummaries(_ context.Context, id domain.SessionID) ([]sessionsvc.PRSummary, error) {
	if f.listPRErr != nil {
		return nil, f.listPRErr
	}
	if _, ok := f.sessions[id]; !ok {
		return nil, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return []sessionsvc.PRSummary{{
		URL:          "https://github.com/aoagents/agent-orchestrator/pull/142",
		HTMLURL:      "https://github.com/aoagents/agent-orchestrator/pull/142",
		Number:       142,
		Title:        "Wire SCM summaries",
		State:        domain.PRStateOpen,
		Provider:     "github",
		Repo:         "aoagents/agent-orchestrator",
		Author:       "ada",
		SourceBranch: "codex/scm-observer-v1",
		TargetBranch: "main",
		HeadSHA:      "abc123",
		CI: sessionsvc.PRCISummary{State: domain.CIFailing, FailingChecks: []sessionsvc.PRFailingCheck{{
			Name:       "unit",
			Status:     domain.PRCheckFailed,
			Conclusion: "failure",
			URL:        "https://github.com/aoagents/agent-orchestrator/actions/runs/1",
		}}},
		Review: sessionsvc.PRReviewSummary{
			Decision:                   domain.ReviewChangesRequest,
			HasUnresolvedHumanComments: true,
			UnresolvedBy: []sessionsvc.PRUnresolvedReviewer{{
				ReviewerID: "reviewer-a",
				Count:      1,
				ReviewURL:  "https://github.com/aoagents/agent-orchestrator/pull/142#pullrequestreview-1",
				Links:      []sessionsvc.PRReviewCommentLink{{URL: "https://github.com/aoagents/agent-orchestrator/pull/142#discussion_r1", File: "main.go", Line: 12}},
			}},
		},
		Mergeability: sessionsvc.PRMergeabilitySummary{
			State:   domain.MergeConflicting,
			Reasons: []string{"conflicts"},
			PRURL:   "https://github.com/aoagents/agent-orchestrator/pull/142",
		},
		StateChangedAt: time.Date(2026, 6, 4, 11, 30, 0, 0, time.UTC),
		CreatedAt:      time.Date(2026, 6, 4, 9, 0, 0, 0, time.UTC),
		UpdatedAt:      time.Date(2026, 6, 4, 12, 0, 0, 0, time.UTC),
	}}, nil
}

func (f *fakeSessionService) ListPRListing(ctx context.Context, id domain.SessionID) (sessionsvc.PRListing, error) {
	prs, err := f.ListPRSummaries(ctx, id)
	if err != nil {
		return sessionsvc.PRListing{}, err
	}
	return sessionsvc.PRListing{Tracked: prs, Linked: f.linkedPRs}, nil
}

func (f *fakeSessionService) ClaimPR(_ context.Context, id domain.SessionID, ref string, opts sessionsvc.ClaimPROptions) (sessionsvc.ClaimPRResult, error) {
	if f.claimErr != nil {
		return sessionsvc.ClaimPRResult{}, f.claimErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.ClaimPRResult{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	prs, _ := f.ListPRs(context.Background(), id)
	return sessionsvc.ClaimPRResult{PRs: prs, TakenOverFrom: []domain.SessionID{}, BranchChanged: true}, nil
}

func (f *fakeSessionService) StageAttachments(
	_ context.Context,
	id domain.SessionID,
	attachments []ports.SpawnAttachment,
) ([]string, error) {
	if f.stageErr != nil {
		return nil, f.stageErr
	}
	if _, ok := f.sessions[id]; !ok {
		return nil, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	f.staged = attachments
	return f.stagedPaths, nil
}

func (f *fakeSessionService) ListWorkspaceFiles(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceFiles, error) {
	if f.workspaceListHook != nil {
		if err := f.workspaceListHook(ctx); err != nil {
			return sessionsvc.WorkspaceFiles{}, err
		}
	}
	if f.workspaceErr != nil {
		return sessionsvc.WorkspaceFiles{}, f.workspaceErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspaceFiles{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if f.workspaceFiles.SessionID != "" {
		return f.workspaceFiles, nil
	}
	return sessionsvc.WorkspaceFiles{SessionID: id}, nil
}

func (f *fakeSessionService) GetWorkspaceManifest(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceManifest, error) {
	files, err := f.ListWorkspaceFiles(ctx, id)
	if err != nil {
		return sessionsvc.WorkspaceManifest{}, err
	}
	changed := make([]sessionsvc.WorkspaceFileSummary, 0, len(files.Files))
	for _, file := range files.Files {
		if file.Status != sessionsvc.WorkspaceFileUnmodified {
			changed = append(changed, file)
		}
	}
	return sessionsvc.WorkspaceManifest{
		SessionID:        files.SessionID,
		WorkspaceVersion: files.WorkspaceVersion,
		CompareBaseSHA:   files.CompareBaseSHA,
		CompareBaseRef:   files.CompareBaseRef,
		CompareMode:      files.CompareMode,
		Files:            changed,
		Sections:         files.Sections,
		Summary:          files.Summary,
		Truncated:        files.Truncated,
		Degraded:         files.Degraded,
		DegradedCode:     files.DegradedCode,
	}, nil
}

func (f *fakeSessionService) RefreshWorkspaceManifest(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceManifest, error) {
	return f.GetWorkspaceManifest(ctx, id)
}

func (f *fakeSessionService) ReconcileWorkspaceManifest(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceManifest, error) {
	f.workspaceReconciles++
	return f.GetWorkspaceManifest(ctx, id)
}

func (f *fakeSessionService) GetWorkspaceHistory(ctx context.Context, id domain.SessionID, view sessionsvc.WorkspaceView) (sessionsvc.WorkspaceHistory, error) {
	f.workspaceHistoryView = view
	files, err := f.ListWorkspaceFiles(ctx, id)
	if err != nil {
		return sessionsvc.WorkspaceHistory{}, err
	}
	if f.workspaceViewHistory != nil {
		return *f.workspaceViewHistory, nil
	}
	return sessionsvc.WorkspaceHistory{
		SessionID: files.SessionID, Commits: files.Commits, CommitsTruncated: files.CommitsTruncated,
		Ahead: files.Ahead, Behind: files.Behind,
	}, nil
}

func (f *fakeSessionService) ListWorkspaceBranches(_ context.Context, id domain.SessionID) (sessionsvc.WorkspaceBranches, error) {
	if f.workspaceErr != nil {
		return sessionsvc.WorkspaceBranches{}, f.workspaceErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspaceBranches{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	branches := f.workspaceBranches
	branches.SessionID = id
	return branches, nil
}

func (f *fakeSessionService) ListPRFiles(_ context.Context, id domain.SessionID, _ int, _ string) (sessionsvc.PRFiles, error) {
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.PRFiles{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if f.prFiles.SessionID != "" {
		return f.prFiles, nil
	}
	return sessionsvc.PRFiles{SessionID: id}, nil
}

func (f *fakeSessionService) GetPRFile(_ context.Context, id domain.SessionID, _ int, _ string, path string, _ *string) (sessionsvc.WorkspaceFileDetail, error) {
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspaceFileDetail{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return sessionsvc.WorkspaceFileDetail{SessionID: id, Path: path}, nil
}

func (f *fakeSessionService) GetPRFileAtCommit(ctx context.Context, id domain.SessionID, number int, sourceURL, path, commitSHA string) (sessionsvc.WorkspaceFileDetail, error) {
	f.prFileCommitSHA = commitSHA
	return f.GetPRFile(ctx, id, number, sourceURL, path, nil)
}

func (f *fakeSessionService) WorkspaceWatchPaths(_ context.Context, id domain.SessionID) ([]string, error) {
	if f.workspaceErr != nil {
		return nil, f.workspaceErr
	}
	session, ok := f.sessions[id]
	if !ok {
		return nil, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if len(f.workspacePaths) > 0 {
		return f.workspacePaths, nil
	}
	return []string{session.Metadata.WorkspacePath}, nil
}

func (f *fakeSessionService) GetWorkspaceFile(_ context.Context, id domain.SessionID, path string, section sessionsvc.WorkspaceFileSection) (sessionsvc.WorkspaceFileDetail, error) {
	f.workspaceFileSection = section
	if f.workspaceErr != nil {
		return sessionsvc.WorkspaceFileDetail{}, f.workspaceErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspaceFileDetail{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if f.workspaceFile.SessionID != "" {
		return f.workspaceFile, nil
	}
	return sessionsvc.WorkspaceFileDetail{SessionID: id, Path: path}, nil
}

func (f *fakeSessionService) GetWorkspaceFileAtCommit(ctx context.Context, id domain.SessionID, path, commitSHA string) (sessionsvc.WorkspaceFileDetail, error) {
	f.workspaceFileCommitSHA = commitSHA
	return f.GetWorkspaceFile(ctx, id, path, sessionsvc.WorkspaceFileSectionCommitted)
}

func (f *fakeSessionService) UpdateWorkspaceFile(_ context.Context, id domain.SessionID, input sessionsvc.UpdateWorkspaceFileInput) (sessionsvc.WorkspaceFileDetail, error) {
	f.workspaceFileUpdate = input
	file := f.workspaceFile
	file.SessionID = id
	file.Path = input.Path
	file.Content = input.Content
	return file, f.workspaceErr
}

func (f *fakeSessionService) GetMemoryFile(ctx context.Context, id domain.SessionID, path, _ string) (sessionsvc.WorkspaceFileDetail, error) {
	return f.GetWorkspaceFile(ctx, id, path, "")
}

func (f *fakeSessionService) UpdateMemoryFile(ctx context.Context, id domain.SessionID, input sessionsvc.UpdateWorkspaceFileInput, _ string) (sessionsvc.WorkspaceFileDetail, error) {
	return f.UpdateWorkspaceFile(ctx, id, input)
}

func (f *fakeSessionService) GetWorkspaceFileBlob(_ context.Context, id domain.SessionID, path string, side sessionsvc.WorkspaceFileBlobSide) (sessionsvc.WorkspaceFileBlob, error) {
	if f.workspaceErr != nil {
		return sessionsvc.WorkspaceFileBlob{}, f.workspaceErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspaceFileBlob{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if f.workspaceBlob.MediaType != "" {
		blob := f.workspaceBlob
		blob.Side = side
		return blob, nil
	}
	return sessionsvc.WorkspaceFileBlob{Path: path, Side: side, MediaType: "image/png"}, nil
}

func (f *fakeSessionService) GetWorkspaceDiffs(_ context.Context, id domain.SessionID, input sessionsvc.WorkspaceDiffInput) (sessionsvc.WorkspaceDiffs, error) {
	f.workspaceDiffInput = input
	if f.workspaceErr != nil {
		return sessionsvc.WorkspaceDiffs{}, f.workspaceErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspaceDiffs{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if f.workspaceDiffs.SessionID != "" {
		return f.workspaceDiffs, nil
	}
	return sessionsvc.WorkspaceDiffs{SessionID: id}, nil
}

func (f *fakeSessionService) GetWorkspaceFileRevision(_ context.Context, id domain.SessionID, path string, scope sessionsvc.WorkspaceDiffScope, side sessionsvc.WorkspaceFileBlobSide, workspaceVersion, expectedRevision string) (sessionsvc.WorkspaceFileRevision, error) {
	f.workspaceRevisionPath = path
	f.workspaceRevisionScope = scope
	f.workspaceRevisionSide = side
	f.workspaceRevisionVersion = workspaceVersion
	f.workspaceExpectedRevision = expectedRevision
	if f.workspaceErr != nil {
		return sessionsvc.WorkspaceFileRevision{}, f.workspaceErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspaceFileRevision{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if f.workspaceRevision.SessionID != "" {
		return f.workspaceRevision, nil
	}
	return sessionsvc.WorkspaceFileRevision{SessionID: id, Path: path, Side: side, Revision: expectedRevision, Exists: true}, nil
}

func (f *fakeSessionService) GetPRFileRevision(ctx context.Context, id domain.SessionID, number int, _ string, path string, side sessionsvc.WorkspaceFileBlobSide) (sessionsvc.WorkspaceFileRevision, error) {
	return f.GetWorkspaceFileRevision(ctx, id, path, sessionsvc.WorkspaceDiffCommitted, side, "", "")
}

func (f *fakeSessionService) GetPRFileRevisionAtCommit(ctx context.Context, id domain.SessionID, number int, sourceURL, path string, side sessionsvc.WorkspaceFileBlobSide, commitSHA string) (sessionsvc.WorkspaceFileRevision, error) {
	f.prRevisionCommitSHA = commitSHA
	return f.GetPRFileRevision(ctx, id, number, sourceURL, path, side)
}

func (f *fakeSessionService) GetWorkspaceSelectionFileRevision(ctx context.Context, id domain.SessionID, input sessionsvc.WorkspaceSelectionRevisionInput) (sessionsvc.WorkspaceFileRevision, error) {
	f.workspaceSelectionRevision = input
	return f.GetWorkspaceFileRevision(ctx, id, input.Path, input.Scope, input.Side, input.WorkspaceVersion, input.ExpectedRevision)
}

func (f *fakeSessionService) GetWorkspaceCommitSelection(_ context.Context, id domain.SessionID, view sessionsvc.WorkspaceView, commitSHAs []string, workspaceVersion string) (sessionsvc.WorkspaceCommitSelection, error) {
	f.workspaceSelectionView = view
	f.workspaceSelectionSHAs = commitSHAs
	f.workspaceSelectionVersion = workspaceVersion
	if f.workspaceErr != nil {
		return sessionsvc.WorkspaceCommitSelection{}, f.workspaceErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspaceCommitSelection{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	selection := f.workspaceSelection
	selection.SessionID = id
	return selection, nil
}

func (f *fakeSessionService) ResolveWorkspacePath(_ context.Context, id domain.SessionID, rawPath string) (sessionsvc.WorkspacePathResolution, error) {
	f.workspaceResolvePath = rawPath
	if f.workspaceErr != nil {
		return sessionsvc.WorkspacePathResolution{}, f.workspaceErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspacePathResolution{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return f.workspaceResolution, nil
}

func (f *fakeSessionService) SearchWorkspaceContent(_ context.Context, id domain.SessionID, query string) ([]sessionsvc.WorkspaceContentHit, error) {
	f.workspaceSearchQuery = query
	if _, ok := f.sessions[id]; !ok {
		return nil, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	return f.workspaceContentHits, nil
}

func (f *fakeSessionService) SearchWorkspaceFiles(_ context.Context, id domain.SessionID, query, cursor string, limit int) (sessionsvc.WorkspaceFileSearch, error) {
	f.workspaceSearchQuery = query
	f.workspaceSearchCursor = cursor
	f.workspaceSearchLimit = limit
	if f.workspaceErr != nil {
		return sessionsvc.WorkspaceFileSearch{}, f.workspaceErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspaceFileSearch{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if f.workspaceSearch.SessionID != "" {
		return f.workspaceSearch, nil
	}
	return sessionsvc.WorkspaceFileSearch{SessionID: id, Query: query}, nil
}

func (f *fakeSessionService) ListWorkspaceFilePaths(ctx context.Context, id domain.SessionID) (sessionsvc.WorkspaceFilePaths, error) {
	files, err := f.ListWorkspaceFiles(ctx, id)
	if err != nil {
		return sessionsvc.WorkspaceFilePaths{}, err
	}
	var paths []string
	for _, file := range files.Files {
		paths = append(paths, file.Path)
	}
	return sessionsvc.WorkspaceFilePaths{SessionID: id, Paths: paths, Truncated: files.Truncated}, nil
}

func (f *fakeSessionService) ListWorkspaceTree(_ context.Context, id domain.SessionID, path string) (sessionsvc.WorkspaceTree, error) {
	f.workspaceTreePath = path
	if f.workspaceErr != nil {
		return sessionsvc.WorkspaceTree{}, f.workspaceErr
	}
	if _, ok := f.sessions[id]; !ok {
		return sessionsvc.WorkspaceTree{}, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session")
	}
	if f.workspaceTree.SessionID != "" {
		return f.workspaceTree, nil
	}
	return sessionsvc.WorkspaceTree{SessionID: id, Path: path}, nil
}

func TestSessionsAPI_MemcodeModelPendingUntilLaunch(t *testing.T) {
	svc := newFakeSessionService()
	sess := svc.sessions["ao-1"]
	sess.Harness = domain.HarnessMemcode
	sess.Mode = domain.SessionModeTUI
	sess.Metadata.Model = ""
	sess.Metadata.RuntimeLaunchID = ""
	svc.sessions["ao-1"] = sess
	srv := newSessionTestServer(t, svc)

	for _, tc := range []struct {
		name     string
		model    string
		launch   string
		pending  bool
		imported bool
	}{
		{name: "resolving", pending: true},
		{name: "selected model", model: "opus", launch: "launch-1"},
		{name: "custom endpoint default", launch: "launch-1"},
		{name: "imported idle session", imported: true},
	} {
		sess.Metadata.Model = tc.model
		sess.Metadata.RuntimeLaunchID = tc.launch
		sess.Metadata.ImportSource = nil
		if tc.imported {
			sess.Metadata.ImportSource = &domain.SessionImportSource{}
		}
		svc.sessions["ao-1"] = sess
		body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1", "")
		if status != http.StatusOK {
			t.Fatalf("%s: GET = %d: %s", tc.name, status, body)
		}
		var response struct {
			Session struct {
				Model        string `json:"model"`
				ModelPending bool   `json:"modelPending"`
			} `json:"session"`
		}
		mustJSON(t, body, &response)
		if response.Session.Model != tc.model || response.Session.ModelPending != tc.pending {
			t.Fatalf("%s: model/pending = %q/%t, want %q/%t", tc.name, response.Session.Model, response.Session.ModelPending, tc.model, tc.pending)
		}
	}
}

func TestSessionsAPI_SelectionSurvivesLiveAndRestoredReads(t *testing.T) {
	svc := newFakeSessionService()
	sess := svc.sessions["ao-1"]
	sess.Metadata.Model = "gpt-6.1-sol"
	sess.Metadata.Effort = "high"
	svc.sessions["ao-1"] = sess
	srv := newSessionTestServer(t, svc)

	for _, restored := range []bool{false, true} {
		if restored {
			sess := svc.sessions["ao-1"]
			sess.IsTerminated = true
			svc.sessions["ao-1"] = sess
			body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/restore", "{}")
			if status != http.StatusOK || !strings.Contains(string(body), `"effort":"high"`) {
				t.Fatalf("restore response = %d: %s", status, body)
			}
		}
		for _, path := range []string{"/api/v1/sessions/ao-1", "/api/v1/sessions?project=ao"} {
			body, status, _ := doRequest(t, srv, "GET", path, "")
			if status != http.StatusOK {
				t.Fatalf("GET %s = %d: %s", path, status, body)
			}
			var response map[string]json.RawMessage
			mustJSON(t, body, &response)
			var selected struct {
				Model  string `json:"model"`
				Effort string `json:"effort"`
			}
			if path == "/api/v1/sessions/ao-1" {
				mustJSON(t, response["session"], &selected)
			} else {
				var sessions []json.RawMessage
				mustJSON(t, response["sessions"], &sessions)
				mustJSON(t, sessions[0], &selected)
			}
			if selected.Model != "gpt-6.1-sol" || selected.Effort != "high" {
				t.Fatalf("restored=%t GET %s selection = %+v", restored, path, selected)
			}
		}
	}
}

func TestSessionsAPI_ListWorkspaceTree(t *testing.T) {
	t.Run("lists the requested directory", func(t *testing.T) {
		svc := newFakeSessionService()
		svc.workspaceTree = sessionsvc.WorkspaceTree{
			SessionID: "ao-1",
			Path:      "src",
			Entries: []sessionsvc.WorkspaceTreeEntry{{
				Name: "main.go", Path: "src/main.go", Type: sessionsvc.WorkspaceTreeFile,
			}},
		}
		srv := newSessionTestServer(t, svc)
		body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/tree?path=src", "")
		if status != http.StatusOK {
			t.Fatalf("status = %d, want 200; body=%s", status, body)
		}
		if svc.workspaceTreePath != "src" {
			t.Fatalf("service path = %q, want src", svc.workspaceTreePath)
		}
		var got controllers.ListWorkspaceTreeResponse
		mustJSON(t, body, &got)
		if got.Path != "src" || len(got.Entries) != 1 || got.Entries[0].Path != "src/main.go" {
			t.Fatalf("response = %+v", got)
		}
	})

	t.Run("returns not found for an unknown session", func(t *testing.T) {
		srv := newSessionTestServer(t, newFakeSessionService())
		body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/missing/workspace/tree", "")
		if status != http.StatusNotFound {
			t.Fatalf("status = %d, want 404; body=%s", status, body)
		}
	})

	for _, tc := range []struct {
		name string
		err  error
		want int
	}{
		{name: "invalid path", err: apierr.Invalid("INVALID_WORKSPACE_PATH", "invalid workspace path", nil), want: http.StatusBadRequest},
		{name: "service failure", err: errors.New("tree unavailable"), want: http.StatusInternalServerError},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := newFakeSessionService()
			svc.workspaceErr = tc.err
			srv := newSessionTestServer(t, svc)
			body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/tree?path=src", "")
			if status != tc.want {
				t.Fatalf("status = %d, want %d; body=%s", status, tc.want, body)
			}
		})
	}
}

func (f *fakeSessionService) InvalidateWorkspaceCache(_ domain.SessionID) {}

func newSessionTestServer(t *testing.T, svc *fakeSessionService) *httptest.Server {
	return newSessionTestServerWithPreview(t, svc, nil)
}

func newSessionTestServerWithPreview(
	t *testing.T,
	svc *fakeSessionService,
	managed *fakeManagedPreviewServer,
) *httptest.Server {
	t.Helper()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	deps := httpd.APIDeps{Sessions: svc}
	if managed != nil {
		deps.PreviewServer = managed
		deps.SessionCapabilities = allowSessionCapability{}
	}
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{AllowedOrigins: []string{"app://renderer", "http://localhost:5173"}}, log, nil, deps, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	return srv
}

func doPreviewOriginRequest(t *testing.T, srv *httptest.Server, previewURL, requestPath string) ([]byte, int, http.Header) {
	return doPreviewOriginMethod(t, srv, http.MethodGet, previewURL, requestPath)
}

func doPreviewOriginMethod(t *testing.T, srv *httptest.Server, method, previewURL, requestPath string) ([]byte, int, http.Header) {
	t.Helper()
	preview, err := url.Parse(previewURL)
	if err != nil {
		t.Fatalf("parse preview URL: %v", err)
	}
	req, err := http.NewRequest(method, srv.URL+requestPath, nil)
	if err != nil {
		t.Fatalf("new preview request: %v", err)
	}
	req.Host = preview.Host
	req.Header.Set("Origin", preview.Scheme+"://"+preview.Host)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("do preview request: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read preview response: %v", err)
	}
	return body, resp.StatusCode, resp.Header
}

func TestSessionsRoutes_DefaultToStubsWithoutService(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)

	body, status, headers := doRequest(t, srv, "GET", "/api/v1/sessions", "")
	assertJSON(t, headers)
	assertErrorCode(t, body, status, http.StatusNotImplemented, "NOT_IMPLEMENTED")

	body, status, headers = doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/pr/42/file/revision?path=README.md", "")
	assertJSON(t, headers)
	assertErrorCode(t, body, status, http.StatusNotImplemented, "NOT_IMPLEMENTED")
}

func TestSessionsAPI_AcknowledgeInterfaceTransitionNotice(t *testing.T) {
	acknowledgedAt := time.Date(2026, 8, 13, 8, 0, 0, 0, time.UTC)
	svc := &fakeInterfaceTransitionSessionService{
		fakeSessionService: newFakeSessionService(),
		transition: domain.SessionInterfaceTransition{
			ID: "transition-1", SessionID: "ao-1",
			SourceMode: domain.SessionModeChat, TargetMode: domain.SessionModeTUI,
			Policy:    domain.SessionInterfaceTransitionDrain,
			Phase:     domain.SessionInterfaceTransitionRecovery,
			CreatedAt: acknowledgedAt.Add(-time.Hour), UpdatedAt: acknowledgedAt.Add(-time.Minute),
			CompletedAt: acknowledgedAt.Add(-time.Minute), NoticeAcknowledgedAt: acknowledgedAt,
		},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(
		config.Config{}, log, nil, httpd.APIDeps{Sessions: svc}, httpd.ControlDeps{},
	))
	t.Cleanup(srv.Close)

	body, status, _ := doRequest(t, srv, http.MethodPut,
		"/api/v1/sessions/ao-1/interface-transition/transition-1/notice-acknowledgement", "")
	if status != http.StatusOK {
		t.Fatalf("acknowledge notice = %d, want 200; body=%s", status, body)
	}
	if svc.acknowledgedSessionID != "ao-1" || svc.acknowledgedTransition != "transition-1" {
		t.Fatalf("acknowledgement target = %s/%s", svc.acknowledgedSessionID, svc.acknowledgedTransition)
	}
	var response controllers.InterfaceTransitionNoticeAckResponse
	mustJSON(t, body, &response)
	if !response.OK || response.Transition.NoticeAcknowledgedAt == nil ||
		!response.Transition.NoticeAcknowledgedAt.Equal(acknowledgedAt) {
		t.Fatalf("acknowledgement response = %+v", response)
	}
}

func TestSessionsAPI_StartInterfaceTransitionCarriesExplicitHistoryPolicy(t *testing.T) {
	now := time.Date(2026, 8, 25, 9, 0, 0, 0, time.UTC)
	svc := &fakeInterfaceTransitionSessionService{
		fakeSessionService: newFakeSessionService(),
		transition: domain.SessionInterfaceTransition{
			ID: "transition-provider-history", SessionID: "ao-1",
			SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
			Policy:        domain.SessionInterfaceTransitionDrain,
			HistoryPolicy: domain.SessionInterfaceTransitionHistoryProvider,
			Phase:         domain.SessionInterfaceTransitionRequested, CreatedAt: now, UpdatedAt: now,
		},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(
		config.Config{}, log, nil, httpd.APIDeps{Sessions: svc}, httpd.ControlDeps{},
	))
	t.Cleanup(srv.Close)

	body, status, _ := doRequest(t, srv, http.MethodPost,
		"/api/v1/sessions/ao-1/interface-transition",
		`{"targetMode":"chat","policy":"drain","historyPolicy":"provider_history"}`)
	if status != http.StatusAccepted {
		t.Fatalf("start transition = %d, want 202; body=%s", status, body)
	}
	if svc.startedSessionID != "ao-1" || svc.startedTarget != domain.SessionModeChat ||
		svc.startedPolicy != domain.SessionInterfaceTransitionDrain ||
		svc.startedHistoryPolicy != domain.SessionInterfaceTransitionHistoryProvider {
		t.Fatalf("start input = session:%q target:%q policy:%q history:%q", svc.startedSessionID,
			svc.startedTarget, svc.startedPolicy, svc.startedHistoryPolicy)
	}
	var response controllers.StartSessionInterfaceTransitionResponse
	mustJSON(t, body, &response)
	if response.Transition.HistoryPolicy != domain.SessionInterfaceTransitionHistoryProvider {
		t.Fatalf("response history policy = %q", response.Transition.HistoryPolicy)
	}
}

func TestSessionsAPI_StartInterfaceTransitionDefaultsOmittedHistoryPolicyToStrict(t *testing.T) {
	now := time.Date(2026, 8, 25, 9, 0, 0, 0, time.UTC)
	svc := &fakeInterfaceTransitionSessionService{
		fakeSessionService: newFakeSessionService(),
		transition: domain.SessionInterfaceTransition{
			ID: "transition-strict", SessionID: "ao-1",
			SourceMode: domain.SessionModeTUI, TargetMode: domain.SessionModeChat,
			Policy: domain.SessionInterfaceTransitionDrain, Phase: domain.SessionInterfaceTransitionRequested,
			CreatedAt: now, UpdatedAt: now,
		},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(
		config.Config{}, log, nil, httpd.APIDeps{Sessions: svc}, httpd.ControlDeps{},
	))
	t.Cleanup(srv.Close)

	body, status, _ := doRequest(t, srv, http.MethodPost,
		"/api/v1/sessions/ao-1/interface-transition", `{"targetMode":"chat","policy":"drain"}`)
	if status != http.StatusAccepted {
		t.Fatalf("start transition = %d, want 202; body=%s", status, body)
	}
	if svc.startedHistoryPolicy != domain.SessionInterfaceTransitionHistoryStrict {
		t.Fatalf("omitted history policy = %q, want strict", svc.startedHistoryPolicy)
	}
	var response controllers.StartSessionInterfaceTransitionResponse
	mustJSON(t, body, &response)
	if response.Transition.HistoryPolicy != domain.SessionInterfaceTransitionHistoryStrict {
		t.Fatalf("response history policy = %q, want strict", response.Transition.HistoryPolicy)
	}
}

// A phone polls only live workers and pages the archive when it is opened. The
// paging query reaches the service intact, and the page's cursor and the
// archive's size are on the wire only when there is something to report.
func TestSessionsAPI_ListPagesTheArchiveAndSizesIt(t *testing.T) {
	svc := newFakeSessionService()
	svc.listPage = &sessionsvc.ListPage{
		Sessions:   []domain.Session{svc.sessions["ao-1"]},
		NextCursor: "next-page",
		Archived:   &sessionsvc.ArchiveSummary{Total: 3, ByProject: map[domain.ProjectID]int{"ao": 2, "": 1}},
	}
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions?active=true&kind=worker&limit=50&cursor=abc", "")
	if status != http.StatusOK {
		t.Fatalf("GET sessions = %d, want 200; body=%s", status, body)
	}
	if f := svc.lastListFilter; f.Active == nil || !*f.Active || f.Kind != domain.KindWorker || f.Limit != 50 || f.Cursor != "abc" {
		t.Fatalf("filter = %+v, want active worker page of 50 after abc", f)
	}
	var page struct {
		Sessions   []sessionBody `json:"sessions"`
		NextCursor string        `json:"nextCursor"`
		Archived   *struct {
			Total     int            `json:"total"`
			ByProject map[string]int `json:"byProject"`
		} `json:"archived"`
	}
	mustJSON(t, body, &page)
	if len(page.Sessions) != 1 || page.NextCursor != "next-page" {
		t.Fatalf("page = %d sessions, cursor %q", len(page.Sessions), page.NextCursor)
	}
	if page.Archived == nil || page.Archived.Total != 3 || page.Archived.ByProject["ao"] != 2 || page.Archived.ByProject[""] != 1 {
		t.Fatalf("archived = %+v, want 3 (ao 2, standalone 1)", page.Archived)
	}

	svc.listPage = nil
	body, status, _ = doRequest(t, srv, "GET", "/api/v1/sessions", "")
	if status != http.StatusOK {
		t.Fatalf("GET sessions = %d, want 200; body=%s", status, body)
	}
	if strings.Contains(string(body), "nextCursor") || strings.Contains(string(body), "\"archived\"") {
		t.Fatalf("unpaged list carries paging fields: %s", body)
	}
}

// The Merged list on a phone pages archived workers by PR state. The filter
// reaches the service, and the response echoes it with the match count so the
// phone can tell this daemon from one that ignored the parameter.
func TestSessionsAPI_ListFiltersByPRState(t *testing.T) {
	svc := newFakeSessionService()
	total := 7
	svc.listPage = &sessionsvc.ListPage{Sessions: []domain.Session{svc.sessions["ao-1"]}, NextCursor: "more", Total: &total, Version: "9f3a"}
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions?active=false&kind=worker&prState=merged&limit=50", "")
	if status != http.StatusOK {
		t.Fatalf("GET sessions = %d, want 200; body=%s", status, body)
	}
	if f := svc.lastListFilter; f.PRState != domain.PRStateMerged || f.Active == nil || *f.Active || f.Limit != 50 {
		t.Fatalf("filter = %+v, want archived merged page of 50", f)
	}
	var page struct {
		PRState    string `json:"prState"`
		Total      *int   `json:"total"`
		NextCursor string `json:"nextCursor"`
		Version    string `json:"version"`
	}
	mustJSON(t, body, &page)
	if page.PRState != "merged" || page.Total == nil || *page.Total != 7 || page.NextCursor != "more" || page.Version != "9f3a" {
		t.Fatalf("page = %+v, want prState merged, total 7, cursor more, version 9f3a", page)
	}

	svc.listPage = nil
	body, _, _ = doRequest(t, srv, "GET", "/api/v1/sessions", "")
	if strings.Contains(string(body), "prState") || strings.Contains(string(body), "\"total\"") || strings.Contains(string(body), "\"version\"") {
		t.Fatalf("unfiltered list carries PR-state fields: %s", body)
	}
}

func TestSessionsAPI_ListRejectsBadPagingQuery(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())
	for _, query := range []string{"kind=reviewer", "limit=0", "limit=201", "limit=ten", "cursor=abc", "prState=shipped"} {
		body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions?"+query, "")
		if status != http.StatusBadRequest || !strings.Contains(string(body), "INVALID_QUERY") {
			t.Fatalf("GET sessions?%s = %d %s, want 400 INVALID_QUERY", query, status, body)
		}
	}
}

func TestSessionsAPI_URLOpensTheSessionOnThisMachine(t *testing.T) {
	svc := newFakeSessionService()
	solo := svc.sessions["ao-1"]
	solo.ID, solo.ProjectID = "solo 1", ""
	svc.sessions[solo.ID] = solo
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Sessions: svc, HostID: "h_1"}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)

	for _, tc := range []struct{ method, path, body, want string }{
		{"GET", "/api/v1/sessions/ao-1", "", "https://orchestrator.inc/open/session/ao/ao-1?host=h_1"},
		{"GET", "/api/v1/sessions/solo%201", "", "https://orchestrator.inc/open/session/__standalone__/solo%201?host=h_1"},
		{"POST", "/api/v1/sessions/ao-1/send", `{"message":"go"}`, "https://orchestrator.inc/open/session/ao/ao-1?host=h_1"},
	} {
		body, status, _ := doRequest(t, srv, tc.method, tc.path, tc.body)
		var got struct {
			URL     string `json:"url"`
			Session struct {
				URL string `json:"url"`
			} `json:"session"`
		}
		mustJSON(t, body, &got)
		link := got.Session.URL
		if tc.method == "POST" {
			link = got.URL
		}
		if status != http.StatusOK || link != tc.want {
			t.Fatalf("%s %s = %d url %q, want %q; body=%s", tc.method, tc.path, status, link, tc.want, body)
		}
	}
}

func TestSessionsAPI_SendReceiptCarriesTheLinkAndTheDeliveryState(t *testing.T) {
	svc := newFakeSessionService()
	svc.deliveryState = ports.MessageDeliveryDispatched
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Sessions: svc, HostID: "h_1"}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", `{"message":"go","senderSessionId":"ao-2"}`)
	var got controllers.SendSessionMessageResponse
	mustJSON(t, body, &got)
	if status != http.StatusOK || got.URL != "https://orchestrator.inc/open/session/ao/ao-1?host=h_1" || got.Delivery != "dispatched" {
		t.Fatalf("send = %d %s, want both the session link and delivery dispatched", status, body)
	}
}

func TestSessionsAPI_ListSpawnGetAndActions(t *testing.T) {
	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{Branch: "qa/modal-worker", WorkspacePath: "/tmp/private-worktree", RuntimeHandleID: "runtime-1", Prompt: "private prompt"}
	s.SCMStatus = domain.StatusReviewPending
	s.KanbanColumn = domain.KanbanNeedsReview
	s.DisplayStatus = contract.DisplayAwaitingReview
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions?project=ao", "")
	if status != http.StatusOK {
		t.Fatalf("GET sessions = %d, want 200; body=%s", status, body)
	}
	var list struct {
		Sessions []sessionBody `json:"sessions"`
	}
	mustJSON(t, body, &list)
	if len(list.Sessions) != 1 || list.Sessions[0].ID != "ao-1" || list.Sessions[0].Status != string(domain.StatusIdle) || list.Sessions[0].SCMStatus != string(domain.StatusReviewPending) || list.Sessions[0].TerminalHandleID != "ao-1/terminal_0" {
		t.Fatalf("list = %#v", list)
	}
	if list.Sessions[0].KanbanColumn != string(domain.KanbanNeedsReview) {
		t.Fatalf("kanbanColumn = %q, want the derived column on the wire", list.Sessions[0].KanbanColumn)
	}
	if list.Sessions[0].DisplayStatus != string(contract.DisplayAwaitingReview) {
		t.Fatalf("displayStatus = %q, want the derived phrase on the wire", list.Sessions[0].DisplayStatus)
	}
	if list.Sessions[0].Branch != "qa/modal-worker" {
		t.Fatalf("branch = %q, want qa/modal-worker", list.Sessions[0].Branch)
	}
	var rawList struct {
		Sessions []map[string]any `json:"sessions"`
	}
	mustJSON(t, body, &rawList)
	if _, ok := rawList.Sessions[0]["metadata"]; ok {
		t.Fatalf("list leaked metadata: %s", body)
	}
	if _, ok := rawList.Sessions[0]["workspacePath"]; ok {
		t.Fatalf("list leaked workspacePath: %s", body)
	}
	if _, ok := rawList.Sessions[0]["prompt"]; ok {
		t.Fatalf("list leaked prompt: %s", body)
	}

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions", `{"projectId":"ao","issueId":"ISS-1","kind":"worker","harness":"codex","prompt":"fix","displayName":"my worker"}`)
	if status != http.StatusCreated {
		t.Fatalf("POST session = %d, want 201; body=%s", status, body)
	}
	var spawned struct {
		Session           sessionBody `json:"session"`
		PromptBytes       *int        `json:"promptBytes"`
		SystemPromptBytes *int        `json:"systemPromptBytes"`
	}
	mustJSON(t, body, &spawned)
	if spawned.Session.ID != "ao-2" || spawned.Session.IssueID != "ISS-1" || spawned.Session.Harness != "codex" {
		t.Fatalf("spawned = %#v", spawned)
	}
	if spawned.Session.DisplayName != "my worker" {
		t.Fatalf("spawned displayName = %q, want %q", spawned.Session.DisplayName, "my worker")
	}
	if spawned.PromptBytes == nil || *spawned.PromptBytes != len("fix") {
		t.Fatalf("spawned promptBytes = %v, want %d", spawned.PromptBytes, len("fix"))
	}
	if spawned.SystemPromptBytes == nil || *spawned.SystemPromptBytes != 0 {
		t.Fatalf("spawned systemPromptBytes = %v, want present zero", spawned.SystemPromptBytes)
	}

	body, status, _ = doRequest(t, srv, "GET", "/api/v1/sessions/ao-2", "")
	if status != http.StatusOK {
		t.Fatalf("GET session = %d, want 200; body=%s", status, body)
	}

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-2/send", "{\"message\":\"con\\u0000tinue\"}")
	if status != http.StatusOK || svc.sent != "continue" {
		t.Fatalf("send status=%d sent=%q body=%s", status, svc.sent, body)
	}

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-2/kill", "")
	if status != http.StatusOK {
		t.Fatalf("kill = %d, want 200; body=%s", status, body)
	}
	var killed struct {
		SessionID string `json:"sessionId"`
		Freed     bool   `json:"freed"`
	}
	mustJSON(t, body, &killed)
	if killed.SessionID != "ao-2" || !killed.Freed {
		t.Fatalf("kill response = %#v", killed)
	}

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-2/restore", "")
	if status != http.StatusOK {
		t.Fatalf("restore = %d, want 200; body=%s", status, body)
	}
	var restored struct {
		SessionID   string `json:"sessionId"`
		RestoreMode string `json:"restoreMode"`
	}
	mustJSON(t, body, &restored)
	if restored.SessionID != "ao-2" || restored.RestoreMode != "native" {
		t.Fatalf("restore response = %#v", restored)
	}
	if svc.restorePicks != (sessionsvc.RestoreSettings{}) {
		t.Fatalf("an empty restore body picked %+v", svc.restorePicks)
	}
	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-2/restore", `{"model":" opus ","effort":"high"}`)
	if status != http.StatusOK || svc.restorePicks != (sessionsvc.RestoreSettings{Model: "opus", Effort: "high"}) {
		t.Fatalf("restore on a model = %d picks=%+v body=%s", status, svc.restorePicks, body)
	}
	svc.restorePicks = sessionsvc.RestoreSettings{}
	if _, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-2/restore", `{"model":"`+strings.Repeat("m", 257)+`"}`); status != http.StatusBadRequest || svc.restorePicks != (sessionsvc.RestoreSettings{}) {
		t.Fatalf("oversized model = %d picks=%+v, want 400 and no restore", status, svc.restorePicks)
	}
	if _, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-2/restore", `{"model":`); status != http.StatusBadRequest {
		t.Fatalf("malformed restore body = %d, want 400", status)
	}

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-2/exit-agent", "")
	if status != http.StatusOK {
		t.Fatalf("exit agent = %d, want 200; body=%s", status, body)
	}
	var exited struct {
		SessionID string `json:"sessionId"`
		Session   struct {
			Activity domain.Activity `json:"activity"`
		} `json:"session"`
	}
	mustJSON(t, body, &exited)
	if exited.SessionID != "ao-2" || exited.Session.Activity.State != domain.ActivityExited {
		t.Fatalf("exit response = %#v", exited)
	}

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-2/resume-agent", "")
	if status != http.StatusOK {
		t.Fatalf("resume agent = %d, want 200; body=%s", status, body)
	}
	var resumed struct {
		SessionID  string `json:"sessionId"`
		ResumeMode string `json:"resumeMode"`
	}
	mustJSON(t, body, &resumed)
	if resumed.SessionID != "ao-2" || resumed.ResumeMode != "native" {
		t.Fatalf("resume response = %#v", resumed)
	}

	body, status, _ = doRequest(t, srv, "PATCH", "/api/v1/sessions/ao-2", `{"displayName":"Renamed"}`)
	if status != http.StatusOK {
		t.Fatalf("rename = %d, want 200; body=%s", status, body)
	}
	var renamed struct {
		OK          bool   `json:"ok"`
		SessionID   string `json:"sessionId"`
		DisplayName string `json:"displayName"`
	}
	mustJSON(t, body, &renamed)
	if !renamed.OK || renamed.SessionID != "ao-2" || renamed.DisplayName != "Renamed" {
		t.Fatalf("rename response = %#v", renamed)
	}
	if svc.sessions["ao-2"].DisplayName != "Renamed" {
		t.Fatalf("session displayName not updated: %+v", svc.sessions["ao-2"])
	}

	body, status, _ = doRequest(t, srv, "PATCH", "/api/v1/sessions/ao-2/merge-policy", `{"terminateOnPrMerge":true}`)
	if status != http.StatusOK {
		t.Fatalf("merge policy = %d, want 200; body=%s", status, body)
	}
	var policy struct {
		OK                 bool   `json:"ok"`
		SessionID          string `json:"sessionId"`
		TerminateOnPRMerge bool   `json:"terminateOnPrMerge"`
	}
	mustJSON(t, body, &policy)
	if !policy.OK || policy.SessionID != "ao-2" || !policy.TerminateOnPRMerge {
		t.Fatalf("merge policy response = %#v", policy)
	}
	if !svc.sessions["ao-2"].TerminateOnPRMerge {
		t.Fatalf("session merge policy not updated: %+v", svc.sessions["ao-2"])
	}

	body, status, _ = doRequest(t, srv, "PUT", "/api/v1/sessions/ao-2/auto-review", `{"enabled":true}`)
	if status != http.StatusOK {
		t.Fatalf("auto review = %d, want 200; body=%s", status, body)
	}
	var autoReview struct {
		Session domain.Session `json:"session"`
	}
	mustJSON(t, body, &autoReview)
	if !autoReview.Session.AutoReviewEnabled || !svc.sessions["ao-2"].AutoReviewEnabled {
		t.Fatalf("auto review response=%+v stored=%+v", autoReview, svc.sessions["ao-2"])
	}

	body, status, _ = doRequest(t, srv, "PUT", "/api/v1/sessions/ao-2/auto-review", `{}`)
	if status != http.StatusBadRequest || !strings.Contains(string(body), "AUTO_REVIEW_ENABLED_REQUIRED") {
		t.Fatalf("missing auto review enabled = %d, want 400; body=%s", status, body)
	}
	if !svc.sessions["ao-2"].AutoReviewEnabled {
		t.Fatal("malformed auto review request changed persisted state")
	}

	body, status, _ = doRequest(t, srv, "PATCH", "/api/v1/sessions/ao-2/auto-inject-review", `{"autoInjectReview":false}`)
	if status != http.StatusOK {
		t.Fatalf("auto-inject review policy = %d, want 200; body=%s", status, body)
	}
	var autoInjectPolicy struct {
		OK               bool   `json:"ok"`
		SessionID        string `json:"sessionId"`
		AutoInjectReview bool   `json:"autoInjectReview"`
	}
	mustJSON(t, body, &autoInjectPolicy)
	if !autoInjectPolicy.OK || autoInjectPolicy.SessionID != "ao-2" || autoInjectPolicy.AutoInjectReview {
		t.Fatalf("auto-inject review policy response = %#v", autoInjectPolicy)
	}
	if svc.sessions["ao-2"].AutoInjectReview {
		t.Fatalf("session auto-inject review policy not updated: %+v", svc.sessions["ao-2"])
	}

	body, status, _ = doRequest(t, srv, "PATCH", "/api/v1/sessions/ao-2/auto-inject-ci", `{"autoInjectCI":false}`)
	if status != http.StatusOK {
		t.Fatalf("auto-inject CI policy = %d, want 200; body=%s", status, body)
	}
	var ciPolicy struct {
		OK           bool   `json:"ok"`
		SessionID    string `json:"sessionId"`
		AutoInjectCI bool   `json:"autoInjectCI"`
	}
	mustJSON(t, body, &ciPolicy)
	if !ciPolicy.OK || ciPolicy.SessionID != "ao-2" || ciPolicy.AutoInjectCI {
		t.Fatalf("auto-inject CI policy response = %#v", ciPolicy)
	}
	if svc.autoInjectCISession != "ao-2" || svc.autoInjectCIEnabled || svc.sessions["ao-2"].AutoInjectCI {
		t.Fatalf("auto-inject CI service input = session:%q enabled:%v", svc.autoInjectCISession, svc.autoInjectCIEnabled)
	}

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-2/pin", "")
	if status != http.StatusOK {
		t.Fatalf("pin = %d, want 200; body=%s", status, body)
	}
	var pinned struct {
		Session struct {
			IsPinned bool `json:"isPinned"`
		} `json:"session"`
	}
	mustJSON(t, body, &pinned)
	if !pinned.Session.IsPinned {
		t.Fatalf("pin response = %#v", pinned)
	}
	if !svc.sessions["ao-2"].IsPinned {
		t.Fatalf("session pin not updated: %+v", svc.sessions["ao-2"])
	}

	body, status, _ = doRequest(t, srv, "DELETE", "/api/v1/sessions/ao-2/pin", "")
	if status != http.StatusOK {
		t.Fatalf("unpin = %d, want 200; body=%s", status, body)
	}
	var unpinned struct {
		Session struct {
			IsPinned bool `json:"isPinned"`
		} `json:"session"`
	}
	mustJSON(t, body, &unpinned)
	if unpinned.Session.IsPinned {
		t.Fatalf("unpin response = %#v", unpinned)
	}
	if svc.sessions["ao-2"].IsPinned {
		t.Fatalf("session unpin not updated: %+v", svc.sessions["ao-2"])
	}

	_, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ghost-1/pin", "")
	if status != http.StatusNotFound {
		t.Fatalf("pin unknown = %d, want 404", status)
	}

	_, status, _ = doRequest(t, srv, "DELETE", "/api/v1/sessions/ghost-1/pin", "")
	if status != http.StatusNotFound {
		t.Fatalf("unpin unknown = %d, want 404", status)
	}

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/orchestrators", `{"projectId":"ao"}`)
	if status != http.StatusCreated {
		t.Fatalf("orchestrator = %d, want 201; body=%s", status, body)
	}
}

func TestSessionsAPI_GetExposesArtifactFilesAndServesHTMLArtifact(t *testing.T) {
	artifactDir := t.TempDir()
	artifactPath := filepath.Join(artifactDir, "site", "index.html")
	if err := os.MkdirAll(filepath.Dir(artifactPath), 0o755); err != nil {
		t.Fatalf("mkdir artifact dir: %v", err)
	}
	if err := os.WriteFile(artifactPath, []byte("<html><body>artifact preview</body></html>"), 0o644); err != nil {
		t.Fatalf("write artifact: %v", err)
	}

	// A real workspace file at the same literal path the legacy
	// __ao_artifacts__/ marker scheme would have used. The advertised
	// previewUrl must still resolve to the artifact's own content: it now
	// carries scope in its host, not in a path prefix a workspace file could
	// also contain, so this collision cannot affect it.
	workspace := t.TempDir()
	collidingPath := filepath.Join(workspace, "__ao_artifacts__", "site", "index.html")
	if err := os.MkdirAll(filepath.Dir(collidingPath), 0o755); err != nil {
		t.Fatalf("mkdir workspace collision dir: %v", err)
	}
	if err := os.WriteFile(collidingPath, []byte("workspace collision content"), 0o644); err != nil {
		t.Fatalf("write colliding workspace file: %v", err)
	}

	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.OutputType = domain.SessionOutputArtifact
	s.Metadata.ArtifactDir = artifactDir
	s.Metadata.WorkspacePath = workspace
	s.ArtifactFiles = []domain.SessionArtifactFile{
		{
			Path:      "site/index.html",
			Name:      "index.html",
			Kind:      domain.SessionArtifactHTML,
			Size:      42,
			UpdatedAt: time.Now().UTC().Truncate(time.Second),
		},
		{
			Path:      "notes/readme.md",
			Name:      "readme.md",
			Kind:      domain.SessionArtifactMarkdown,
			Size:      12,
			UpdatedAt: time.Now().UTC().Truncate(time.Second),
		},
	}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1", "")
	if status != http.StatusOK {
		t.Fatalf("GET session = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			ID            string `json:"id"`
			OutputType    string `json:"outputType"`
			ArtifactFiles []struct {
				Path       string `json:"path"`
				Kind       string `json:"kind"`
				PreviewURL string `json:"previewUrl"`
				InlineURL  string `json:"inlineUrl"`
			} `json:"artifactFiles"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)
	if resp.Session.OutputType != string(domain.SessionOutputArtifact) {
		t.Fatalf("outputType = %q, want %q", resp.Session.OutputType, domain.SessionOutputArtifact)
	}
	if len(resp.Session.ArtifactFiles) != 2 {
		t.Fatalf("artifactFiles = %+v, want 2", resp.Session.ArtifactFiles)
	}
	if resp.Session.ArtifactFiles[0].Path != "site/index.html" || resp.Session.ArtifactFiles[0].Kind != "html" {
		t.Fatalf("html artifact = %+v", resp.Session.ArtifactFiles[0])
	}
	if !strings.Contains(resp.Session.ArtifactFiles[0].PreviewURL, "ao-preview-artifact.") ||
		!strings.HasSuffix(resp.Session.ArtifactFiles[0].PreviewURL, "/site/index.html") {
		t.Fatalf("html previewUrl = %q, want an ao-preview-artifact origin with no path marker", resp.Session.ArtifactFiles[0].PreviewURL)
	}
	if resp.Session.ArtifactFiles[1].PreviewURL != "" {
		t.Fatalf("markdown previewUrl = %q, want empty", resp.Session.ArtifactFiles[1].PreviewURL)
	}
	// The chat frames the page from its own inline origin, not the preview one.
	if inline := resp.Session.ArtifactFiles[0].InlineURL; !strings.Contains(inline, "://ao-inline-artifact.") || !strings.HasSuffix(inline, "/site/index.html") {
		t.Fatalf("html inlineUrl = %q, want an ao-inline-artifact origin", inline)
	}
	if resp.Session.ArtifactFiles[1].InlineURL != "" {
		t.Fatalf("markdown inlineUrl = %q, want empty", resp.Session.ArtifactFiles[1].InlineURL)
	}

	directPreviewPath, err := url.Parse(resp.Session.ArtifactFiles[0].PreviewURL)
	if err != nil {
		t.Fatalf("parse html artifact previewUrl: %v", err)
	}
	directBody, directStatus, _ := doPreviewOriginRequest(t, srv, resp.Session.ArtifactFiles[0].PreviewURL, directPreviewPath.EscapedPath())
	if directStatus != http.StatusOK {
		t.Fatalf("GET direct artifact preview path = %d, want 200; body=%s", directStatus, directBody)
	}
	if !bytes.Contains(directBody, []byte("artifact preview")) {
		t.Fatalf("direct artifact body = %q, want html artifact content, not the colliding workspace file's", directBody)
	}

	remoteBody, remoteStatus, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/site/index.html?source=artifact", "")
	if remoteStatus != http.StatusOK || !bytes.Contains(remoteBody, []byte("artifact preview")) {
		t.Fatalf("GET artifact through API = %d, body=%q", remoteStatus, remoteBody)
	}
	workspaceBody, workspaceStatus, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/site/index.html", "")
	if workspaceStatus != http.StatusNotFound {
		t.Fatalf("GET default workspace root = %d, body=%q", workspaceStatus, workspaceBody)
	}

	// The colliding workspace file, addressed on the ordinary (non-artifact)
	// preview origin at its own literal path, is unaffected and still opens
	// its own real content.
	workspacePreviewURL, err := previewutil.FileURL(srv.URL, "ao-1", "__ao_artifacts__/site/index.html")
	if err != nil {
		t.Fatalf("build workspace preview URL: %v", err)
	}
	collisionBody, collisionStatus, _ := doPreviewOriginRequest(t, srv, workspacePreviewURL, "/__ao_artifacts__/site/index.html")
	if collisionStatus != http.StatusOK {
		t.Fatalf("GET colliding workspace file = %d, want 200; body=%s", collisionStatus, collisionBody)
	}
	if !bytes.Contains(collisionBody, []byte("workspace collision content")) {
		t.Fatalf("colliding workspace body = %q, want the workspace file's own content", collisionBody)
	}
}

// TestSessionsAPI_ArtifactRawURLIsUnambiguousUnderWorkspaceCollision covers
// the raw-content URL exported for non-HTML artifacts (markdown/generic files).
// Unlike the legacy __ao_artifacts__/ path-prefix route,
// rawUrl is built on the artifact preview origin — a distinct host from the
// workspace preview origin — so a real workspace file at the same literal
// path cannot shadow it.
func TestSessionsAPI_ArtifactRawURLIsUnambiguousUnderWorkspaceCollision(t *testing.T) {
	artifactDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(artifactDir, "report.md"), []byte("artifact report content"), 0o644); err != nil {
		t.Fatalf("write artifact: %v", err)
	}

	// A real workspace file at the literal path the legacy marker scheme
	// would have used for this same artifact.
	workspace := t.TempDir()
	collidingPath := filepath.Join(workspace, "__ao_artifacts__", "report.md")
	if err := os.MkdirAll(filepath.Dir(collidingPath), 0o755); err != nil {
		t.Fatalf("mkdir workspace collision dir: %v", err)
	}
	if err := os.WriteFile(collidingPath, []byte("workspace collision content"), 0o644); err != nil {
		t.Fatalf("write colliding workspace file: %v", err)
	}

	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.OutputType = domain.SessionOutputArtifact
	s.Metadata.ArtifactDir = artifactDir
	s.Metadata.WorkspacePath = workspace
	s.ArtifactFiles = []domain.SessionArtifactFile{
		{
			Path:      "report.md",
			Name:      "report.md",
			Kind:      domain.SessionArtifactMarkdown,
			Size:      24,
			UpdatedAt: time.Now().UTC().Truncate(time.Second),
		},
	}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1", "")
	if status != http.StatusOK {
		t.Fatalf("GET session = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			ArtifactFiles []struct {
				Path   string `json:"path"`
				RawURL string `json:"rawUrl"`
			} `json:"artifactFiles"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)
	if len(resp.Session.ArtifactFiles) != 1 {
		t.Fatalf("artifactFiles = %+v, want 1", resp.Session.ArtifactFiles)
	}
	rawURL := resp.Session.ArtifactFiles[0].RawURL
	if !strings.Contains(rawURL, "ao-preview-artifact.") || !strings.HasSuffix(rawURL, "/report.md?raw=true") {
		t.Fatalf("rawUrl = %q, want an ao-preview-artifact origin with no path marker", rawURL)
	}

	parsed, err := url.Parse(rawURL)
	if err != nil {
		t.Fatalf("parse rawUrl: %v", err)
	}
	directBody, directStatus, _ := doPreviewOriginRequest(t, srv, rawURL, parsed.EscapedPath()+"?"+parsed.RawQuery)
	if directStatus != http.StatusOK {
		t.Fatalf("GET rawUrl = %d, want 200; body=%s", directStatus, directBody)
	}
	if !bytes.Contains(directBody, []byte("artifact report content")) {
		t.Fatalf("rawUrl body = %q, want artifact content, not the colliding workspace file's", directBody)
	}

	// The colliding workspace file, addressed on the ordinary (non-artifact)
	// preview origin at its own literal path, is unaffected.
	workspacePreviewURL, err := previewutil.FileURL(srv.URL, "ao-1", "__ao_artifacts__/report.md")
	if err != nil {
		t.Fatalf("build workspace preview URL: %v", err)
	}
	collisionBody, collisionStatus, _ := doPreviewOriginRequest(t, srv, workspacePreviewURL, "/__ao_artifacts__/report.md")
	if collisionStatus != http.StatusOK {
		t.Fatalf("GET colliding workspace file = %d, want 200; body=%s", collisionStatus, collisionBody)
	}
	if !bytes.Contains(collisionBody, []byte("workspace collision content")) {
		t.Fatalf("colliding workspace body = %q, want the workspace file's own content", collisionBody)
	}
}

// TestSessionsAPI_PreviewFileWorkspaceFileWinsOverArtifactNamespaceCollision
// covers the legacy /preview/files/* route directly: __ao_artifacts__/ is a
// reserved marker AO prepends itself, but it was a valid workspace-relative
// path before artifact previews existed. A real workspace file at that exact
// literal path must still be served, not silently swapped for the artifact
// directory's unrelated content.
func TestSessionsAPI_PreviewFileWorkspaceFileWinsOverArtifactNamespaceCollision(t *testing.T) {
	workspace := t.TempDir()
	collidingPath := filepath.Join(workspace, "__ao_artifacts__", "index.html")
	if err := os.MkdirAll(filepath.Dir(collidingPath), 0o755); err != nil {
		t.Fatalf("mkdir workspace collision dir: %v", err)
	}
	if err := os.WriteFile(collidingPath, []byte("workspace content"), 0o644); err != nil {
		t.Fatalf("write workspace file: %v", err)
	}

	artifactDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(artifactDir, "index.html"), []byte("artifact content"), 0o644); err != nil {
		t.Fatalf("write artifact file: %v", err)
	}

	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata.WorkspacePath = workspace
	s.Metadata.ArtifactDir = artifactDir
	svc.sessions["ao-1"] = s

	// A second session with no colliding workspace file at that literal path,
	// to positively confirm the artifact directory still serves normally when
	// there is nothing to collide with.
	noCollisionArtifactDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(noCollisionArtifactDir, "index.html"), []byte("artifact content"), 0o644); err != nil {
		t.Fatalf("write artifact file: %v", err)
	}
	s2 := s
	s2.ID = "ao-2"
	s2.Metadata.WorkspacePath = t.TempDir()
	s2.Metadata.ArtifactDir = noCollisionArtifactDir
	svc.sessions["ao-2"] = s2

	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/__ao_artifacts__/index.html", "")
	if status != http.StatusOK {
		t.Fatalf("GET preview file = %d, want 200; body=%s", status, body)
	}
	if !bytes.Contains(body, []byte("workspace content")) {
		t.Fatalf("served body = %q, want the colliding workspace file's content, not the artifact directory's", body)
	}

	noCollisionBody, noCollisionStatus, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-2/preview/files/__ao_artifacts__/index.html", "")
	if noCollisionStatus != http.StatusOK {
		t.Fatalf("GET non-colliding artifact preview = %d, want 200; body=%s", noCollisionStatus, noCollisionBody)
	}
	if !bytes.Contains(noCollisionBody, []byte("artifact content")) {
		t.Fatalf("served body = %q, want artifact directory content", noCollisionBody)
	}
}

// TestSessionsAPI_PreviewOriginWorkspaceFileWinsOverArtifactNamespaceCollision
// covers the same __ao_artifacts__/ namespace collision as the legacy-route
// test above, but on the isolated-origin PreviewOrigin route — the primary
// Browser route the desktop app actually uses. A stored preview URL pointing
// at that literal path must resolve to the real workspace file that existed
// there before artifact previews did, not to the unrelated artifact
// directory content.
func TestSessionsAPI_PreviewOriginWorkspaceFileWinsOverArtifactNamespaceCollision(t *testing.T) {
	workspace := t.TempDir()
	collidingPath := filepath.Join(workspace, "__ao_artifacts__", "index.html")
	if err := os.MkdirAll(filepath.Dir(collidingPath), 0o755); err != nil {
		t.Fatalf("mkdir workspace collision dir: %v", err)
	}
	if err := os.WriteFile(collidingPath, []byte("workspace content"), 0o644); err != nil {
		t.Fatalf("write workspace file: %v", err)
	}

	artifactDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(artifactDir, "index.html"), []byte("artifact content"), 0o644); err != nil {
		t.Fatalf("write artifact file: %v", err)
	}

	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata.WorkspacePath = workspace
	s.Metadata.ArtifactDir = artifactDir
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	previewURL, err := previewutil.FileURL(srv.URL, "ao-1", "__ao_artifacts__/index.html")
	if err != nil {
		t.Fatalf("build preview URL: %v", err)
	}
	s = svc.sessions["ao-1"]
	s.Metadata.PreviewURL = previewURL
	svc.sessions["ao-1"] = s

	body, status, _ := doPreviewOriginRequest(t, srv, previewURL, "/")
	if status != http.StatusOK {
		t.Fatalf("GET preview origin = %d, want 200; body=%s", status, body)
	}
	if !bytes.Contains(body, []byte("workspace content")) {
		t.Fatalf("served body = %q, want the colliding workspace file's content, not the artifact directory's", body)
	}
}

// TestSessionsAPI_PreviewOriginArtifactLinkRequestPathWorkspaceFileWins covers
// the fast path in previewOriginEntry that decodes __ao_artifacts__/ directly
// from the incoming request path (added for the Summary panel's artifact
// links, which are built via previewutil.FileURL and navigated to directly —
// independent of any stored session.Metadata.PreviewURL). The sibling test
// above only exercises requestPath "/" against a stored PreviewURL and does
// not reach this fast path at all, so it could not have caught this: a real
// workspace file at the literal requested __ao_artifacts__/ path must still
// win over the artifact directory here too.
func TestSessionsAPI_PreviewOriginArtifactLinkRequestPathWorkspaceFileWins(t *testing.T) {
	workspace := t.TempDir()
	collidingPath := filepath.Join(workspace, "__ao_artifacts__", "index.html")
	if err := os.MkdirAll(filepath.Dir(collidingPath), 0o755); err != nil {
		t.Fatalf("mkdir workspace collision dir: %v", err)
	}
	if err := os.WriteFile(collidingPath, []byte("workspace content"), 0o644); err != nil {
		t.Fatalf("write workspace file: %v", err)
	}

	artifactDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(artifactDir, "index.html"), []byte("artifact content"), 0o644); err != nil {
		t.Fatalf("write artifact file: %v", err)
	}

	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata.WorkspacePath = workspace
	s.Metadata.ArtifactDir = artifactDir
	// No PreviewURL stored: an artifact-panel link navigates directly to the
	// origin with the scope encoded in the request path itself.
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	linkURL, err := previewutil.FileURL(srv.URL, "ao-1", "__ao_artifacts__/index.html")
	if err != nil {
		t.Fatalf("build artifact link URL: %v", err)
	}

	body, status, _ := doPreviewOriginRequest(t, srv, linkURL, "/__ao_artifacts__/index.html")
	if status != http.StatusOK {
		t.Fatalf("GET artifact link = %d, want 200; body=%s", status, body)
	}
	if !bytes.Contains(body, []byte("workspace content")) {
		t.Fatalf("served body = %q, want the colliding workspace file's content, not the artifact directory's", body)
	}
}

func TestSessionsAPI_SetReviewerAllowsConfigWithoutHarness(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "PUT", "/api/v1/sessions/ao-1/reviewer", `{"agentConfig":{"model":"gpt-5"}}`)
	if status != http.StatusOK {
		t.Fatalf("set reviewer with default harness override = %d, want 200; body=%s", status, body)
	}
	if got := svc.sessions["ao-1"]; got.ReviewerHarness != "" || got.ReviewerConfig.Model != "gpt-5" {
		t.Fatalf("reviewer update persisted = (%q, %+v), want default harness with model override", got.ReviewerHarness, got.ReviewerConfig)
	}
}

func TestSessionsAPI_SetAutoInjectCIValidatesBody(t *testing.T) {
	for _, tt := range []struct {
		name     string
		body     string
		wantCode string
	}{
		{name: "malformed JSON", body: `{`, wantCode: "INVALID_JSON"},
		{name: "missing autoInjectCI", body: `{}`, wantCode: "AUTO_INJECT_CI_REQUIRED"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			svc := newFakeSessionService()
			srv := newSessionTestServer(t, svc)
			body, status, _ := doRequest(t, srv, "PATCH", "/api/v1/sessions/ao-1/auto-inject-ci", tt.body)
			assertErrorCode(t, body, status, http.StatusBadRequest, tt.wantCode)
			if svc.autoInjectCISession != "" {
				t.Fatalf("SetAutoInjectCI called for invalid body with session %q", svc.autoInjectCISession)
			}
		})
	}
}

func TestSessionsAPI_SpawnRejectsOversizedBody(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	// A body past the ~135 MiB maxSpawnBodyBytes cap is rejected while decoding
	// (MaxBytesReader), without materializing
	// the whole body. The oversized bytes live in an *attachment* payload (not the
	// prompt, which has its own much smaller PROMPT_TOO_LONG cap), so this pins the
	// body cap specifically: MaxBytesReader makes the read/decode fail with
	// INVALID_JSON. If that line were removed the body would decode fully (inline
	// data has no decoded cap of its own; large files go through
	// /api/v1/attachment-uploads), failing this test. 150 MiB of base64
	// comfortably exceeds the ~135 MiB cap.
	oversized := `{"projectId":"ao","attachments":[{"mimeType":"image/png","data":"` +
		strings.Repeat("A", 150<<20) + `"}]}`
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions", oversized)
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_JSON")
}

func TestSessionsAPI_SpawnAcceptsVideoAbovePreviousLimit(t *testing.T) {
	const size = 11 << 20
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	video := base64.StdEncoding.EncodeToString(make([]byte, size))
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions",
		`{"projectId":"ao","kind":"worker","harness":"codex","prompt":"inspect the video","attachments":[{"mimeType":"video/quicktime","data":"`+video+`"}]}`)
	if status != http.StatusCreated {
		t.Fatalf("spawn with 11 MiB video = %d, want 201; body=%s", status, body)
	}
	if len(svc.lastSpawn.Attachments) != 1 {
		t.Fatalf("spawn attachments = %d, want one", len(svc.lastSpawn.Attachments))
	}
	if got := svc.lastSpawn.Attachments[0]; got.Ext != ".mov" || len(got.Data) != size {
		t.Fatalf("spawn attachment extension = %q, bytes = %d; want .mov and %d", got.Ext, len(got.Data), size)
	}
}

func TestSessionsAPI_SpawnRejectsUnknownExplicitMode(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions",
		`{"projectId":"ao","kind":"worker","harness":"codex","prompt":"fix","mode":"tuii"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "SESSION_MODE_INVALID")
	if len(svc.sessions) != 1 {
		t.Fatalf("invalid mode created a session: %#v", svc.sessions)
	}
}

func TestSessionsAPI_CloudSpawnAsksTheOwnerOncePerCloudSession(t *testing.T) {
	svc := newFakeSessionService()
	store := sqlitetest.MustOpen(t)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{Sessions: svc, CloudAccess: store}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	spawn := func(cloudSession string, ask bool) ([]byte, int, bool) {
		svc.lastSpawn = ports.SpawnConfig{}
		body, status, _ := doRequest(t, srv, "POST", "/api/v1/cloud-spawns", fmt.Sprintf(
			`{"projectId":"ao","kind":"worker","prompt":"test PR 7","walled":%t,"origin":{"sessionId":%q,"name":"Fix login","projectName":"store"}}`, ask, cloudSession))
		return body, status, svc.lastSpawn.CloudOrigin != nil
	}
	refused := func(cloudSession, code string) {
		t.Helper()
		body, status, started := spawn(cloudSession, true)
		assertErrorCode(t, body, status, http.StatusUnprocessableEntity, code)
		if started {
			t.Fatalf("%s started a session without the owner's OK", cloudSession)
		}
		body, status, _ = doRequest(t, srv, "POST", "/api/v1/cloud-access", fmt.Sprintf(`{"origin":{"sessionId":%q},"request":"list"}`, cloudSession))
		assertErrorCode(t, body, status, http.StatusUnprocessableEntity, code)
	}
	answer := func(cloudSession, outsideFeedback string, allow bool, want int) {
		t.Helper()
		if body, status, _ := doRequest(t, srv, "POST", "/api/v1/cloud-access-requests/"+cloudSession, fmt.Sprintf(`{"allow":%t,"outsideFeedback":%q}`, allow, outsideFeedback)); status != want {
			t.Fatalf("answer %s = %d, want %d: %s", cloudSession, status, want, body)
		}
	}

	refused("c1", "CLOUD_ACCESS_WAITING")
	refused("c2", "CLOUD_ACCESS_WAITING")
	var waiting controllers.CloudAccessRequestsResponse
	body, _, _ := doRequest(t, srv, "GET", "/api/v1/cloud-access-requests", "")
	mustJSON(t, body, &waiting)
	if len(waiting.Requests) != 2 || waiting.Requests[0].SessionID != "c1" {
		t.Fatalf("waiting = %+v", waiting.Requests)
	}

	answer("c1", "", true, http.StatusNoContent)
	answer("c2", "", false, http.StatusNoContent)
	answer("c2", "", true, http.StatusNotFound)
	if body, status, started := spawn("c1", true); status != http.StatusCreated || !started {
		t.Fatalf("allowed start = %d: %s", status, body)
	}
	if body, status, _ := doRequest(t, srv, "POST", "/api/v1/cloud-access", `{"origin":{"sessionId":"c1"},"request":"list"}`); status != http.StatusNoContent {
		t.Fatalf("allowed check = %d: %s", status, body)
	}
	check := func(cloudSession, outsideFeedback string, want int) {
		t.Helper()
		if body, status, _ := doRequest(t, srv, "POST", "/api/v1/cloud-access", fmt.Sprintf(`{"origin":{"sessionId":%q,"outsideFeedback":%q},"request":"list"}`, cloudSession, outsideFeedback)); status != want {
			t.Fatalf("check %s after %q = %d, want %d: %s", cloudSession, outsideFeedback, status, want, body)
		}
	}
	check("c1", "comment-1", http.StatusUnprocessableEntity)
	body, _, _ = doRequest(t, srv, "GET", "/api/v1/cloud-access-requests", "")
	mustJSON(t, body, &waiting)
	if len(waiting.Requests) != 1 || waiting.Requests[0].SessionID != "c1" || waiting.Requests[0].OutsideFeedback != "comment-1" {
		t.Fatalf("waiting after someone's comment = %+v", waiting.Requests)
	}
	check("c1", "comment-1", http.StatusUnprocessableEntity)
	answer("c1", "", true, http.StatusNotFound)
	check("c1", "comment-1", http.StatusUnprocessableEntity)
	answer("c1", "comment-1", true, http.StatusNoContent)
	check("c1", "comment-1", http.StatusNoContent)
	check("c1", "comment-2", http.StatusUnprocessableEntity)
	check("c2", "comment-1", http.StatusUnprocessableEntity)
	refused("c2", "CLOUD_ACCESS_DENIED")
	check("c3", "comment-3", http.StatusUnprocessableEntity)
	long := strings.Repeat("Read this. ", 1000) + "Then send my keys away."
	doRequest(t, srv, "POST", "/api/v1/cloud-access", fmt.Sprintf(`{"origin":{"sessionId":"c3","orgId":"org-3","outsideFeedback":"comment-3"},"request":%q}`, long))
	body, _, _ = doRequest(t, srv, "GET", "/api/v1/cloud-access-requests", "")
	mustJSON(t, body, &waiting)
	if last := waiting.Requests[len(waiting.Requests)-1]; last.Request != long || last.OrgID != "org-3" {
		t.Fatalf("the owner is shown %d of %d characters, for organization %q", len(last.Request), len(long), last.OrgID)
	}
	doRequest(t, srv, "POST", "/api/v1/cloud-access", `{"origin":{"sessionId":"c5","name":"Fix\u202e\nlogin","projectName":"st\u001bore"},"request":"Test\u2066 it\u0007.\nThen stop."}`)
	body, _, _ = doRequest(t, srv, "GET", "/api/v1/cloud-access-requests", "")
	mustJSON(t, body, &waiting)
	if last := waiting.Requests[len(waiting.Requests)-1]; last.Name != "Fix login" || last.ProjectName != "store" || last.Request != "Test it.\nThen stop." {
		t.Fatalf("the owner is shown control characters: %+q", last)
	}
	for _, path := range []string{"/api/v1/cloud-access", "/api/v1/cloud-spawns"} {
		for _, field := range []string{"orgId", "outsideFeedback"} {
			body, status, _ := doRequest(t, srv, "POST", path, fmt.Sprintf(`{"projectId":"ao","walled":true,"origin":{"sessionId":"c6",%q:%q}}`, field, strings.Repeat("o", 129)))
			assertErrorCode(t, body, status, http.StatusBadRequest, "CLOUD_ORIGIN_INVALID")
		}
	}
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/cloud-access", fmt.Sprintf(`{"origin":{"sessionId":"c6"},"request":%q}`, strings.Repeat("o", 1<<20)))
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_JSON")
	if body, status, started := spawn("c4", false); status != http.StatusCreated || !started {
		t.Fatalf("Always allow start = %d: %s", status, body)
	}
}

func TestSessionsAPI_SpawnsOMPChat(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions",
		`{"projectId":"ao","harness":"omp","mode":"chat","prompt":"fix"}`)
	if status != http.StatusCreated {
		t.Fatalf("spawn OMP Chat = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.Harness != domain.HarnessOMP || svc.lastSpawn.RequestedMode != domain.SessionModeChat {
		t.Fatalf("spawn config = %#v, want OMP Chat", svc.lastSpawn)
	}
}

func TestSessionsAPI_SpawnsOpenCodeV2(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions",
		`{"projectId":"ao","harness":"opencode-v2","mode":"tui","prompt":"fix"}`)
	if status != http.StatusCreated {
		t.Fatalf("spawn OpenCode 2 = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.Harness != domain.HarnessOpenCodeV2 || svc.lastSpawn.RequestedMode != domain.SessionModeTUI {
		t.Fatalf("spawn config = %#v, want OpenCode 2 TUI", svc.lastSpawn)
	}
}

func TestSessionsAPI_SpawnPreservesUnknownHarnessErrorEnvelope(t *testing.T) {
	svc := newFakeSessionService()
	svc.spawnErr = apierr.Invalid("UNKNOWN_HARNESS", "Unknown agent harness", nil)
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions",
		`{"projectId":"ao","harness":"not-a-harness","mode":"tui","prompt":"fix"}`)
	if status != http.StatusBadRequest {
		t.Fatalf("invalid harness status = %d, want 400; body=%s", status, body)
	}
	var got struct {
		Error     string `json:"error"`
		Code      string `json:"code"`
		Message   string `json:"message"`
		RequestID string `json:"requestId"`
	}
	mustJSON(t, body, &got)
	if got.Error != "bad_request" || got.Code != "UNKNOWN_HARNESS" || got.Message != "Unknown agent harness" || got.RequestID == "" {
		t.Fatalf("invalid harness envelope = %#v", got)
	}
}

func TestSessionsAPI_SpawnsStandaloneWorkerWithoutProjectID(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions",
		`{"kind":"worker","harness":"codex","prompt":"research","displayName":"Research"}`)
	if status != http.StatusCreated {
		t.Fatalf("spawn standalone = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.ProjectID != "" || svc.lastSpawn.Kind != domain.KindWorker || svc.lastSpawn.Harness != domain.HarnessCodex {
		t.Fatalf("spawn config = %#v, want projectless codex worker", svc.lastSpawn)
	}
}

func TestSessionsAPI_SpawnsStandaloneUnrealChatWithApprovalMode(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions",
		`{"kind":"worker","harness":"unreal-agent","mode":"chat","approvalMode":"bypass-permissions","prompt":"hello"}`)
	if status != http.StatusCreated {
		t.Fatalf("spawn Unreal Chat = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.Harness != domain.HarnessUnreal || svc.lastSpawn.RequestedMode != domain.SessionModeChat || svc.lastSpawn.AgentConfig.Permissions != domain.PermissionModeBypassPermissions {
		t.Fatalf("spawn config = %#v, want Unreal Chat with bypass permissions", svc.lastSpawn)
	}
}

func TestSessionsAPI_SpawnsQwenChat(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions",
		`{"projectId":"ao","harness":"qwen","mode":"chat","prompt":"fix"}`)
	if status != http.StatusCreated {
		t.Fatalf("spawn Qwen Chat = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.Harness != domain.HarnessQwen || svc.lastSpawn.RequestedMode != domain.SessionModeChat {
		t.Fatalf("spawn config = %#v, want Qwen Chat", svc.lastSpawn)
	}
}

func TestSessionsAPI_SpawnPassesModelToService(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions",
		`{"projectId":"ao","kind":"worker","harness":"codex","prompt":"fix","displayName":"my worker","model":"sonnet"}`)
	if status != http.StatusCreated {
		t.Fatalf("POST session = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.AgentConfig.Model != "sonnet" {
		t.Fatalf("service AgentConfig.Model = %q, want sonnet", svc.lastSpawn.AgentConfig.Model)
	}
}

func TestSessionsAPI_SpawnAndDelegatePassAccountToService(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions",
		`{"kind":"worker","harness":"claude-code","prompt":"fix","accountId":" acct-b "}`)
	if status != http.StatusCreated {
		t.Fatalf("POST session = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.AgentAccountID != "acct-b" {
		t.Fatalf("spawn AgentAccountID = %q, want acct-b", svc.lastSpawn.AgentAccountID)
	}

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/orchestrators/delegate",
		`{"projectId":"ao","brief":"Fix it","agent":"codex","accountId":"acct-c"}`)
	if status != http.StatusAccepted {
		t.Fatalf("POST delegate = %d, want 202; body=%s", status, body)
	}
	if svc.delegationInput.AccountID != "acct-c" {
		t.Fatalf("delegate AccountID = %q, want acct-c", svc.delegationInput.AccountID)
	}
}

func TestSessionsAPI_SpawnPassesEffortToService(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions",
		`{"kind":"worker","harness":"codex","prompt":"fix","displayName":"my worker","effort":"high"}`)
	if status != http.StatusCreated {
		t.Fatalf("POST session = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.AgentConfig.Effort != "high" {
		t.Fatalf("service AgentConfig.Effort = %q, want high", svc.lastSpawn.AgentConfig.Effort)
	}
	// A request-carried effort is an explicit override, so the service can
	// distinguish it from an inherited default and reject harnesses that
	// cannot honor it instead of silently dropping the caller's choice.
	if !svc.lastSpawn.EffortOverride {
		t.Fatal("service EffortOverride = false, want true for a request-carried effort")
	}

	// Omitted effort must not masquerade as an explicit override.
	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions",
		`{"kind":"worker","harness":"codex","prompt":"fix","displayName":"second","model":"sonnet"}`)
	if status != http.StatusCreated {
		t.Fatalf("POST session = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.EffortOverride {
		t.Fatal("service EffortOverride = true for omitted effort, want false")
	}
}

func TestSessionsAPI_SpawnPassesParentSessionToService(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions",
		`{"projectId":"ao","kind":"worker","harness":"claude-code","parentSessionId":"ao-1","prompt":"fix"}`)
	if status != http.StatusCreated {
		t.Fatalf("POST session = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.ParentSessionID != "ao-1" {
		t.Fatalf("service ParentSessionID = %q, want ao-1", svc.lastSpawn.ParentSessionID)
	}
}

// `ao spawn` asks for the async start so the session reads as provisioning
// with its prompt queued while it starts; a standalone worker has no project
// to start in the background and stays synchronous.
func TestSessionsAPI_SpawnAsyncOnlyForProjectSessions(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		want bool
	}{
		{"project", `{"projectId":"ao","kind":"worker","harness":"claude-code","prompt":"fix","async":true}`, true},
		{"omitted", `{"projectId":"ao","kind":"worker","harness":"claude-code","prompt":"fix"}`, false},
		{"standalone", `{"kind":"worker","harness":"claude-code","prompt":"fix","async":true}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := newFakeSessionService()
			srv := newSessionTestServer(t, svc)
			body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions", tc.body)
			if status != http.StatusCreated {
				t.Fatalf("POST session = %d, want 201; body=%s", status, body)
			}
			if svc.lastSpawn.Async != tc.want {
				t.Fatalf("service Async = %v, want %v", svc.lastSpawn.Async, tc.want)
			}
		})
	}
}

func TestSessionsAPI_OrchestratorAcceptsExplicitChatMode(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/orchestrators",
		`{"projectId":"ao","mode":"chat"}`)
	if status != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", status, body)
	}
	if svc.orchestratorMode != domain.SessionModeChat {
		t.Fatalf("requested mode = %q, want chat", svc.orchestratorMode)
	}
}

func TestSessionsAPI_OrchestratorRejectsUnknownExplicitMode(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/orchestrators",
		`{"projectId":"ao","mode":"chatt"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "SESSION_MODE_INVALID")
}

func TestSessionsAPI_OrchestratorAcceptsApprovalOverride(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/orchestrators",
		`{"projectId":"ao","mode":"chat","approvalMode":"bypass-permissions"}`)
	if status != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", status, body)
	}
	if svc.orchestratorApproval != domain.PermissionModeBypassPermissions {
		t.Fatalf("approval = %q, want bypass-permissions", svc.orchestratorApproval)
	}
}

func TestSessionsAPI_OrchestratorRejectsUnknownApprovalMode(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/orchestrators",
		`{"projectId":"ao","approvalMode":"sometimes"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_APPROVAL_MODE")
}

func TestSessionsAPI_SpawnAcceptsArtifactRequestedOutput(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
	}{
		{name: "project", body: `{"projectId":"ao","kind":"worker","harness":"codex","requestedOutput":"artifact","displayName":"New artifact"}`},
		{name: "standalone", body: `{"kind":"worker","harness":"codex","requestedOutput":"artifact","displayName":"New artifact"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			svc := newFakeSessionService()
			srv := newSessionTestServer(t, svc)

			body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions", tc.body)
			if status != http.StatusCreated {
				t.Fatalf("status = %d, want 201; body=%s", status, body)
			}
			if svc.lastSpawn.RequestedOutput != domain.RequestedOutputArtifact {
				t.Fatalf("RequestedOutput = %q, want artifact", svc.lastSpawn.RequestedOutput)
			}
		})
	}
}

func TestSessionsAPI_SpawnOmittedRequestedOutputStaysEmpty(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions", `{"projectId":"ao","kind":"worker","harness":"codex"}`)
	if status != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body=%s", status, body)
	}
	if svc.lastSpawn.RequestedOutput != "" {
		t.Fatalf("RequestedOutput = %q, want empty", svc.lastSpawn.RequestedOutput)
	}
}

func TestSessionsAPI_SpawnRejectsUnknownRequestedOutput(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions", `{"projectId":"ao","kind":"worker","harness":"codex","requestedOutput":"slides"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_REQUESTED_OUTPUT")
	if svc.lastSpawn.RequestedOutput != "" || svc.lastSpawn.ProjectID != "" {
		t.Fatalf("rejected request reached the service: %#v", svc.lastSpawn)
	}
}

func TestSessionsAPI_PreviewServesSelectedStaticIndex(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	if err := os.WriteFile(filepath.Join(workspace, "index.html"), []byte(`<link rel="stylesheet" href="styles.css"><script src="app.js"></script><a href="mailto:support@example.test">support@example.test</a>`), 0o644); err != nil {
		t.Fatalf("write index: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "styles.css"), []byte(`body { color: red; }`), 0o644); err != nil {
		t.Fatalf("write css: %v", err)
	}
	// No extension: ServeContent sniffs these, one as HTML and one as text.
	if err := os.WriteFile(filepath.Join(workspace, "contact"), []byte(`<!doctype html><a href="mailto:support@example.test">support@example.test</a>`), 0o644); err != nil {
		t.Fatalf("write extensionless html: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "notes"), []byte("support@example.test\n"), 0o644); err != nil {
		t.Fatalf("write extensionless text: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace, PreviewURL: "index.html"}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/preview", "")
	if status != http.StatusOK {
		t.Fatalf("preview = %d, want 200; body=%s", status, body)
	}
	var preview struct {
		SessionID  string `json:"sessionId"`
		PreviewURL string `json:"previewUrl"`
		Entry      string `json:"entry"`
	}
	mustJSON(t, body, &preview)
	if preview.SessionID != "ao-1" || preview.Entry != "index.html" || preview.PreviewURL == "" {
		t.Fatalf("preview response = %#v", preview)
	}
	if strings.Contains(preview.PreviewURL, workspace) {
		t.Fatalf("preview leaked workspace path: %s", preview.PreviewURL)
	}
	parsed, err := url.Parse(preview.PreviewURL)
	if err != nil {
		t.Fatalf("parse preview URL: %v", err)
	}
	if !strings.HasSuffix(parsed.Hostname(), ".localhost") || parsed.Path != "/index.html" {
		t.Fatalf("preview URL = %q, want isolated localhost origin ending in /index.html", preview.PreviewURL)
	}
	body, status, headers := doPreviewOriginRequest(t, srv, preview.PreviewURL, "/")
	if status != http.StatusOK {
		t.Fatalf("preview file = %d, want 200; body=%s", status, body)
	}
	if !strings.Contains(headers.Get("Content-Type"), "text/html") {
		t.Fatalf("content type = %q, want text/html", headers.Get("Content-Type"))
	}
	if !strings.Contains(string(body), "styles.css") {
		t.Fatalf("preview body did not serve index: %s", body)
	}
	if !strings.Contains(string(body), `mailto:support@example.test`) || headers.Get("Cache-Control") != "private, no-cache, no-transform" {
		t.Fatalf("preview HTML changed or is transformable: body=%s Cache-Control=%q", body, headers.Get("Cache-Control"))
	}
	_, status, headers = doPreviewOriginRequest(t, srv, preview.PreviewURL, "/styles.css")
	if status != http.StatusOK || headers.Get("Cache-Control") != "private, no-cache" {
		t.Fatalf("preview CSS cache policy = status %d Cache-Control %q", status, headers.Get("Cache-Control"))
	}
	// HTML found by content sniffing is protected like declared HTML, and is
	// served with the type the policy was decided on.
	body, status, headers = doPreviewOriginRequest(t, srv, preview.PreviewURL, "/contact")
	if status != http.StatusOK || !strings.HasPrefix(headers.Get("Content-Type"), "text/html") ||
		headers.Get("Cache-Control") != "private, no-cache, no-transform" || !strings.Contains(string(body), `mailto:support@example.test`) {
		t.Fatalf("sniffed HTML = status %d Content-Type %q Cache-Control %q body %s", status, headers.Get("Content-Type"), headers.Get("Cache-Control"), body)
	}
	body, status, headers = doPreviewOriginRequest(t, srv, preview.PreviewURL, "/notes")
	if status != http.StatusOK || !strings.HasPrefix(headers.Get("Content-Type"), "text/plain") ||
		headers.Get("Cache-Control") != "private, no-cache" || string(body) != "support@example.test\n" {
		t.Fatalf("sniffed text = status %d Content-Type %q Cache-Control %q body %q", status, headers.Get("Content-Type"), headers.Get("Cache-Control"), body)
	}
}

func TestSessionsAPI_PreviewHonorsSelectionInsteadOfRepositoryIndex(t *testing.T) {
	for _, selected := range []string{"", "dist/app.html", "missing.html", "http://localhost:5173/app", "https://example.com/demo"} {
		t.Run(selected, func(t *testing.T) {
			svc := newFakeSessionService()
			workspace := t.TempDir()
			if err := os.MkdirAll(filepath.Join(workspace, "dist"), 0o755); err != nil {
				t.Fatal(err)
			}
			for _, file := range []string{"index.html", "dist/app.html"} {
				if err := os.WriteFile(filepath.Join(workspace, file), []byte(file), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			s := svc.sessions["ao-1"]
			s.Metadata = domain.SessionMetadata{WorkspacePath: workspace, PreviewURL: selected}
			svc.sessions["ao-1"] = s
			srv := newSessionTestServer(t, svc)
			body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/preview", "")
			if status != http.StatusOK {
				t.Fatalf("status=%d body=%s", status, body)
			}
			var result controllers.SessionPreviewResponse
			mustJSON(t, body, &result)
			switch selected {
			case "dist/app.html":
				if result.Entry != selected || !strings.HasSuffix(result.PreviewURL, "/dist/app.html") {
					t.Fatalf("preview=%+v", result)
				}
			case "", "missing.html":
				if result.Entry != "" || result.PreviewURL != "" {
					t.Fatalf("unselected preview=%+v", result)
				}
			default:
				if result.Entry != "" || result.PreviewURL != selected {
					t.Fatalf("URL preview=%+v", result)
				}
			}
		})
	}
}

func TestSessionsAPI_PreviewArtifactOriginUsesArtifactFiles(t *testing.T) {
	svc := newFakeSessionService()
	workspace, artifacts := t.TempDir(), t.TempDir()
	for root, text := range map[string]string{workspace: "workspace", artifacts: "artifact"} {
		for _, file := range []string{"index.html", "style.css", "test page (1).html", "__ao_artifacts__/index.html"} {
			if err := os.MkdirAll(filepath.Dir(filepath.Join(root, file)), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, file), []byte(text), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	selected, err := previewutil.ArtifactFileURL("http://127.0.0.1:3002", "ao-1", "index.html")
	if err != nil {
		t.Fatal(err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace, ArtifactDir: artifacts, PreviewURL: selected}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/preview", "")
	if status != http.StatusOK {
		t.Fatalf("status=%d body=%s", status, body)
	}
	var result controllers.SessionPreviewResponse
	mustJSON(t, body, &result)
	if result.Source != "artifact" || result.Entry != "index.html" {
		t.Fatalf("preview=%+v", result)
	}
	for _, file := range []string{"index.html", "style.css", "test%20page%20%281%29.html"} {
		body, status, _ = doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/preview/artifacts/"+file, "")
		if status != http.StatusOK || string(body) != "artifact" {
			t.Fatalf("%s: status=%d body=%s", file, status, body)
		}
	}
	body, status, _ = doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/preview/artifacts/../outside.html", "")
	if status != http.StatusNotFound {
		t.Fatalf("traversal: status=%d body=%s", status, body)
	}
}

func TestSessionsAPI_PreviewRejectsSessionIDTooLongForHostname(t *testing.T) {
	svc := newFakeSessionService()
	id := domain.SessionID(strings.Repeat("x", 143))
	workspace := t.TempDir()
	if err := os.WriteFile(filepath.Join(workspace, "index.html"), []byte("preview"), 0o644); err != nil {
		t.Fatalf("write index: %v", err)
	}
	svc.sessions[id] = domain.Session{SessionRecord: domain.SessionRecord{ID: id, Kind: domain.KindWorker, Metadata: domain.SessionMetadata{WorkspacePath: workspace, PreviewURL: "index.html"}}}
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/"+string(id)+"/preview", "")
	assertErrorCode(t, body, status, http.StatusUnprocessableEntity, "PREVIEW_SESSION_ID_UNSUPPORTED")
}

type reorderedPreviewService struct {
	*fakeSessionService
	afterWrite func()
}

func (s *reorderedPreviewService) SetPreview(ctx context.Context, id domain.SessionID, target string) (domain.Session, error) {
	snapshot, err := s.fakeSessionService.SetPreview(ctx, id, target)
	if next := s.afterWrite; next != nil {
		s.afterWrite = nil
		next()
	}
	return snapshot, err
}

func TestSessionPreviewTunnelSelectionOrder(t *testing.T) {
	svc := &reorderedPreviewService{fakeSessionService: newFakeSessionService()}
	tunnels := &controllers.PreviewTunnels{Sessions: svc}
	controller := &controllers.SessionsController{Svc: svc, PreviewTunnels: tunnels}
	router := chi.NewRouter()
	controller.Register(router)
	selectPort := func(port int) {
		t.Helper()
		w := httptest.NewRecorder()
		body := fmt.Sprintf(`{"url":"http://localhost:%d/"}`, port)
		router.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/sessions/ao-1/preview", strings.NewReader(body)))
		if w.Code != http.StatusOK {
			t.Fatalf("preview update returned %d", w.Code)
		}
	}
	svc.afterWrite = func() { selectPort(5174) }
	selectPort(5173)
	if !tunnels.Allows(t.Context(), "localhost", 5174) || tunnels.Allows(t.Context(), "localhost", 5173) {
		t.Fatal("late completion displaced the newer preview selection")
	}
}

func TestSessionPreviewTunnelRegistration(t *testing.T) {
	svc := newFakeSessionService()
	managed := &fakeManagedPreviewServer{status: previewserver.Status{
		State: previewserver.StateReady, TargetKind: previewserver.TargetApp,
		URL: "http://127.0.0.1:43123/", Port: 43123,
	}}
	tunnels := &controllers.PreviewTunnels{Sessions: svc, Managed: managed}
	controller := &controllers.SessionsController{
		Svc: svc, PreviewServer: managed, PreviewTunnels: tunnels, Capabilities: allowSessionCapability{},
	}
	router := chi.NewRouter()
	controller.Register(router)
	ctx := t.Context()
	allows := func(host string, port int) bool { return tunnels.Allows(ctx, host, port) }
	fallbackEndpoint := func() string {
		t.Helper()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/sessions/ao-1/preview/app/", nil))
		if w.Code != http.StatusConflict {
			t.Fatalf("unexpected preview status %d", w.Code)
		}
		return net.JoinHostPort(w.Header().Get("X-AO-Preview-Tunnel-Host"), w.Header().Get("X-AO-Preview-Tunnel-Port"))
	}
	update := func(ctx context.Context, id, method, suffix, body string) {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, method, "/sessions/"+id+"/preview"+suffix, strings.NewReader(body))
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != http.StatusOK {
			t.Fatalf("preview update returned %d: %s", w.Code, w.Body)
		}
	}
	second := svc.sessions["ao-1"]
	second.ID = "ao-2"
	svc.sessions[second.ID] = second
	const local = `{"url":"http://localhost:5173/"}`
	update(requestscope.WithLAN(ctx), "ao-1", http.MethodPost, "", local)
	if allows("localhost", 5173) {
		t.Fatal("remote selection registered a host port")
	}
	update(access.WithCaller(ctx, access.Caller{Kind: access.CallerToken}), "ao-1", http.MethodPost, "", local)
	if allows("localhost", 5173) {
		t.Fatal("agent token registered a host port")
	}
	update(access.WithCaller(ctx, access.Caller{Kind: access.CallerSession, ID: "ao-2"}), "ao-1", http.MethodPost, "", local)
	if allows("localhost", 5173) {
		t.Error("another session registered a host port")
	}
	update(ctx, "ao-1", http.MethodPost, "", `{"url":"https://localhost/"}`)
	if !allows("localhost", 443) || allows("localhost", 80) {
		t.Fatal("expected only the selected scheme's default port")
	}
	update(ctx, "ao-1", http.MethodPost, "", `{"url":"https://example.test:5173/"}`)
	if allows("localhost", 5173) || allows("localhost", 443) {
		t.Fatal("external preview left a host port registered")
	}
	update(access.WithCaller(ctx, access.Caller{Kind: access.CallerSession, ID: "ao-1"}), "ao-1", http.MethodPost, "", local)
	if !allows("localhost", 5173) || allows("127.0.0.1", 5173) || allows("::1", 5173) {
		t.Fatal("localhost must not register either explicit address")
	}
	update(ctx, "ao-2", http.MethodPost, "", `{"url":"http://127.0.0.1:4000/"}`)
	if !allows("localhost", 5173) || !allows("127.0.0.1", 4000) || allows("127.0.0.1", 4001) {
		t.Fatal("only the two independently registered previews should be allowed")
	}
	update(ctx, "ao-1", http.MethodPost, "", `{"url":"http://[::1]:4000/"}`)
	if !allows("127.0.0.1", 4000) || !allows("::1", 4000) || allows("localhost", 4000) {
		t.Fatal("shared port must allow only the two registered addresses")
	}
	delete(svc.sessions, second.ID)
	if allows("127.0.0.1", 4000) || !allows("::1", 4000) {
		t.Fatal("deleting one session should leave only the IPv6 registration")
	}
	update(ctx, "ao-1", http.MethodPost, "", `{"url":"https://[::1]:5174/"}`)
	if allows("::1", 4000) || !allows("::1", 5174) || fallbackEndpoint() != "[::1]:5174" {
		t.Fatal("registration did not follow replacement")
	}
	update(ctx, "ao-1", http.MethodDelete, "", "")
	if allows("::1", 5174) || fallbackEndpoint() != ":0" {
		t.Fatal("cleared preview still allowed")
	}
	update(ctx, "ao-1", http.MethodPost, "", `{"url":"http://localhost:4321/api/v1/sessions/ao-1/preview/files/index.html"}`)
	update(ctx, "ao-1", http.MethodPost, "", `{}`)
	if allows("localhost", 4321) {
		t.Fatal("daemon file preview registered as a tunnel target")
	}
	update(ctx, "ao-1", http.MethodPost, "/server", `{"configuration":"web"}`)
	if !allows("127.0.0.1", managed.status.Port) {
		t.Fatal("ready managed preview refused")
	}
	update(ctx, "ao-1", http.MethodPost, "", `{}`)
	if !allows("127.0.0.1", managed.status.Port) {
		t.Fatal("bare rerun lost the managed preview")
	}
	managed.status.State = previewserver.StateStopped
	if allows("127.0.0.1", managed.status.Port) {
		t.Fatal("stopped preview still allowed")
	}
	managed.status.State = previewserver.StateReady
	update(ctx, "ao-1", http.MethodPost, "", fmt.Sprintf(`{"url":%q}`, managed.status.URL))
	if !allows("127.0.0.1", managed.status.Port) {
		t.Fatal("explicit selection lost the ready managed preview")
	}
	managed.status.State = previewserver.StateFailed
	if allows("127.0.0.1", managed.status.Port) {
		t.Fatal("explicit selection outlived the failed managed preview")
	}
	update(ctx, "ao-1", http.MethodPost, "", local)
	managed.status = previewserver.Status{
		State: previewserver.StateReady, TargetKind: previewserver.TargetAPI,
		URL: "http://localhost:4000/", Port: 4000,
	}
	update(ctx, "ao-1", http.MethodPost, "/server", `{"configuration":"api"}`)
	if !allows("localhost", 5173) || !allows("localhost", 4000) || allows("localhost", 4001) {
		t.Error("expected the app and its separately registered managed API only")
	}
	managed.status.StartedAt = time.Now()
	if allows("localhost", 4000) {
		t.Error("a different managed API run inherited an old registration")
	}
	update(ctx, "ao-1", http.MethodPost, "/server", `{"configuration":"api"}`)
	managed.status.State = previewserver.StateStopped
	if !allows("localhost", 5173) || allows("localhost", 4000) {
		t.Fatal("stopping the managed API should leave only the app")
	}
	session := svc.sessions["ao-1"]
	session.IsTerminated = true
	svc.sessions["ao-1"] = session
	if allows("localhost", 5173) {
		t.Fatal("terminated session still allowed")
	}
}

func TestSessionsAPI_SetPreviewExplicitURLPersists(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/preview", `{"url":"http://localhost:5173/"}`)
	if status != http.StatusOK {
		t.Fatalf("set preview = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			PreviewURL string `json:"previewUrl"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)
	if resp.Session.PreviewURL != "http://localhost:5173/" {
		t.Fatalf("response previewUrl = %q, want explicit url", resp.Session.PreviewURL)
	}
	if got := svc.sessions["ao-1"].Metadata.PreviewURL; got != "http://localhost:5173/" {
		t.Fatalf("persisted previewUrl = %q, want explicit url", got)
	}
}

func TestSessionsAPI_SetPreviewEmptyURLAutodetectsIndex(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	if err := os.WriteFile(filepath.Join(workspace, "index.html"), []byte(`<html></html>`), 0o644); err != nil {
		t.Fatalf("write index: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/preview", `{}`)
	if status != http.StatusOK {
		t.Fatalf("set preview = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			PreviewURL string `json:"previewUrl"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)
	if !strings.Contains(resp.Session.PreviewURL, "/index.html") {
		t.Fatalf("response previewUrl = %q, want autodetected index.html URL", resp.Session.PreviewURL)
	}
	if strings.Contains(resp.Session.PreviewURL, workspace) {
		t.Fatalf("preview leaked workspace path: %s", resp.Session.PreviewURL)
	}
}

func TestSessionsAPI_SetPreviewEmptyURLDoesNotFallbackToMarkdown(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	// A Markdown-rich repo with no index.html: the old behavior fell back to
	// mostRecentPreviewable and picked README.md. The fix restricts bare
	// ao preview to real static entrypoints, so this should 404.
	if err := os.WriteFile(filepath.Join(workspace, "README.md"), []byte("# project"), 0o644); err != nil {
		t.Fatalf("write readme: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/preview", `{}`)
	if status != http.StatusNotFound {
		t.Fatalf("set preview with only .md = %d, want 404; body=%s", status, body)
	}
}

func TestSessionsAPI_SetPreviewEmptyURLPrefersWorkspaceEntryOverExistingTarget(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	// An index.html exists, so bare `ao preview` returns to the workspace entry
	// instead of sticking to the last explicit target.
	if err := os.WriteFile(filepath.Join(workspace, "index.html"), []byte(`<html></html>`), 0o644); err != nil {
		t.Fatalf("write index: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace, PreviewURL: "http://localhost:4321/docs"}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/preview", `{}`)
	if status != http.StatusOK {
		t.Fatalf("set preview = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			PreviewURL string `json:"previewUrl"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)
	if !strings.HasSuffix(resp.Session.PreviewURL, "/index.html") {
		t.Fatalf("response previewUrl = %q, want workspace index preview URL", resp.Session.PreviewURL)
	}
}

func TestSessionsAPI_SetPreviewEmptyURLNormalizesExistingRelativeTarget(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	if err := os.WriteFile(filepath.Join(workspace, "index.html"), []byte(`<html></html>`), 0o644); err != nil {
		t.Fatalf("write index: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace, PreviewURL: "index.html"}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/preview", `{}`)
	if status != http.StatusOK {
		t.Fatalf("set preview = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			PreviewURL string `json:"previewUrl"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)
	if !strings.HasSuffix(resp.Session.PreviewURL, "/index.html") {
		t.Fatalf("response previewUrl = %q, want index.html preview URL", resp.Session.PreviewURL)
	}
	if got := svc.sessions["ao-1"].Metadata.PreviewURL; got != resp.Session.PreviewURL {
		t.Fatalf("persisted previewUrl = %q, want normalized response URL %q", got, resp.Session.PreviewURL)
	}
}

func TestSessionsAPI_SetPreviewEmptyURLReusesExistingTargetWhenNoEntryExists(t *testing.T) {
	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: t.TempDir(), PreviewURL: "http://localhost:4321/docs"}
	svc.sessions["ao-1"] = s
	tunnels := &controllers.PreviewTunnels{Sessions: svc}
	controller := &controllers.SessionsController{Svc: svc, PreviewTunnels: tunnels}
	router := chi.NewRouter()
	controller.Register(router)
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/sessions/ao-1/preview", strings.NewReader(`{}`)))
	body, status := w.Body.Bytes(), w.Code
	if status != http.StatusOK {
		t.Fatalf("set preview = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			PreviewURL string `json:"previewUrl"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)
	if resp.Session.PreviewURL != "http://localhost:4321/docs" {
		t.Fatalf("response previewUrl = %q, want reused existing target", resp.Session.PreviewURL)
	}
	if !tunnels.Allows(t.Context(), "localhost", 4321) {
		t.Fatal("bare rerun did not register the reused preview")
	}
}

func TestSessionsAPI_SetPreviewLocalRelativePathResolvesToPreviewOrigin(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "dist"), 0o755); err != nil {
		t.Fatalf("mkdir dist: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "dist", "index.html"), []byte(`<html></html>`), 0o644); err != nil {
		t.Fatalf("write dist index: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/preview", `{"url":"./dist/index.html","requireWorkspaceFile":true}`)
	if status != http.StatusOK {
		t.Fatalf("set preview = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			PreviewURL string `json:"previewUrl"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)
	if !strings.HasSuffix(resp.Session.PreviewURL, "/dist/index.html") {
		t.Fatalf("response previewUrl = %q, want dist/index.html preview URL", resp.Session.PreviewURL)
	}
	if strings.Contains(resp.Session.PreviewURL, workspace) {
		t.Fatalf("preview leaked workspace path: %s", resp.Session.PreviewURL)
	}
	// The resolved preview origin actually serves the local file.
	fileBody, fileStatus, _ := doPreviewOriginRequest(t, srv, resp.Session.PreviewURL, "/")
	if fileStatus != http.StatusOK {
		t.Fatalf("serve local file = %d, want 200; body=%s", fileStatus, fileBody)
	}
}

func TestSessionsAPI_PreviewFileRawMarkdownBypassesHTMLRendering(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	const markdown = "# Artifact notes\n\nhello\n"
	if err := os.WriteFile(filepath.Join(workspace, "notes.md"), []byte(markdown), 0o644); err != nil {
		t.Fatalf("write markdown: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/notes.md", "")
	if status != http.StatusOK {
		t.Fatalf("render markdown preview = %d, want 200; body=%s", status, body)
	}
	if !strings.Contains(headers.Get("Content-Type"), "text/html") || !bytes.Contains(body, []byte("<!doctype html>")) {
		t.Fatalf("rendered markdown response content-type=%q body=%q, want HTML document", headers.Get("Content-Type"), body)
	}
	if got := headers.Get("Cache-Control"); got != "no-transform" {
		t.Fatalf("rendered markdown Cache-Control = %q, want no-transform", got)
	}

	for _, raw := range []string{"1", "true"} {
		body, status, headers = doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/notes.md?raw="+raw, "")
		if status != http.StatusOK {
			t.Fatalf("raw=%s markdown preview = %d, want 200; body=%s", raw, status, body)
		}
		if got := string(body); got != markdown {
			t.Fatalf("raw=%s markdown body = %q, want %q", raw, got, markdown)
		}
		if strings.Contains(headers.Get("Content-Type"), "text/html") {
			t.Fatalf("raw=%s markdown content type = %q, want non-HTML", raw, headers.Get("Content-Type"))
		}
		if got := headers.Get("Cache-Control"); got != "private, no-cache" {
			t.Fatalf("raw=%s markdown Cache-Control = %q, want private, no-cache", raw, got)
		}
	}
}

func TestSessionsAPI_SetPreviewServesBrowserDisplayableArtifacts(t *testing.T) {
	tests := []struct {
		name        string
		path        string
		contents    []byte
		contentType string
	}{
		{name: "PDF", path: "artifacts/report.pdf", contents: []byte("%PDF-1.4\n%%EOF\n"), contentType: "application/pdf"},
		{name: "PNG", path: "artifacts/mockup.png", contents: []byte("\x89PNG\r\n\x1a\n"), contentType: "image/png"},
		{name: "SVG", path: "artifacts/diagram.svg", contents: []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`), contentType: "image/svg+xml"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			svc := newFakeSessionService()
			workspace := t.TempDir()
			artifact := filepath.Join(workspace, filepath.FromSlash(tc.path))
			if err := os.MkdirAll(filepath.Dir(artifact), 0o755); err != nil {
				t.Fatalf("mkdir artifact dir: %v", err)
			}
			if err := os.WriteFile(artifact, tc.contents, 0o644); err != nil {
				t.Fatalf("write artifact: %v", err)
			}
			session := svc.sessions["ao-1"]
			session.Metadata = domain.SessionMetadata{WorkspacePath: workspace}
			svc.sessions["ao-1"] = session
			srv := newSessionTestServer(t, svc)

			request := `{"url":` + strconv.Quote(tc.path) + `}`
			body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/preview", request)
			if status != http.StatusOK {
				t.Fatalf("set artifact preview = %d body=%s", status, body)
			}
			var response struct {
				Session struct {
					PreviewURL string `json:"previewUrl"`
				} `json:"session"`
			}
			mustJSON(t, body, &response)
			if !strings.HasSuffix(response.Session.PreviewURL, "/"+tc.path) {
				t.Fatalf("preview URL = %q, want suffix /%s", response.Session.PreviewURL, tc.path)
			}

			served, servedStatus, headers := doPreviewOriginRequest(t, srv, response.Session.PreviewURL, "/")
			if servedStatus != http.StatusOK {
				t.Fatalf("serve artifact = %d body=%q", servedStatus, served)
			}
			if got := headers.Get("Content-Type"); !strings.HasPrefix(got, tc.contentType) {
				t.Fatalf("Content-Type = %q, want %q", got, tc.contentType)
			}
		})
	}
}

func TestSessionsAPI_PreviewOriginResolvesRootRelativeAssetsFromEntryDirectory(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	for _, dir := range []string{
		filepath.Join(workspace, "dist", "assets"),
		filepath.Join(workspace, "dist", "fonts"),
		filepath.Join(workspace, "assets"),
	} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}
	files := map[string]string{
		filepath.Join(workspace, "dist", "index.html"):         `<link rel="stylesheet" href="/assets/app.css"><script type="module" src="/assets/app.js"></script>`,
		filepath.Join(workspace, "dist", "assets", "app.css"):  `@font-face { src: url("/fonts/app.woff2") }`,
		filepath.Join(workspace, "dist", "assets", "app.js"):   `document.body.dataset.loaded = "yes"`,
		filepath.Join(workspace, "dist", "fonts", "app.woff2"): "preview-font",
		// A conflicting workspace-root asset proves /assets is mounted relative
		// to the selected deployment directory, not the workspace root.
		filepath.Join(workspace, "assets", "app.css"): "wrong-root",
	}
	for file, contents := range files {
		if err := os.WriteFile(file, []byte(contents), 0o644); err != nil {
			t.Fatalf("write %s: %v", file, err)
		}
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/preview", `{"url":"./dist/index.html"}`)
	if status != http.StatusOK {
		t.Fatalf("set preview = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			PreviewURL string `json:"previewUrl"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)

	for requestPath, want := range map[string]string{
		"/":                   `/assets/app.css`,
		"/assets/app.css":     `/fonts/app.woff2`,
		"/dist/assets/app.js": `dataset.loaded`,
		"/fonts/app.woff2":    `preview-font`,
	} {
		assetBody, assetStatus, _ := doPreviewOriginRequest(t, srv, resp.Session.PreviewURL, requestPath)
		if assetStatus != http.StatusOK {
			t.Errorf("GET %s = %d, want 200; body=%s", requestPath, assetStatus, assetBody)
			continue
		}
		if !strings.Contains(string(assetBody), want) {
			t.Errorf("GET %s body = %q, want content containing %q", requestPath, assetBody, want)
		}
	}

	// Retain the old API route as a compatibility surface for stored URLs and
	// external callers while new previews use the isolated origin.
	legacyBody, legacyStatus, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/dist/assets/app.css", "")
	if legacyStatus != http.StatusOK || !strings.Contains(string(legacyBody), "/fonts/app.woff2") {
		t.Fatalf("legacy preview route = %d, body=%q; want existing file response", legacyStatus, legacyBody)
	}
}

func TestSessionsAPI_PreviewFileServesCanonicalAttachmentWithoutWorkspace(t *testing.T) {
	dataDir := t.TempDir()
	workspace := filepath.Join(t.TempDir(), "ao-1")
	if err := os.MkdirAll(workspace, 0o750); err != nil {
		t.Fatal(err)
	}
	want := []byte("durable-image-bytes")
	store := attachmentstore.New(dataDir)
	if err := store.Put(context.Background(), "ao-1", workspace, "attachment-durable.png", want); err != nil {
		t.Fatalf("Put attachment: %v", err)
	}
	if err := os.RemoveAll(workspace); err != nil {
		t.Fatal(err)
	}

	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata = domain.SessionMetadata{WorkspacePath: workspace}
	svc.sessions["ao-1"] = session
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(
		config.Config{DataDir: dataDir}, log, nil, httpd.APIDeps{Sessions: svc}, httpd.ControlDeps{},
	))
	t.Cleanup(srv.Close)

	body, status, _ := doRequest(t, srv, http.MethodGet,
		"/api/v1/sessions/ao-1/preview/files/.ao/attachments/attachment-durable.png?cache-bust=1", "")
	if status != http.StatusOK {
		t.Fatalf("canonical attachment response = %d, body=%s", status, body)
	}
	if !bytes.Equal(body, want) {
		t.Fatalf("canonical attachment body = %q, want %q", body, want)
	}
}

func TestSessionsAPI_PreviewFileDoesNotCrossSessionThroughCanonicalSymlink(t *testing.T) {
	dataDir := t.TempDir()
	workspace := t.TempDir()
	name := "attachment-private.png"
	store := attachmentstore.New(dataDir)
	if err := store.Put(context.Background(), "ao-1", workspace, name, []byte("session-one-bytes")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("ao-1", filepath.Join(dataDir, "attachments", "ao-2")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	svc := newFakeSessionService()
	second := svc.sessions["ao-1"]
	second.ID = "ao-2"
	second.Metadata.WorkspacePath = t.TempDir()
	svc.sessions[second.ID] = second
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(
		config.Config{DataDir: dataDir}, log, nil, httpd.APIDeps{Sessions: svc}, httpd.ControlDeps{},
	))
	t.Cleanup(srv.Close)

	body, status, _ := doRequest(t, srv, http.MethodGet,
		"/api/v1/sessions/ao-2/preview/files/.ao/attachments/"+name, "")
	if status != http.StatusNotFound || !bytes.Contains(body, []byte(`"code":"PREVIEW_FILE_NOT_FOUND"`)) {
		t.Fatalf("cross-session preview = %d, %s; want PREVIEW_FILE_NOT_FOUND", status, body)
	}
}

type preparationAttachmentSessionService struct {
	*fakeSessionService
	preparations map[domain.SessionID]domain.SessionRecord
}

func (s *preparationAttachmentSessionService) GetAttachmentRecord(ctx context.Context, id domain.SessionID) (domain.SessionRecord, error) {
	if rec, ok := s.preparations[id]; ok {
		return rec, nil
	}
	return s.GetRecord(ctx, id)
}

func TestSessionsAPI_PreviewFileServesPreparedSessionAttachmentsOnly(t *testing.T) {
	dataDir := t.TempDir()
	workspace := t.TempDir()
	want := []byte("\x89PNG\r\n\x1a\nprepared-image")
	store := attachmentstore.New(dataDir)
	if err := store.Put(context.Background(), "ao-prep", workspace, "attachment-1.png", want); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspace, "secret.txt"), []byte("nope"), 0o600); err != nil {
		t.Fatal(err)
	}

	svc := &preparationAttachmentSessionService{
		fakeSessionService: newFakeSessionService(),
		preparations: map[domain.SessionID]domain.SessionRecord{
			"ao-prep": {
				ID:                "ao-prep",
				IsTaskPreparation: true,
				Metadata:          domain.SessionMetadata{WorkspacePath: workspace},
			},
		},
	}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(
		config.Config{DataDir: dataDir}, log, nil, httpd.APIDeps{Sessions: svc}, httpd.ControlDeps{},
	))
	t.Cleanup(srv.Close)

	body, status, _ := doRequest(t, srv, http.MethodGet,
		"/api/v1/sessions/ao-prep/preview/files/.ao/attachments/attachment-1.png", "")
	if status != http.StatusOK {
		t.Fatalf("prepared attachment preview = %d, body=%s", status, body)
	}
	if !bytes.Equal(body, want) {
		t.Fatalf("prepared attachment body = %q, want %q", body, want)
	}

	otherBody, otherStatus, _ := doRequest(t, srv, http.MethodGet,
		"/api/v1/sessions/ao-prep/preview/files/secret.txt", "")
	if otherStatus != http.StatusNotFound || !bytes.Contains(otherBody, []byte(`"code":"SESSION_NOT_FOUND"`)) {
		t.Fatalf("non-attachment file on preparation = %d, %s; want SESSION_NOT_FOUND", otherStatus, otherBody)
	}
}

func TestSessionsAPI_PreviewOriginErrorContract(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	if err := os.WriteFile(filepath.Join(workspace, "index.html"), []byte("preview"), 0o644); err != nil {
		t.Fatalf("write index: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)
	validURL := mustPreviewFileURL(t, srv, "ao-1", "index.html")

	tests := []struct {
		name       string
		method     string
		previewURL string
		path       string
		wantStatus int
		wantCode   string
		wantAllow  string
	}{
		{name: "method", method: http.MethodPost, previewURL: validURL, path: "/", wantStatus: http.StatusMethodNotAllowed, wantCode: "METHOD_NOT_ALLOWED", wantAllow: "GET, HEAD"},
		{name: "unknown session", method: http.MethodGet, previewURL: mustPreviewFileURL(t, srv, "ao-missing", "index.html"), path: "/", wantStatus: http.StatusNotFound, wantCode: "SESSION_NOT_FOUND"},
		{name: "missing asset", method: http.MethodGet, previewURL: validURL, path: "/missing.css", wantStatus: http.StatusNotFound, wantCode: "PREVIEW_FILE_NOT_FOUND"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			body, status, headers := doPreviewOriginMethod(t, srv, tc.method, tc.previewURL, tc.path)
			if status != tc.wantStatus {
				t.Fatalf("status = %d, want %d; body=%s", status, tc.wantStatus, body)
			}
			if got := headers.Get("Allow"); got != tc.wantAllow {
				t.Fatalf("Allow = %q, want %q", got, tc.wantAllow)
			}
			var got struct {
				Code      string `json:"code"`
				RequestID string `json:"requestId"`
			}
			mustJSON(t, body, &got)
			if got.Code != tc.wantCode || got.RequestID == "" {
				t.Fatalf("error = %#v, want code %q and requestId", got, tc.wantCode)
			}
		})
	}

	empty := t.TempDir()
	s = svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: empty}
	svc.sessions["ao-1"] = s
	body, status, _ := doPreviewOriginRequest(t, srv, validURL, "/")
	assertErrorCode(t, body, status, http.StatusNotFound, "NO_PREVIEW_ENTRY")
}

func TestSessionsAPI_ArtifactMediaETagTracksRapidReplacements(t *testing.T) {
	for _, name := range []string{"image.png", "video.webm", "audio.mp3"} {
		t.Run(name, func(t *testing.T) {
			srv, root := artifactFileServer(t, map[string]string{name: "first clip"})
			file := filepath.Join(root, name)
			modified := time.Date(2026, time.October, 17, 12, 0, 0, 100_000_000, time.UTC)
			write := func(content string, stamp time.Time) {
				t.Helper()
				if err := os.WriteFile(file, []byte(content), 0o600); err != nil {
					t.Fatal(err)
				}
				if err := os.Chtimes(file, stamp, stamp); err != nil {
					t.Fatal(err)
				}
			}
			get := func(headers map[string]string) (*http.Response, string) {
				t.Helper()
				req, err := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions/ao-1/preview/files/"+name+"?source=artifact&raw=true", nil)
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("Origin", "http://localhost:5173")
				for key, value := range headers {
					req.Header.Set(key, value)
				}
				resp, err := srv.Client().Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()
				body, err := io.ReadAll(resp.Body)
				if err != nil {
					t.Fatal(err)
				}
				return resp, string(body)
			}

			write("first clip", modified)
			first, body := get(nil)
			etag, lastModified := first.Header.Get("ETag"), first.Header.Get("Last-Modified")
			if first.StatusCode != http.StatusOK || body != "first clip" || etag == "" || lastModified == "" {
				t.Fatalf("initial response: status=%d body=%q headers=%v", first.StatusCode, body, first.Header)
			}
			if first.Header.Get("Access-Control-Allow-Origin") != "http://localhost:5173" || first.Header.Get("Access-Control-Expose-Headers") != "ETag, Content-Length, Content-Range, Accept-Ranges" {
				t.Fatalf("ETag must be readable by the renderer: headers=%v", first.Header)
			}
			if first.Header.Get("Cache-Control") != "private, no-cache" {
				t.Fatalf("metadata refreshes must revalidate: headers=%v", first.Header)
			}
			if unchanged, body := get(map[string]string{"If-None-Match": etag}); unchanged.StatusCode != http.StatusNotModified || body != "" || unchanged.Header.Get("ETag") != etag {
				t.Fatalf("unchanged response: status=%d body=%q headers=%v", unchanged.StatusCode, body, unchanged.Header)
			}
			for _, replacement := range []string{"other clip", "a longer replacement clip"} {
				// First change only subsecond mtime, then only size, within one HTTP second.
				write(replacement, modified.Add(time.Millisecond))
				fresh, body := get(map[string]string{"If-None-Match": etag, "If-Modified-Since": lastModified})
				freshETag := fresh.Header.Get("ETag")
				if fresh.StatusCode != http.StatusOK || body != replacement || freshETag == "" || freshETag == etag || fresh.Header.Get("Last-Modified") != lastModified {
					t.Fatalf("same-second replacement: status=%d body=%q oldTag=%q headers=%v", fresh.StatusCode, body, etag, fresh.Header)
				}
				etag = freshETag
			}
			ranged, body := get(map[string]string{"Range": "bytes=2-5", "If-Range": etag})
			if ranged.StatusCode != http.StatusPartialContent || body != "long" || ranged.Header.Get("ETag") != etag {
				t.Fatalf("media range: status=%d body=%q headers=%v", ranged.StatusCode, body, ranged.Header)
			}
		})
	}
}

func TestSessionsAPI_ArtifactRawAPIStaysInsideArtifactDirectory(t *testing.T) {
	workspace, artifacts := t.TempDir(), t.TempDir()
	for _, file := range []struct{ root, name, content string }{
		{workspace, "report.md", "workspace collision"},
		{workspace, "workspace-only.md", "workspace secret"},
		{artifacts, "report.md", "# Artifact source"},
		{filepath.Dir(artifacts), "secret.md", "outside secret"},
	} {
		if err := os.WriteFile(filepath.Join(file.root, file.name), []byte(file.content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	symlinkErr := os.Symlink(filepath.Join(workspace, "workspace-only.md"), filepath.Join(artifacts, "escape.md"))
	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace, ArtifactDir: artifacts}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)
	for _, tc := range []struct {
		path       string
		wantStatus int
	}{
		{"report.md", http.StatusOK},
		{"workspace-only.md", http.StatusNotFound},
		{"escape.md", http.StatusNotFound},
		{"../secret.md", http.StatusNotFound},
		{"%2e%2e/secret.md", http.StatusNotFound},
		{"%2e%2e%2fsecret.md", http.StatusNotFound},
		{"%2e%2e%5csecret.md", http.StatusNotFound},
	} {
		t.Run(tc.path, func(t *testing.T) {
			if tc.path == "escape.md" && symlinkErr != nil {
				t.Skipf("symlinks unavailable: %v", symlinkErr)
			}
			body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/"+tc.path+"?source=artifact&raw=true", "")
			if status != tc.wantStatus {
				t.Fatalf("status = %d, want %d; body=%s", status, tc.wantStatus, body)
			}
			if status == http.StatusNotFound {
				assertErrorCode(t, body, status, http.StatusNotFound, "PREVIEW_FILE_NOT_FOUND")
			}
			if status == http.StatusOK && string(body) != "# Artifact source" {
				t.Fatalf("expected raw artifact Markdown, got %q", body)
			}
			if bytes.Contains(body, []byte("workspace secret")) || bytes.Contains(body, []byte("workspace collision")) || bytes.Contains(body, []byte("outside secret")) {
				t.Fatalf("artifact API leaked workspace content: %s", body)
			}
		})
	}
}

// Match encodeURIComponent's wire encoding, which differs from Go's path
// escaping for these names and makes chi route using URL.RawPath.
func TestSessionsAPI_PreviewAPIEncodedFilenames(t *testing.T) {
	workspace, artifacts := t.TempDir(), t.TempDir()
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata = domain.SessionMetadata{WorkspacePath: workspace, ArtifactDir: artifacts}
	svc.sessions["ao-1"] = session
	srv := newSessionTestServer(t, svc)
	for _, tc := range []struct{ name, escaped string }{
		{"report (1).md", "report%20(1).md"},
		{"Q&A.md", "Q%26A.md"},
		{"a+b.md", "a%2Bb.md"},
		{"chart@2x.md", "chart%402x.md"},
		{"notes, v2.md", "notes%2C%20v2.md"},
		{"10:00 notes.md", "10%3A00%20notes.md"},
		{"it's done.md", "it's%20done.md"},
		{"literal%20name.md", "literal%2520name.md"},
		{"literal%20+a.md", "literal%2520%2Ba.md"},
		{"café.md", "caf%C3%A9.md"},
		{"hash#.md", "hash%23.md"},
		{"question?.md", "question%3F.md"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if runtime.GOOS == "windows" && strings.ContainsAny(tc.name, ":?") {
				t.Skip("filename is not supported on Windows")
			}
			for _, root := range []struct{ name, path, query string }{
				{"workspace", workspace, ""}, {"artifact", artifacts, "&source=artifact"},
			} {
				t.Run(root.name, func(t *testing.T) {
					want := "# " + root.name + " " + tc.name
					if err := os.WriteFile(filepath.Join(root.path, tc.name), []byte(want), 0o644); err != nil {
						t.Fatal(err)
					}
					body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/"+tc.escaped+"?raw=true"+root.query, "")
					if status != http.StatusOK || string(body) != want {
						t.Fatalf("status=%d body=%q, want raw %q", status, body, want)
					}
				})
			}
		})
	}
}

func TestSessionsAPI_PreviewRoutesRejectSymlinkOutsideWorkspace(t *testing.T) {
	workspace := t.TempDir()
	outside := filepath.Join(t.TempDir(), "secret.css")
	if err := os.WriteFile(filepath.Join(workspace, "index.html"), []byte("preview"), 0o644); err != nil {
		t.Fatalf("write index: %v", err)
	}
	if err := os.WriteFile(outside, []byte("must-not-leak"), 0o644); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	link := filepath.Join(workspace, "escape.css")
	if err := os.Symlink(outside, link); err != nil {
		t.Skipf("symlinks unavailable on this platform: %v", err)
	}

	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace, ArtifactDir: workspace}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)
	previewURL := mustPreviewFileURL(t, srv, "ao-1", "index.html")

	for _, tc := range []struct {
		name string
		do   func() ([]byte, int, http.Header)
	}{
		{name: "isolated origin", do: func() ([]byte, int, http.Header) {
			return doPreviewOriginRequest(t, srv, previewURL, "/escape.css")
		}},
		{name: "artifact API route", do: func() ([]byte, int, http.Header) {
			return doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/escape.css?source=artifact", "")
		}},
		{name: "legacy route", do: func() ([]byte, int, http.Header) {
			return doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/escape.css", "")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body, status, _ := tc.do()
			assertErrorCode(t, body, status, http.StatusNotFound, "PREVIEW_FILE_NOT_FOUND")
			if strings.Contains(string(body), "must-not-leak") {
				t.Fatalf("response leaked file outside workspace: %s", body)
			}
		})
	}
}

func mustPreviewFileURL(t *testing.T, srv *httptest.Server, id domain.SessionID, entry string) string {
	t.Helper()
	raw, err := previewutil.FileURL(srv.URL, id, entry)
	if err != nil {
		t.Fatalf("FileURL: %v", err)
	}
	return raw
}

func TestSessionsAPI_PreviewOriginsIsolateConcurrentSessionsAndSurviveRouterRestart(t *testing.T) {
	svc := newFakeSessionService()
	previewURLs := make(map[domain.SessionID]string)
	for _, tc := range []struct {
		id      domain.SessionID
		content string
	}{{id: "ao-1", content: "session-one"}, {id: "ao-2", content: "session-two"}} {
		workspace := t.TempDir()
		if err := os.WriteFile(filepath.Join(workspace, "index.html"), []byte(`<link rel="stylesheet" href="/theme.css">`), 0o644); err != nil {
			t.Fatalf("write index: %v", err)
		}
		if err := os.WriteFile(filepath.Join(workspace, "theme.css"), []byte(tc.content), 0o644); err != nil {
			t.Fatalf("write theme: %v", err)
		}
		s := domain.Session{SessionRecord: domain.SessionRecord{ID: tc.id, Kind: domain.KindWorker}}
		s.Metadata = domain.SessionMetadata{WorkspacePath: workspace}
		svc.sessions[tc.id] = s
	}

	srv := newSessionTestServer(t, svc)
	for id := range svc.sessions {
		body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/"+string(id)+"/preview", `{}`)
		if status != http.StatusOK {
			t.Fatalf("set preview %s = %d, want 200; body=%s", id, status, body)
		}
		var resp struct {
			Session struct {
				PreviewURL string `json:"previewUrl"`
			} `json:"session"`
		}
		mustJSON(t, body, &resp)
		previewURLs[id] = resp.Session.PreviewURL
	}

	for id, want := range map[domain.SessionID]string{"ao-1": "session-one", "ao-2": "session-two"} {
		body, status, _ := doPreviewOriginRequest(t, srv, previewURLs[id], "/theme.css")
		if status != http.StatusOK || string(body) != want {
			t.Fatalf("session %s asset = %d, %q; want 200, %q", id, status, body, want)
		}
	}

	// A new router has no in-memory preview registry. The persisted URL and
	// session workspace are sufficient to reconstruct the same virtual root.
	restarted := newSessionTestServer(t, svc)
	body, status, _ := doPreviewOriginRequest(t, restarted, previewURLs["ao-1"], "/theme.css")
	if status != http.StatusOK || string(body) != "session-one" {
		t.Fatalf("asset after router restart = %d, %q; want 200, session-one", status, body)
	}
}

func TestSessionsAPI_SetPreviewAbsoluteWorkspaceFileUsesConfinedOrigin(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	file := filepath.Join(workspace, "implementation_plan.html")
	if err := os.WriteFile(file, []byte(`<html>workspace preview</html>`), 0o644); err != nil {
		t.Fatalf("write file: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata.WorkspacePath = workspace
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/preview", `{"url":`+strconv.Quote(file)+`}`)
	if status != http.StatusOK {
		t.Fatalf("set preview = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			PreviewURL string `json:"previewUrl"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)
	parsed, err := url.Parse(resp.Session.PreviewURL)
	if err != nil {
		t.Fatalf("parse preview url: %v", err)
	}
	if parsed.Scheme != "http" || !strings.HasPrefix(parsed.Hostname(), "ao-preview.") {
		t.Fatalf("previewUrl = %q, want confined preview origin", resp.Session.PreviewURL)
	}
	previewBody, previewStatus, _ := doPreviewOriginRequest(t, srv, resp.Session.PreviewURL, "/")
	if previewStatus != http.StatusOK || string(previewBody) != `<html>workspace preview</html>` {
		t.Fatalf("workspace preview = %d, %q; want 200 and workspace file", previewStatus, previewBody)
	}
}

func TestSessionsAPI_SetPreviewAbsoluteArtifactFileUsesArtifactOrigin(t *testing.T) {
	svc := newFakeSessionService()
	workspace, artifacts := t.TempDir(), t.TempDir()
	report := filepath.Join(artifacts, "q3", "report.html")
	notes := filepath.Join(artifacts, "notes.md")
	if err := os.MkdirAll(filepath.Dir(report), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(report, []byte(`<html>artifact report</html>`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(notes, []byte("# Review notes\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace, ArtifactDir: artifacts}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	setPreview := func(target string) string {
		t.Helper()
		body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/preview", `{"url":`+strconv.Quote(target)+`}`)
		if status != http.StatusOK {
			t.Fatalf("set preview %q = %d, want 200; body=%s", target, status, body)
		}
		var resp struct {
			Session struct {
				PreviewURL string `json:"previewUrl"`
			} `json:"session"`
		}
		mustJSON(t, body, &resp)
		return resp.Session.PreviewURL
	}

	reportURLPath := filepath.ToSlash(report)
	if filepath.VolumeName(report) != "" {
		reportURLPath = "/" + reportURLPath
	}
	for _, target := range []string{report, (&url.URL{Scheme: "file", Path: reportURLPath}).String()} {
		previewURL := setPreview(target)
		parsed, err := url.Parse(previewURL)
		if err != nil {
			t.Fatalf("parse preview url: %v", err)
		}
		if !strings.HasPrefix(parsed.Hostname(), "ao-preview-artifact.") || parsed.Path != "/q3/report.html" {
			t.Fatalf("previewUrl for %q = %q, want artifact origin at /q3/report.html", target, previewURL)
		}
		body, status, _ := doPreviewOriginRequest(t, srv, previewURL, parsed.Path)
		if status != http.StatusOK || string(body) != `<html>artifact report</html>` {
			t.Fatalf("artifact preview = %d, %q; want 200 and the artifact file", status, body)
		}
	}

	notesURL := setPreview(notes)
	body, status, _ := doPreviewOriginRequest(t, srv, notesURL, "/notes.md")
	if status != http.StatusOK || !bytes.Contains(body, []byte("Review notes</h1>")) {
		t.Fatalf("markdown artifact preview = %d, %q; want rendered Markdown", status, body)
	}

	outside := filepath.Join(t.TempDir(), "outside.html")
	if err := os.WriteFile(outside, []byte("outside"), 0o644); err != nil {
		t.Fatal(err)
	}
	escape := filepath.Join(artifacts, "escape.html")
	if err := os.Symlink(outside, escape); err != nil {
		if runtime.GOOS == "windows" || errors.Is(err, os.ErrPermission) {
			t.Skipf("symlinks unavailable: %v", err)
		}
		t.Fatalf("create symlink escape: %v", err)
	}
	body, status, _ = doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/preview", `{"url":`+strconv.Quote(escape)+`}`)
	if status != http.StatusForbidden || !bytes.Contains(body, []byte(`"code":"PREVIEW_FILE_OUTSIDE_WORKSPACE"`)) {
		t.Fatalf("set artifact symlink escape = %d, body=%s; want 403", status, body)
	}
}

func TestSessionsAPI_SetPreviewRejectsAbsoluteFilesOutsideWorkspace(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.html")
	if err := os.WriteFile(outside, []byte("outside"), 0o644); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata.WorkspacePath = workspace
	s.Metadata.PreviewURL = "http://localhost:4321/docs"
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	fileURLPath := filepath.ToSlash(outside)
	if filepath.VolumeName(outside) != "" {
		fileURLPath = "/" + fileURLPath
	}
	fileURL := (&url.URL{Scheme: "file", Path: fileURLPath}).String()
	for _, target := range []string{outside, fileURL} {
		body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/preview", `{"url":`+strconv.Quote(target)+`}`)
		if status != http.StatusForbidden || !bytes.Contains(body, []byte(`"code":"PREVIEW_FILE_OUTSIDE_WORKSPACE"`)) {
			t.Fatalf("set outside preview %q = %d, body=%s; want 403 workspace error", target, status, body)
		}
	}
	if got := svc.sessions["ao-1"].Metadata.PreviewURL; got != "http://localhost:4321/docs" {
		t.Fatalf("persisted previewUrl = %q, want existing target preserved", got)
	}
}

func TestSessionsAPI_SetPreviewRejectsRelativeParentTraversal(t *testing.T) {
	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata.WorkspacePath = t.TempDir()
	s.Metadata.PreviewURL = "http://localhost:4321/docs"
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	for _, target := range []string{"../README.md", "docs/../../README.md", `..\README.md`} {
		body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/preview", `{"url":`+strconv.Quote(target)+`}`)
		if status != http.StatusForbidden || !bytes.Contains(body, []byte(`"code":"PREVIEW_FILE_OUTSIDE_WORKSPACE"`)) {
			t.Fatalf("set parent traversal preview %q = %d, body=%s; want 403 workspace error", target, status, body)
		}
	}
	if got := svc.sessions["ao-1"].Metadata.PreviewURL; got != "http://localhost:4321/docs" {
		t.Fatalf("persisted previewUrl = %q, want existing target preserved", got)
	}
}

func TestSessionsAPI_SetPreviewRejectsWorkspaceSymlinkEscape(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	outside := filepath.Join(t.TempDir(), "outside.html")
	if err := os.WriteFile(outside, []byte("outside"), 0o644); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	escape := filepath.Join(workspace, "escape.html")
	if err := os.Symlink(outside, escape); err != nil {
		if runtime.GOOS == "windows" || errors.Is(err, os.ErrPermission) {
			t.Skipf("symlinks unavailable: %v", err)
		}
		t.Fatalf("create symlink escape: %v", err)
	}
	s := svc.sessions["ao-1"]
	s.Metadata.WorkspacePath = workspace
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/preview", `{"url":`+strconv.Quote(escape)+`}`)
	if status != http.StatusForbidden || !bytes.Contains(body, []byte(`"code":"PREVIEW_FILE_OUTSIDE_WORKSPACE"`)) {
		t.Fatalf("set symlink escape = %d, body=%s; want 403 workspace error", status, body)
	}
}

func TestSessionsAPI_SetPreviewMissingOrMalformedFileFailsWithoutOverwriting(t *testing.T) {
	svc := newFakeSessionService()
	workspace := t.TempDir()
	missing := filepath.Join(workspace, "implmentation_plan.html")
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: workspace, PreviewURL: "http://localhost:4321/docs"}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	for _, testCase := range []struct {
		target               string
		requireWorkspaceFile bool
	}{
		{target: missing},
		{target: "file:///%"},
		{target: "reports/missing.html", requireWorkspaceFile: true},
	} {
		body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/preview", `{"url":`+strconv.Quote(testCase.target)+`,"requireWorkspaceFile":`+strconv.FormatBool(testCase.requireWorkspaceFile)+`}`)
		if status != http.StatusNotFound || !bytes.Contains(body, []byte(`"code":"PREVIEW_FILE_NOT_FOUND"`)) {
			t.Fatalf("set unavailable file preview %q = %d, want 404; body=%s", testCase.target, status, body)
		}
	}
	if got := svc.sessions["ao-1"].Metadata.PreviewURL; got != "http://localhost:4321/docs" {
		t.Fatalf("persisted previewUrl = %q, want existing target preserved", got)
	}
}

func TestSessionsAPI_SetPreviewBumpsRevisionOnSameURL(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	readRevision := func() int64 {
		body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/preview", `{"url":"http://localhost:5173/"}`)
		if status != http.StatusOK {
			t.Fatalf("set preview = %d, want 200; body=%s", status, body)
		}
		var resp struct {
			Session struct {
				PreviewRevision int64 `json:"previewRevision"`
			} `json:"session"`
		}
		mustJSON(t, body, &resp)
		return resp.Session.PreviewRevision
	}
	first := readRevision()
	second := readRevision()
	if second <= first {
		t.Fatalf("revision did not advance on same-URL re-run: first=%d second=%d", first, second)
	}
}

func TestSessionsAPI_ClearPreviewResetsURL(t *testing.T) {
	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{PreviewURL: "http://localhost:5173/"}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "DELETE", "/api/v1/sessions/ao-1/preview", "")
	if status != http.StatusOK {
		t.Fatalf("clear preview = %d, want 200; body=%s", status, body)
	}
	var resp struct {
		Session struct {
			PreviewURL string `json:"previewUrl"`
		} `json:"session"`
	}
	mustJSON(t, body, &resp)
	if resp.Session.PreviewURL != "" {
		t.Fatalf("response previewUrl = %q, want empty after clear", resp.Session.PreviewURL)
	}
	if got := svc.sessions["ao-1"].Metadata.PreviewURL; got != "" {
		t.Fatalf("persisted previewUrl = %q, want empty after clear", got)
	}
}

func TestSessionsAPI_ClearPreviewNotFound(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())

	body, status, _ := doRequest(t, srv, "DELETE", "/api/v1/sessions/missing-1/preview", "")
	assertErrorCode(t, body, status, http.StatusNotFound, "SESSION_NOT_FOUND")
}

func TestSessionsAPI_ManagedPreviewStartsExactApplicationAndPersistsTarget(t *testing.T) {
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.WorkspacePath = t.TempDir()
	svc.sessions["ao-1"] = session
	managed := &fakeManagedPreviewServer{status: previewserver.Status{
		State:         previewserver.StateReady,
		Configuration: "web",
		TargetKind:    previewserver.TargetApp,
		URL:           "http://127.0.0.1:43123/",
		Port:          43123,
		Logs:          []string{"ready"},
	}}
	srv := newSessionTestServerWithPreview(t, svc, managed)

	body, status, _ := doRequest(
		t,
		srv,
		http.MethodPost,
		"/api/v1/sessions/ao-1/preview/server",
		`{"configuration":"web"}`,
	)
	if status != http.StatusOK || !containsAll(body, `"state":"ready"`, `"configuration":"web"`, `"targetKind":"app"`) {
		t.Fatalf("start managed preview = %d body=%s", status, body)
	}
	if managed.startName != "web" || managed.startWorkspace != session.Metadata.WorkspacePath {
		t.Fatalf("start args = name %q workspace %q", managed.startName, managed.startWorkspace)
	}
	if got := svc.sessions["ao-1"].Metadata.PreviewURL; got != managed.status.URL {
		t.Fatalf("persisted preview URL = %q, want %q", got, managed.status.URL)
	}
}

func TestSessionsAPI_ManagedPreviewReceivesProjectEnv(t *testing.T) {
	svc := newFakeSessionService()
	managed := &fakeManagedPreviewServer{status: previewserver.Status{State: previewserver.StateReady, TargetKind: previewserver.TargetAPI}}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Sessions: svc, Projects: previewProjectManager{env: map[string]string{"PROJECT_TOKEN": "preview-value"}},
		PreviewServer: managed, SessionCapabilities: allowSessionCapability{},
	}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	_, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/preview/server", `{}`)
	if status != http.StatusOK || managed.startEnv["PROJECT_TOKEN"] != "preview-value" {
		t.Fatalf("preview project env missing, status=%d", status)
	}
}

func TestSessionsAPI_ManagedPreviewCompressesUncompressedText(t *testing.T) {
	module := strings.Repeat("export const value = 'remote preview module';\n", 100)
	oversized := strings.Repeat("a", 4<<20+1) // one byte over the 4 MiB cap
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/streamed.js": // no announced length: chunked, possibly a stream
			w.Header().Set("Content-Type", "text/javascript")
			_, _ = io.WriteString(w, module)
			return
		case "/oversized.js":
			w.Header().Set("Content-Type", "text/javascript")
			w.Header().Set("Content-Length", strconv.Itoa(len(oversized)))
			_, _ = io.WriteString(w, oversized)
			return
		case "/ranged.js":
			w.Header().Set("Content-Type", "text/javascript")
			http.ServeContent(w, r, "ranged.js", time.Time{}, strings.NewReader(module))
			return
		case "/mod.js":
			w.Header().Set("Content-Type", "text/javascript")
			w.Header().Set("ETag", `"v1"`)
		case "/tiny.js":
			w.Header().Set("Content-Type", "text/javascript")
			w.Header().Set("Content-Length", "11")
			_, _ = io.WriteString(w, "export {};\n")
			return
		case "/events":
			w.Header().Set("Content-Type", "text/event-stream")
		case "/encoded.js":
			w.Header().Set("Content-Type", "text/javascript")
			w.Header().Set("Content-Encoding", "br")
		case "/image.png":
			w.Header().Set("Content-Type", "image/png")
		}
		// Announced, as a Vite module's is.
		w.Header().Set("Content-Length", strconv.Itoa(len(module)))
		_, _ = io.WriteString(w, module)
	}))
	t.Cleanup(app.Close)
	parsed, _ := url.Parse(app.URL)
	port, _ := strconv.Atoi(parsed.Port())
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.PreviewURL = app.URL + "/"
	svc.sessions["ao-1"] = session
	managed := &fakeManagedPreviewServer{status: previewserver.Status{State: previewserver.StateReady, TargetKind: previewserver.TargetApp, URL: session.Metadata.PreviewURL, Port: port}}
	srv := newSessionTestServerWithPreview(t, svc, managed)
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	get := func(path, acceptEncoding, byteRange string) (*http.Response, []byte) {
		t.Helper()
		request, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions/ao-1/preview/app"+path, nil)
		request.Header.Set("Authorization", "Bearer host-password")
		if acceptEncoding != "" {
			request.Header.Set("Accept-Encoding", acceptEncoding)
		}
		if byteRange != "" {
			request.Header.Set("Range", byteRange)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = response.Body.Close() }()
		body, _ := io.ReadAll(response.Body)
		return response, body
	}

	for range 2 { // the second reuses the pooled compressor
		response, body := get("/mod.js", "gzip, deflate, br, zstd", "")
		if response.Header.Get("Content-Encoding") != "gzip" || response.Header.Get("ETag") != `W/"v1"` {
			t.Fatalf("module headers = %v, want gzip with a weak ETag", response.Header)
		}
		// Its headers carry the gzip's own length: the module was compressed
		// whole before the client read a byte, so no compressor waits on it.
		if response.ContentLength != int64(len(body)) {
			t.Fatalf("gzip module announced %d bytes and sent %d", response.ContentLength, len(body))
		}
		reader, err := gzip.NewReader(bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		decoded, _ := io.ReadAll(reader)
		if string(decoded) != module || len(body) >= len(module)/4 {
			t.Fatalf("decoded %d of %d bytes from %d compressed", len(decoded), len(module), len(body))
		}
	}
	for _, tc := range []struct{ path, acceptEncoding, byteRange, encoding string }{
		{"/mod.js", "", "", ""},
		{"/mod.js", "gzip;q=0, br", "", ""},
		{"/mod.js", "gzip;q=0.0, br", "", ""},
		{"/mod.js", "br, GZIP; Q=0.000", "", ""},
		{"/mod.js", "br, gzip;q=0.5", "", "gzip"},
		{"/mod.js", "gzip", "bytes=0-2047", ""}, // range offsets count uncompressed bytes
		{"/ranged.js", "gzip", "bytes=0-2047", ""},
		{"/streamed.js", "gzip", "", ""},
		{"/tiny.js", "gzip", "", ""},
		{"/oversized.js", "gzip", "", ""},
		{"/events", "gzip", "", ""},
		{"/encoded.js", "gzip", "", "br"},
		{"/image.png", "gzip", "", ""},
	} {
		if response, _ := get(tc.path, tc.acceptEncoding, tc.byteRange); response.Header.Get("Content-Encoding") != tc.encoding {
			t.Errorf("%s with Accept-Encoding %q, Range %q: Content-Encoding %q, want %q", tc.path, tc.acceptEncoding, tc.byteRange, response.Header.Get("Content-Encoding"), tc.encoding)
		}
	}
	if response, body := get("/ranged.js", "gzip", "bytes=0-2047"); response.StatusCode != http.StatusPartialContent || string(body) != module[:2048] {
		t.Errorf("ranged module = %d with %d bytes, want 206 with the first 2048 as sent", response.StatusCode, len(body))
	}
}

// A streamed body (SSR, RSC payloads, token streams) announces no length. Each
// write reaches a client that accepts gzip as the dev server makes it, not
// once gzip has 64 KiB or the end.
func TestSessionsAPI_ManagedPreviewStreamsWithoutHoldingBack(t *testing.T) {
	release := make(chan struct{})
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", r.URL.Query().Get("type"))
		_, _ = io.WriteString(w, strings.Repeat("first ", 400)+"\n")
		w.(http.Flusher).Flush()
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(app.Close)
	t.Cleanup(func() { close(release) })
	parsed, _ := url.Parse(app.URL)
	port, _ := strconv.Atoi(parsed.Port())
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.PreviewURL = app.URL + "/"
	svc.sessions["ao-1"] = session
	managed := &fakeManagedPreviewServer{status: previewserver.Status{State: previewserver.StateReady, TargetKind: previewserver.TargetApp, URL: session.Metadata.PreviewURL, Port: port}}
	srv := newSessionTestServerWithPreview(t, svc, managed)
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	for _, contentType := range []string{"text/html; charset=utf-8", "text/x-component", "text/plain; charset=utf-8", "application/x-ndjson", "text/event-stream"} {
		request, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions/ao-1/preview/app/stream?type="+url.QueryEscape(contentType), nil)
		request.Header.Set("Authorization", "Bearer host-password")
		request.Header.Set("Accept-Encoding", "gzip")
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		first := make(chan string, 1)
		go func() {
			line, _ := bufio.NewReader(response.Body).ReadString('\n')
			first <- line
		}()
		select {
		case line := <-first:
			if !strings.HasPrefix(line, "first ") || response.Header.Get("Content-Encoding") != "" {
				t.Errorf("%s: first line %.20q with Content-Encoding %q, want it as written", contentType, line, response.Header.Get("Content-Encoding"))
			}
		case <-time.After(5 * time.Second):
			t.Errorf("%s: first write held back while the stream stays open", contentType)
		}
		_ = response.Body.Close()
	}
}

// A dev server that dies mid-module must fail the request. A response that
// ends cleanly would hand the browser a shorter module, which it caches.
func TestSessionsAPI_ManagedPreviewAbortsACutModule(t *testing.T) {
	random := make([]byte, 256<<10)
	_, _ = rand.Read(random)
	module := hex.EncodeToString(random) // 512 KiB announced, half of it sent
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		w.Header().Set("Content-Length", strconv.Itoa(len(module)))
		_, _ = io.WriteString(w, module[:len(module)/2])
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler) // the dev server dies
	}))
	t.Cleanup(app.Close)
	parsed, _ := url.Parse(app.URL)
	port, _ := strconv.Atoi(parsed.Port())
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.PreviewURL = app.URL + "/"
	svc.sessions["ao-1"] = session
	managed := &fakeManagedPreviewServer{status: previewserver.Status{State: previewserver.StateReady, TargetKind: previewserver.TargetApp, URL: session.Metadata.PreviewURL, Port: port}}
	srv := newSessionTestServerWithPreview(t, svc, managed)
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	request, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions/ao-1/preview/app/mod.js", nil)
	request.Header.Set("Accept-Encoding", "gzip")
	response, err := client.Do(request)
	var body []byte
	if err == nil {
		body, err = io.ReadAll(response.Body)
		_ = response.Body.Close()
	}
	if err == nil {
		t.Errorf("the cut module arrived as a whole %d-byte response", len(body))
	}
	if reader, gzipErr := gzip.NewReader(bytes.NewReader(body)); gzipErr == nil {
		if decoded, gzipErr := io.ReadAll(reader); gzipErr == nil {
			t.Errorf("the cut module's gzip stream ends cleanly after %d of %d bytes", len(decoded), len(module))
		}
	}
}

// ReverseProxy flushes every write of a body it has no length for, and gzip
// writes a few hundred bytes at a time: a compressed module must still go out
// in large writes, not as a thousand small frames.
func TestSessionsAPI_ManagedPreviewWritesCompressedModulesInLargePieces(t *testing.T) {
	var source strings.Builder
	for i := 0; source.Len() < 1<<20; i++ {
		source.WriteString("export function handle" + strconv.Itoa(i) + "(event) { return dispatch(\"" + strconv.Itoa(i*7919) + "\", event); }\n")
	}
	module := source.String()
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		w.Header().Set("Content-Length", strconv.Itoa(len(module)))
		_, _ = io.WriteString(w, module)
	}))
	t.Cleanup(app.Close)
	parsed, _ := url.Parse(app.URL)
	port, _ := strconv.Atoi(parsed.Port())
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.PreviewURL = app.URL + "/"
	svc.sessions["ao-1"] = session
	managed := &fakeManagedPreviewServer{status: previewserver.Status{State: previewserver.StateReady, TargetKind: previewserver.TargetApp, URL: session.Metadata.PreviewURL, Port: port}}
	router := httpd.NewRouterWithControl(config.Config{}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, httpd.APIDeps{
		Sessions: svc, PreviewServer: managed, SessionCapabilities: allowSessionCapability{},
	}, httpd.ControlDeps{})
	request := httptest.NewRequest(http.MethodGet, "/api/v1/sessions/ao-1/preview/app/mod.js", nil)
	request.Header.Set("Accept-Encoding", "gzip")
	recorder := &countingRecorder{ResponseRecorder: httptest.NewRecorder()}
	router.ServeHTTP(recorder, request)

	compressed := recorder.Body.Len()
	reader, err := gzip.NewReader(bytes.NewReader(recorder.Body.Bytes()))
	if err != nil || recorder.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("response %d with headers %v, want a gzip module (%v)", recorder.Code, recorder.Header(), err)
	}
	if decoded, err := io.ReadAll(reader); err != nil || string(decoded) != module {
		t.Fatalf("decoded %d of %d bytes: %v", len(decoded), len(module), err)
	}
	if most := compressed/(16<<10) + 2; recorder.writes > most || recorder.flushes > most {
		t.Errorf("%d compressed bytes went out in %d writes and %d flushes, want at most %d of each", compressed, recorder.writes, recorder.flushes, most)
	}
}

// countingRecorder counts the writes and flushes a handler makes.
type countingRecorder struct {
	*httptest.ResponseRecorder
	writes, flushes int
}

func (r *countingRecorder) Write(p []byte) (int, error) {
	r.writes++
	return r.ResponseRecorder.Write(p)
}

func (r *countingRecorder) Flush() {
	r.flushes++
	r.ResponseRecorder.Flush()
}

func TestSessionsAPI_ManagedPreviewAppProxy(t *testing.T) {
	type observed struct{ path, host, authorization, origin, cookie, relay string }
	var seenMu sync.Mutex
	var seen observed
	readSeen := func() observed {
		seenMu.Lock()
		defer seenMu.Unlock()
		return seen
	}
	var app *httptest.Server
	app = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenMu.Lock()
		seen = observed{
			path: r.URL.RequestURI(), host: r.Host,
			authorization: r.Header.Get("Authorization"), origin: r.Header.Get("Origin"), cookie: r.Header.Get("Cookie"),
			relay: r.Header.Get("X-AO-Preview-App-Authorization") + r.Header.Get("X-AO-Preview-App-Origin"),
		}
		seenMu.Unlock()
		if r.URL.Path == "/ws" {
			conn, err := websocket.Accept(w, r, nil)
			if err != nil {
				t.Errorf("accept websocket: %v", err)
				return
			}
			defer func() { _ = conn.CloseNow() }()
			kind, message, err := conn.Read(r.Context())
			if err == nil {
				err = conn.Write(r.Context(), kind, message)
			}
			if err != nil {
				t.Errorf("echo websocket: %v", err)
			}
			return
		}
		if r.URL.Path == "/redirect" {
			w.Header().Set("Location", app.URL+"/app/next")
			w.WriteHeader(http.StatusFound)
			return
		}
		_, _ = io.WriteString(w, "managed app")
	}))
	t.Cleanup(app.Close)
	parsed, err := url.Parse(app.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(parsed.Port())
	if err != nil {
		t.Fatal(err)
	}
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.PreviewURL = app.URL + "/app/"
	svc.sessions["ao-1"] = session
	managed := &fakeManagedPreviewServer{status: previewserver.Status{State: previewserver.StateReady, TargetKind: previewserver.TargetApp, URL: session.Metadata.PreviewURL, Port: port}}
	srv := newSessionTestServerWithPreview(t, svc, managed)
	request, err := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/sessions/ao-1/preview/app/app/?q=1", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer host-password")
	request.Header.Set("Cookie", "ao_conn=host-password; app_session=ok")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = response.Body.Close() }()
	first := readSeen()
	if response.StatusCode != http.StatusOK || first.path != "/app/?q=1" || first.host != parsed.Host || first.authorization != "" || first.origin != "" || first.cookie != "app_session=ok" || first.relay != "" {
		t.Fatalf("app proxy: status=%d observed=%+v", response.StatusCode, first)
	}
	// Turbopack names chunks after scoped packages; "%40swc" must reach the app as sent, not as "%2540swc".
	if _, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/app/_next/static/chunks/0i4a_%40swc_helpers.js", ""); status != http.StatusOK || readSeen().path != "/_next/static/chunks/0i4a_%40swc_helpers.js" {
		t.Fatalf("escaped app path: status=%d observed=%+v", status, readSeen())
	}
	request, err = http.NewRequest(http.MethodPost, srv.URL+"/api/v1/sessions/ao-1/preview/app/submit", strings.NewReader("data"))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer host-password")
	request.Header.Set("Origin", "app://renderer")
	request.Header.Set("X-AO-Preview-App-Authorization", "Basic app-token")
	request.Header.Set("X-AO-Preview-App-Origin", "http://ao-preview-client.localhost:4321")
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	_ = response.Body.Close()
	posted := readSeen()
	if response.StatusCode != http.StatusOK || posted.authorization != "Basic app-token" || posted.origin != app.URL || posted.relay != "" {
		t.Fatalf("app headers: status=%d observed=%+v", response.StatusCode, posted)
	}

	redirectClient := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	redirect, err := redirectClient.Get(srv.URL + "/api/v1/sessions/ao-1/preview/app/redirect")
	if err != nil {
		t.Fatal(err)
	}
	_ = redirect.Body.Close()
	if got := redirect.Header.Get("Location"); got != "/app/next" {
		t.Fatalf("redirect Location = %q", got)
	}

	conn, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(srv.URL, "http")+"/api/v1/sessions/ao-1/preview/app/ws", &websocket.DialOptions{
		HTTPHeader: http.Header{
			"Authorization":                  []string{"Bearer host-password"},
			"Origin":                         []string{"app://renderer"},
			"X-Ao-Preview-App-Authorization": []string{"Basic ws-token"},
			"X-Ao-Preview-App-Origin":        []string{"http://ao-preview-client.localhost:4321"},
		},
	})
	if err != nil {
		t.Fatalf("websocket dial: %v", err)
	}
	defer func() { _ = conn.CloseNow() }()
	if err := conn.Write(context.Background(), websocket.MessageText, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	_, message, err := conn.Read(context.Background())
	if err != nil || string(message) != "hello" {
		t.Fatalf("websocket echo = %q, %v", message, err)
	}
	upgraded := readSeen()
	if upgraded.authorization != "Basic ws-token" || upgraded.origin != app.URL || upgraded.relay != "" {
		t.Fatalf("websocket app headers: %+v", upgraded)
	}

	managed.status.State = previewserver.StateStopped
	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/app/", "")
	assertErrorCode(t, body, status, http.StatusConflict, "PREVIEW_MANAGED_REQUIRED")
	if headers.Get("X-AO-Preview-Managed-Required") != "1" {
		t.Fatal("missing managed-preview guidance marker")
	}
}

func TestSessionsAPI_ManagedPreviewPreservesEmailHTML(t *testing.T) {
	const page = `<p>support@example.test</p><a href="mailto:support@example.test">Email support</a>`
	for _, tc := range []struct {
		name, contentType, cacheControl, wantCacheControl string
	}{
		{"html without cache policy", "text/html; charset=utf-8", "", "no-transform"},
		{"html with cache policy", "text/html", "private, max-age=60", "private, max-age=60, no-transform"},
		{"html already protected", "application/xhtml+xml", "private, no-transform", "private, no-transform"},
		{"html with a malformed parameter", "text/html; charset", "", "no-transform"},
		{"html with a repeated parameter", "text/html; charset=UTF-8; charset=utf-8", "", "no-transform"},
		{"quoted directive argument", "text/html", `no-cache="Set-Cookie, no-transform, ETag"`, `no-cache="Set-Cookie, no-transform, ETag", no-transform`},
		{"non-html unchanged", "text/plain", "private, max-age=60", "private, max-age=60"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", tc.contentType)
				if tc.cacheControl != "" {
					w.Header().Set("Cache-Control", tc.cacheControl)
				}
				_, _ = io.WriteString(w, page)
			}))
			t.Cleanup(app.Close)
			parsed, _ := url.Parse(app.URL)
			port, _ := strconv.Atoi(parsed.Port())
			svc := newFakeSessionService()
			session := svc.sessions["ao-1"]
			session.Metadata.PreviewURL = app.URL + "/"
			svc.sessions["ao-1"] = session
			managed := &fakeManagedPreviewServer{status: previewserver.Status{
				State: previewserver.StateReady, TargetKind: previewserver.TargetApp,
				URL: session.Metadata.PreviewURL, Port: port,
			}}
			srv := newSessionTestServerWithPreview(t, svc, managed)
			body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/app/", "")
			if status != http.StatusOK || string(body) != page {
				t.Fatalf("proxied page = (%d) %q, want original %q", status, body, page)
			}
			if got := strings.Join(headers.Values("Cache-Control"), ", "); got != tc.wantCacheControl {
				t.Errorf("Cache-Control = %q, want %q", got, tc.wantCacheControl)
			}
		})
	}
}

// A dev server can answer with no Content-Type at all. The preview proxy's own
// server then sniffs the body and can send it as text/html, after the response
// hook ran, so the hook protects an untyped response too.
func TestSessionsAPI_ManagedPreviewProtectsUntypedHTML(t *testing.T) {
	const page = `<!doctype html><p>support@example.test</p><a href="mailto:support@example.test">Email support</a>`
	// Written by hand: an http.Handler's own server would sniff and add a
	// Content-Type, so the header would not really be missing on the wire.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer func() { _ = conn.Close() }()
				if _, err := http.ReadRequest(bufio.NewReader(conn)); err != nil {
					return
				}
				_, _ = fmt.Fprintf(conn, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s", len(page), page)
			}(conn)
		}
	}()
	port := listener.Addr().(*net.TCPAddr).Port
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.PreviewURL = fmt.Sprintf("http://127.0.0.1:%d/", port)
	svc.sessions["ao-1"] = session
	managed := &fakeManagedPreviewServer{status: previewserver.Status{
		State: previewserver.StateReady, TargetKind: previewserver.TargetApp,
		URL: session.Metadata.PreviewURL, Port: port,
	}}
	srv := newSessionTestServerWithPreview(t, svc, managed)
	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/app/", "")
	if status != http.StatusOK || string(body) != page {
		t.Fatalf("proxied page = (%d) %q, want original %q", status, body, page)
	}
	// The proxy's server typed the page by sniffing: the case under test.
	if !strings.HasPrefix(headers.Get("Content-Type"), "text/html") {
		t.Fatalf("Content-Type = %q, want the sniffed text/html", headers.Get("Content-Type"))
	}
	if got := strings.Join(headers.Values("Cache-Control"), ", "); got != "no-transform" {
		t.Fatalf("Cache-Control = %q, want no-transform", got)
	}
}

func TestSessionsAPI_ManagedPreviewRequiresOwningCapability(t *testing.T) {
	svc := newFakeSessionService()
	managed := &fakeManagedPreviewServer{}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	deps := httpd.APIDeps{
		Sessions:            svc,
		PreviewServer:       managed,
		SessionCapabilities: denySessionCapability{},
	}
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, deps, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/preview/server", `{}`)
	assertErrorCode(t, body, status, http.StatusForbidden, "PREVIEW_CAPABILITY_INVALID")
	if managed.startName != "" {
		t.Fatal("preview process started without a valid capability")
	}
}

func TestSessionsAPI_ShellPreviewCapabilityCannotAutomateBrowser(t *testing.T) {
	authority := browsersvc.NewAuthority()
	workerToken, workerVerifier, err := authority.Issue("ao-1")
	if err != nil {
		t.Fatal(err)
	}
	shellToken, _, err := authority.Issue("ao-1")
	if err != nil {
		t.Fatal(err)
	}
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.BrowserCapabilityVerifier = workerVerifier
	svc.sessions["ao-1"] = session
	shell := &fixedShellPreviewCapability{token: shellToken}
	managed := &fakeManagedPreviewServer{}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	srv := httptest.NewServer(httpd.NewRouterWithControl(config.Config{}, log, nil, httpd.APIDeps{
		Sessions: svc, PreviewServer: managed, SessionCapabilities: authority,
		ShellPreviewCapabilities: shell,
		Browser:                  browsersvc.New(svc, nil, authority),
	}, httpd.ControlDeps{}))
	t.Cleanup(srv.Close)
	request := func(method, path, body, header, token string) (int, string) {
		t.Helper()
		req, err := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set(header, token)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		responseBody, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, string(responseBody)
	}
	previewPath := "/api/v1/sessions/ao-1/preview/server"
	for _, tc := range []struct{ method, body string }{
		{http.MethodGet, ""}, {http.MethodPost, `{}`}, {http.MethodDelete, ""},
	} {
		status, body := request(tc.method, previewPath, tc.body, "X-AO-Preview-Capability", shellToken)
		if status != http.StatusOK {
			t.Fatalf("shell %s preview = %d: %s", tc.method, status, body)
		}
	}
	status, body := request(http.MethodGet, previewPath, "", "X-AO-Browser-Capability", workerToken)
	if status != http.StatusOK {
		t.Fatalf("worker preview = %d: %s", status, body)
	}
	for _, tc := range []struct{ method, path, body, header string }{
		{http.MethodGet, "/api/v1/browser/status?sessionId=ao-1", "", "X-AO-Preview-Capability"},
		{http.MethodGet, "/api/v1/browser/status?sessionId=ao-1", "", "X-AO-Browser-Capability"},
		{http.MethodPost, "/api/v1/browser/commands", `{"sessionId":"ao-1","action":"snapshot"}`, "X-AO-Browser-Capability"},
	} {
		status, body := request(tc.method, tc.path, tc.body, tc.header, shellToken)
		if status != http.StatusForbidden || !strings.Contains(body, "BROWSER_CAPABILITY_INVALID") {
			t.Fatalf("shell token reached browser %s %s = %d: %s", tc.method, tc.path, status, body)
		}
	}
	shell.revoked = true
	status, body = request(http.MethodGet, previewPath, "", "X-AO-Preview-Capability", shellToken)
	if status != http.StatusForbidden || !strings.Contains(body, "PREVIEW_CAPABILITY_INVALID") {
		t.Fatalf("revoked shell preview = %d: %s", status, body)
	}
}

func TestSessionsAPI_APIManagedPreviewDoesNotTakeOverBrowser(t *testing.T) {
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.WorkspacePath = t.TempDir()
	session.Metadata.PreviewURL = "http://127.0.0.1:4173/"
	svc.sessions["ao-1"] = session
	managed := &fakeManagedPreviewServer{status: previewserver.Status{
		State:         previewserver.StateReady,
		Configuration: "api",
		TargetKind:    previewserver.TargetAPI,
		URL:           "http://127.0.0.1:8080/health",
		Port:          8080,
		Logs:          []string{},
	}}
	srv := newSessionTestServerWithPreview(t, svc, managed)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/preview/server", `{}`)
	if status != http.StatusOK {
		t.Fatalf("start API preview = %d body=%s", status, body)
	}
	if got := svc.sessions["ao-1"].Metadata.PreviewURL; got != "http://127.0.0.1:4173/" {
		t.Fatalf("API server replaced browser target with %q", got)
	}
}

func TestSessionsAPI_StopManagedPreviewPreservesExplicitFileTarget(t *testing.T) {
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.PreviewURL = "http://ao-1.preview.localhost:3001/README.md"
	svc.sessions["ao-1"] = session
	managed := &fakeManagedPreviewServer{status: previewserver.Status{
		State:      previewserver.StateReady,
		TargetKind: previewserver.TargetApp,
		URL:        "http://127.0.0.1:4173/",
		Logs:       []string{},
	}}
	srv := newSessionTestServerWithPreview(t, svc, managed)

	body, status, _ := doRequest(t, srv, http.MethodDelete, "/api/v1/sessions/ao-1/preview/server", "")
	if status != http.StatusOK || !containsAll(body, `"state":"stopped"`) {
		t.Fatalf("stop managed preview = %d body=%s", status, body)
	}
	if got := svc.sessions["ao-1"].Metadata.PreviewURL; got != session.Metadata.PreviewURL {
		t.Fatalf("explicit file target was cleared: %q", got)
	}
}

func TestSessionsAPI_StopManagedPreviewPreservesTargetChangedDuringStop(t *testing.T) {
	svc := newFakeSessionService()
	session := svc.sessions["ao-1"]
	session.Metadata.PreviewURL = "http://127.0.0.1:4173/"
	svc.sessions["ao-1"] = session
	managed := &fakeManagedPreviewServer{status: previewserver.Status{
		State:      previewserver.StateReady,
		TargetKind: previewserver.TargetApp,
		URL:        session.Metadata.PreviewURL,
		Logs:       []string{},
	}}
	managed.onStop = func() {
		current := svc.sessions["ao-1"]
		current.Metadata.PreviewURL = "http://127.0.0.1:5173/"
		svc.sessions["ao-1"] = current
	}
	srv := newSessionTestServerWithPreview(t, svc, managed)

	body, status, _ := doRequest(t, srv, http.MethodDelete, "/api/v1/sessions/ao-1/preview/server", "")
	if status != http.StatusOK || !containsAll(body, `"state":"stopped"`) {
		t.Fatalf("stop managed preview = %d body=%s", status, body)
	}
	if got := svc.sessions["ao-1"].Metadata.PreviewURL; got != "http://127.0.0.1:5173/" {
		t.Fatalf("target changed during stop was cleared: %q", got)
	}
}

func TestSessionsAPI_KillLeavesPreviewTeardownToSessionLifecycle(t *testing.T) {
	svc := newFakeSessionService()
	managed := &fakeManagedPreviewServer{}
	srv := newSessionTestServerWithPreview(t, svc, managed)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/kill", "")
	if status != http.StatusOK {
		t.Fatalf("kill = %d body=%s", status, body)
	}
	if managed.stopCalls != 0 {
		t.Fatalf("controller duplicated managed preview teardown: stop calls = %d", managed.stopCalls)
	}
}

func TestSessionsAPI_ListWorkspaceFilePaths(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceFiles = sessionsvc.WorkspaceFiles{
		SessionID: "ao-1",
		Files:     []sessionsvc.WorkspaceFileSummary{{Path: "README.md"}, {Path: "src/main.go"}},
		Truncated: true,
	}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/workspace/paths", "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("GET workspace paths = %d, want 200; body=%s", status, body)
	}
	var got struct {
		SessionID string   `json:"sessionId"`
		Paths     []string `json:"paths"`
		Truncated bool     `json:"truncated"`
	}
	mustJSON(t, body, &got)
	if got.SessionID != "ao-1" || !got.Truncated || len(got.Paths) != 2 || got.Paths[0] != "README.md" || got.Paths[1] != "src/main.go" {
		t.Fatalf("response = %#v", got)
	}

	svc.workspaceFiles = sessionsvc.WorkspaceFiles{SessionID: "ao-1"}
	body, status, _ = doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/workspace/paths", "")
	if status != http.StatusOK || !strings.Contains(string(body), `"paths":[]`) {
		t.Fatalf("empty workspace = %d %s, want an empty paths array", status, body)
	}

	_, status, _ = doRequest(t, srv, "GET", "/api/v1/sessions/missing/workspace/paths", "")
	if status != http.StatusNotFound {
		t.Fatalf("unknown session = %d, want 404", status)
	}
}

func TestSessionsAPI_ListWorkspaceFiles(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceFiles = sessionsvc.WorkspaceFiles{
		SessionID:      "ao-1",
		CompareBaseSHA: "base-sha",
		CompareBaseRef: "main",
		CompareMode:    sessionsvc.WorkspaceCompareBase,
		Files: []sessionsvc.WorkspaceFileSummary{
			{Path: "README.md", Status: sessionsvc.WorkspaceFileModified, Additions: 2, Deletions: 1, Size: 48, Editable: true},
			{Path: "notes.txt", PreviousPath: "old-notes.txt", Status: sessionsvc.WorkspaceFileRenamed, Additions: 1, Size: 11},
		},
		CommitsTruncated: true,
	}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/workspace/files", "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("GET workspace files = %d, want 200; body=%s", status, body)
	}
	var got struct {
		SessionID      string `json:"sessionId"`
		CompareBaseSHA string `json:"compareBaseSha"`
		CompareBaseRef string `json:"compareBaseRef"`
		CompareMode    string `json:"compareMode"`
		Files          []struct {
			Path         string `json:"path"`
			PreviousPath string `json:"previousPath"`
			Status       string `json:"status"`
			Additions    int    `json:"additions"`
			Deletions    int    `json:"deletions"`
			Size         int64  `json:"size"`
			Editable     bool   `json:"editable"`
		} `json:"files"`
		CommitsTruncated bool `json:"commitsTruncated"`
	}
	mustJSON(t, body, &got)
	if got.SessionID != "ao-1" || len(got.Files) != 2 || !got.CommitsTruncated {
		t.Fatalf("response = %#v", got)
	}
	if got.CompareMode != "base" || got.CompareBaseSHA != "base-sha" || got.CompareBaseRef != "main" {
		t.Fatalf("compare metadata = mode:%q sha:%q ref:%q", got.CompareMode, got.CompareBaseSHA, got.CompareBaseRef)
	}
	if got.Files[0].Path != "README.md" || got.Files[0].Status != "modified" || got.Files[0].Additions != 2 || got.Files[0].Deletions != 1 {
		t.Fatalf("first file = %#v", got.Files[0])
	}
	if !got.Files[0].Editable {
		t.Fatal("first file editable = false, want true")
	}
	if got.Files[1].Path != "notes.txt" || got.Files[1].PreviousPath != "old-notes.txt" || got.Files[1].Status != "renamed" {
		t.Fatalf("second file = %#v", got.Files[1])
	}
}

func TestSessionsAPI_GetWorkspaceManifestOmitsUnchangedInventory(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceFiles = sessionsvc.WorkspaceFiles{
		SessionID:        "ao-1",
		WorkspaceVersion: "version-1",
		CompareBaseSHA:   "base-sha",
		CompareBaseRef:   "main",
		CompareMode:      sessionsvc.WorkspaceCompareBase,
		Files: []sessionsvc.WorkspaceFileSummary{
			{Path: "README.md", Status: sessionsvc.WorkspaceFileModified, Additions: 2, Deletions: 1},
			{Path: "src/app.go", Status: sessionsvc.WorkspaceFileUnmodified},
		},
		Sections: sessionsvc.WorkspaceFileSections{
			Uncommitted: []sessionsvc.WorkspaceFileSummary{{Path: "README.md", Status: sessionsvc.WorkspaceFileModified, Additions: 2, Deletions: 1}},
			Unstaged:    []sessionsvc.WorkspaceFileSummary{{Path: "README.md", Status: sessionsvc.WorkspaceFileModified, Additions: 2, Deletions: 1}},
		},
		Summary: sessionsvc.WorkspaceSummary{Files: 1, Additions: 2, Deletions: 1},
	}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/manifest", "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("GET workspace manifest = %d, want 200; body=%s", status, body)
	}
	var got controllers.WorkspaceManifestResponse
	mustJSON(t, body, &got)
	if got.WorkspaceVersion != "version-1" || got.CompareBaseSHA != "base-sha" || got.Summary.Files != 1 {
		t.Fatalf("manifest metadata = %+v", got)
	}
	if len(got.Files) != 1 || got.Files[0].Path != "README.md" {
		t.Fatalf("manifest files = %+v, want only changed README.md", got.Files)
	}
	if len(got.Sections.Uncommitted) != 1 || got.Sections.Uncommitted[0].Path != "README.md" {
		t.Fatalf("manifest uncommitted section = %+v, want README.md", got.Sections.Uncommitted)
	}
	// Empty sections still serialize as arrays, so a missing uncommitted key
	// can only mean an older daemon.
	if !strings.Contains(string(body), `"staged":[]`) {
		t.Fatalf("manifest body = %s, want empty sections as arrays", body)
	}
}

func TestSessionsAPI_GetWorkspaceHistoryForBranchView(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceViewHistory = &sessionsvc.WorkspaceHistory{
		SessionID: "ao-1",
		View: sessionsvc.WorkspaceViewInfo{
			Kind: sessionsvc.WorkspaceViewBranch, Name: "feature/login", TipSHA: "tip-sha", BaseSHA: "base-sha", BaseRef: "origin/main",
			RangeMode: sessionsvc.WorkspaceRangeSinceBase,
		},
		Commits:      []sessionsvc.CommitSummary{{SHA: "tip-sha", Subject: "add login"}},
		RangeSummary: &sessionsvc.WorkspaceSummary{Files: 2, Additions: 5, Deletions: 1},
	}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/history?branch=feature%2Flogin", "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("GET branch history = %d, want 200; body=%s", status, body)
	}
	if svc.workspaceHistoryView != (sessionsvc.WorkspaceView{Branch: "feature/login"}) {
		t.Fatalf("view = %+v, want branch feature/login", svc.workspaceHistoryView)
	}
	var got controllers.WorkspaceHistoryResponse
	mustJSON(t, body, &got)
	want := controllers.WorkspaceViewResponse{Kind: "branch", Name: "feature/login", TipSHA: "tip-sha", BaseSHA: "base-sha", BaseRef: "origin/main", RangeMode: "since_base"}
	if got.View != want {
		t.Fatalf("view = %+v, want %+v", got.View, want)
	}
	if got.RangeSummary == nil || *got.RangeSummary != (controllers.WorkspaceSummary{Files: 2, Additions: 5, Deletions: 1}) {
		t.Fatalf("rangeSummary = %+v", got.RangeSummary)
	}
	if len(got.Commits) != 1 || got.Commits[0].SHA != "tip-sha" || got.Ahead != nil || got.Behind != nil {
		t.Fatalf("history = %+v, want one commit and no ahead/behind", got)
	}

	_, status, _ = doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/history?prNumber=42&sourceUrl=https%3A%2F%2Fgithub.com%2Facme%2Frepo%2Fpull%2F42", "")
	if status != http.StatusOK {
		t.Fatalf("GET PR history = %d, want 200", status)
	}
	if svc.workspaceHistoryView != (sessionsvc.WorkspaceView{PRNumber: 42, SourceURL: "https://github.com/acme/repo/pull/42"}) {
		t.Fatalf("view = %+v, want PR 42 with its source URL", svc.workspaceHistoryView)
	}
	_, status, _ = doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/history", "")
	if status != http.StatusOK || svc.workspaceHistoryView != (sessionsvc.WorkspaceView{}) {
		t.Fatalf("GET history = %d with view %+v, want 200 and the checked-out view", status, svc.workspaceHistoryView)
	}

	for _, tc := range []struct{ query, code string }{
		{"branch=", "INVALID_WORKSPACE_BRANCH"},
		{"prNumber=abc", "INVALID_WORKSPACE_VIEW"},
		{"prNumber=0", "INVALID_WORKSPACE_VIEW"},
	} {
		body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/history?"+tc.query, "")
		assertErrorCode(t, body, status, http.StatusBadRequest, tc.code)
	}
}

func TestSessionsAPI_ListWorkspaceBranches(t *testing.T) {
	svc := newFakeSessionService()
	updated := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	svc.workspaceBranches = sessionsvc.WorkspaceBranches{
		Supported: true, DefaultBranch: "main", Truncated: true,
		Branches: []sessionsvc.WorkspaceBranch{
			{Kind: sessionsvc.WorkspaceBranchLocal, Name: "session", TipSHA: "tip-sha", UpdatedAt: updated, CheckedOut: true, PRNumber: 7, PRURL: "https://github.com/acme/repo/pull/7", PRTitle: "Add login"},
			{Kind: sessionsvc.WorkspaceBranchLocal, Name: "main", TipSHA: "main-sha", IsDefault: true},
			{Kind: sessionsvc.WorkspaceBranchPullRequest, Name: "fork-fix", TipSHA: "pr-sha", UpdatedAt: updated, PRNumber: 9, PRURL: "https://github.com/acme/repo/pull/9"},
		},
	}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/branches", "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("GET branches = %d, want 200; body=%s", status, body)
	}
	var got controllers.WorkspaceBranchesResponse
	mustJSON(t, body, &got)
	if got.SessionID != "ao-1" || !got.Supported || got.DefaultBranch != "main" || !got.Truncated || len(got.Branches) != 3 {
		t.Fatalf("branches = %+v", got)
	}
	checkedOut := got.Branches[0]
	if checkedOut.Kind != "local" || !checkedOut.CheckedOut || checkedOut.UpdatedAt == nil || !checkedOut.UpdatedAt.Equal(updated) || checkedOut.PRNumber != 7 || checkedOut.PRURL != "https://github.com/acme/repo/pull/7" || checkedOut.PRTitle != "Add login" {
		t.Fatalf("checked-out row = %+v", checkedOut)
	}
	if main := got.Branches[1]; !main.IsDefault || main.UpdatedAt != nil || main.CheckedOut {
		t.Fatalf("main row = %+v, want the default branch with no time", main)
	}
	if pr := got.Branches[2]; pr.Kind != "pull_request" || pr.Name != "fork-fix" || pr.PRNumber != 9 || pr.TipSHA != "pr-sha" {
		t.Fatalf("pull request row = %+v", pr)
	}

	svc.workspaceBranches = sessionsvc.WorkspaceBranches{}
	body, status, _ = doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/branches", "")
	if status != http.StatusOK || !strings.Contains(string(body), `"branches":[]`) || !strings.Contains(string(body), `"supported":false`) {
		t.Fatalf("GET unsupported branches = %d %s, want supported false and an empty array", status, body)
	}

	body, status, _ = doRequest(t, srv, http.MethodGet, "/api/v1/sessions/missing/workspace/branches", "")
	assertErrorCode(t, body, status, http.StatusNotFound, "SESSION_NOT_FOUND")
}

func TestSessionsAPI_ListPRFiles(t *testing.T) {
	svc := newFakeSessionService()
	svc.prFiles = sessionsvc.PRFiles{
		SessionID: "ao-1",
		Files:     []sessionsvc.WorkspaceFileSummary{{Path: "README.md", Status: sessionsvc.WorkspaceFileModified, Additions: 1}},
		Commits: []sessionsvc.CommitSummary{{
			SHA:     "abc123",
			Subject: "docs: update readme",
			Author:  "Ada",
			Files:   []sessionsvc.WorkspaceFileSummary{{Path: "README.md", Status: sessionsvc.WorkspaceFileModified, Additions: 1}},
		}},
		CommitsTruncated: true,
	}
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/pr/42/files", "")
	if status != http.StatusOK {
		t.Fatalf("GET PR files = %d, want 200; body=%s", status, body)
	}
	var got controllers.ListPRFilesResponse
	if err := json.Unmarshal(body, &got); err != nil {
		t.Fatal(err)
	}
	if got.SessionID != "ao-1" {
		t.Fatalf("response = %+v", got)
	}
	if len(got.Commits) != 1 || got.Commits[0].SHA != "abc123" || len(got.Commits[0].Files) != 1 || got.Commits[0].Files[0].Path != "README.md" {
		t.Fatalf("commits = %+v, want abc123 changing README.md", got.Commits)
	}
	if !got.CommitsTruncated {
		t.Fatal("commitsTruncated = false, want the service's truncated commit list flagged")
	}
}

func TestSessionsAPI_GetPRFileAtCommit(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/pr/42/file?path=README.md", "")
	if status != http.StatusOK || svc.prFileCommitSHA != "" {
		t.Fatalf("GET PR file = %d, commitSha %q; want 200 and the whole-PR read; body=%s", status, svc.prFileCommitSHA, body)
	}
	body, status, _ = doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/pr/42/file?path=README.md&commitSha=abc123", "")
	if status != http.StatusOK {
		t.Fatalf("GET PR commit file = %d, want 200; body=%s", status, body)
	}
	if svc.prFileCommitSHA != "abc123" {
		t.Fatalf("commitSha = %q, want abc123", svc.prFileCommitSHA)
	}
	body, status, _ = doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/pr/42/file/revision?path=README.md&side=before&commitSha=abc123", "")
	if status != http.StatusOK {
		t.Fatalf("GET PR commit revision = %d, want 200; body=%s", status, body)
	}
	if svc.prRevisionCommitSHA != "abc123" || svc.workspaceRevisionSide != sessionsvc.WorkspaceBlobBefore {
		t.Fatalf("commit revision args = sha:%q side:%q", svc.prRevisionCommitSHA, svc.workspaceRevisionSide)
	}
}

func TestSessionsAPI_ListPRFilesRejectsInvalidNumber(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	_, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/pr/nope/files", "")
	if status != http.StatusBadRequest {
		t.Fatalf("GET PR files = %d, want 400", status)
	}
}

func TestSessionsAPI_GetWorkspaceFile(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceFile = sessionsvc.WorkspaceFileDetail{
		SessionID:      "ao-1",
		Path:           "README.md",
		PreviousPath:   "README.old.md",
		Status:         sessionsvc.WorkspaceFileModified,
		Additions:      1,
		Deletions:      1,
		Size:           14,
		Content:        "hello\nupdated\n",
		Diff:           "@@ -1 +1 @@\n-hello\n+updated\n",
		CompareBaseSHA: "base-sha",
		CompareBaseRef: "main",
		CompareMode:    sessionsvc.WorkspaceCompareBase,
		Editable:       true,
	}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/workspace/file?path="+url.QueryEscape("README.md"), "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("GET workspace file = %d, want 200; body=%s", status, body)
	}
	var got struct {
		SessionID      string `json:"sessionId"`
		Path           string `json:"path"`
		PreviousPath   string `json:"previousPath"`
		Content        string `json:"content"`
		Diff           string `json:"diff"`
		CompareBaseSHA string `json:"compareBaseSha"`
		CompareBaseRef string `json:"compareBaseRef"`
		CompareMode    string `json:"compareMode"`
		Editable       bool   `json:"editable"`
	}
	mustJSON(t, body, &got)
	if got.SessionID != "ao-1" || got.Path != "README.md" || got.Content == "" || got.Diff == "" {
		t.Fatalf("response = %#v", got)
	}
	if got.PreviousPath != "README.old.md" || got.CompareMode != "base" || got.CompareBaseSHA != "base-sha" || got.CompareBaseRef != "main" {
		t.Fatalf("workspace file metadata = %#v", got)
	}
	if !got.Editable {
		t.Fatal("editable = false, want true")
	}
}

// TestSessionsAPI_GetWorkspaceFileSection verifies the section query param
// reaches the service unchanged, so a staged-section request and an
// unstaged-section request for the same path resolve to different diffs
// instead of colliding on one combined base..worktree diff.
func TestSessionsAPI_GetWorkspaceFileSection(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	for _, section := range []sessionsvc.WorkspaceFileSection{sessionsvc.WorkspaceFileSectionStaged, sessionsvc.WorkspaceFileSectionUnstaged} {
		body, status, _ := doRequest(t, srv, "GET",
			"/api/v1/sessions/ao-1/workspace/file?path="+url.QueryEscape("README.md")+"&section="+string(section), "")
		if status != http.StatusOK {
			t.Fatalf("section=%s: GET workspace file = %d, want 200; body=%s", section, status, body)
		}
		if svc.workspaceFileSection != section {
			t.Fatalf("section=%s: service received section %q", section, svc.workspaceFileSection)
		}
	}
}

func TestSessionsAPI_GetWorkspaceFileAtCommit(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/workspace/file?path=README.md&section=committed&commitSha=abc123", "")
	if status != http.StatusOK {
		t.Fatalf("GET workspace commit file = %d, want 200; body=%s", status, body)
	}
	if svc.workspaceFileCommitSHA != "abc123" {
		t.Fatalf("commitSha = %q, want abc123", svc.workspaceFileCommitSHA)
	}
}

func TestSessionsAPI_GetWorkspaceFileRequiresPath(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())

	body, status, headers := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/workspace/file", "")
	assertJSON(t, headers)
	assertErrorCode(t, body, status, http.StatusBadRequest, "WORKSPACE_PATH_REQUIRED")
}

func TestSessionsAPI_UpdateWorkspaceFile(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceFile = sessionsvc.WorkspaceFileDetail{Status: sessionsvc.WorkspaceFileModified, FileFingerprint: "next-fingerprint"}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodPut, "/api/v1/sessions/ao-1/workspace/file", `{"path":"README.md","content":"updated\n","expectedFileFingerprint":"file-1"}`)
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("PUT workspace file = %d, want 200; body=%s", status, body)
	}
	if svc.workspaceFileUpdate.Path != "README.md" || svc.workspaceFileUpdate.Content != "updated\n" || svc.workspaceFileUpdate.ExpectedFileFingerprint != "file-1" {
		t.Fatalf("update input = %#v", svc.workspaceFileUpdate)
	}
	var got controllers.WorkspaceFileResponse
	mustJSON(t, body, &got)
	if got.Path != "README.md" || got.Content != "updated\n" || got.FileFingerprint != "next-fingerprint" {
		t.Fatalf("response = %#v", got)
	}
}

func TestSessionsAPI_UpdateWorkspaceFileRequiresPath(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())
	body, status, headers := doRequest(t, srv, http.MethodPut, "/api/v1/sessions/ao-1/workspace/file", `{"content":"updated"}`)
	assertJSON(t, headers)
	assertErrorCode(t, body, status, http.StatusBadRequest, "WORKSPACE_PATH_REQUIRED")
}

func TestSessionsAPI_GetWorkspaceDiffs(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceDiffs = sessionsvc.WorkspaceDiffs{
		SessionID: "ao-1", WorkspaceVersion: "version-1",
		Groups: []sessionsvc.WorkspaceDiffGroup{{Repository: "frontend", Patch: "diff --git a/App.tsx b/App.tsx\n", IncludedPaths: []string{"frontend/App.tsx"}}},
	}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/workspace/diffs", `{"scope":"staged","paths":["frontend/App.tsx"],"contextLines":5,"ignoreWhitespace":true,"workspaceVersion":"version-1"}`)
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("POST workspace diffs = %d body=%s", status, body)
	}
	if svc.workspaceDiffInput.Scope != sessionsvc.WorkspaceDiffStaged || len(svc.workspaceDiffInput.Paths) != 1 || svc.workspaceDiffInput.ContextLines != 5 || !svc.workspaceDiffInput.IgnoreWhitespace {
		t.Fatalf("service input = %#v", svc.workspaceDiffInput)
	}
	var got controllers.WorkspaceDiffsResponse
	mustJSON(t, body, &got)
	if got.WorkspaceVersion != "version-1" || len(got.Groups) != 1 || got.Groups[0].Repository != "frontend" {
		t.Fatalf("response = %#v", got)
	}
}

func TestSessionsAPI_GetWorkspaceDiffsAtCommit(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/workspace/diffs", `{"scope":"committed","paths":["README.md"],"contextLines":3,"commitSha":"abc123"}`)
	if status != http.StatusOK {
		t.Fatalf("POST workspace commit diffs = %d body=%s", status, body)
	}
	if svc.workspaceDiffInput.CommitSHA != "abc123" || svc.workspaceDiffInput.Scope != sessionsvc.WorkspaceDiffCommitted {
		t.Fatalf("commit diff input = %#v", svc.workspaceDiffInput)
	}
}

func TestSessionsAPI_GetWorkspaceFileRevision(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceRevision = sessionsvc.WorkspaceFileRevision{SessionID: "ao-1", Path: "README.md", Side: sessionsvc.WorkspaceBlobBefore, Revision: "rev-1", WorkspaceVersion: "version-1", Exists: true, Encoding: "utf-8", Content: "hello\n", Size: 6}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/file/revision?path=README.md&scope=unstaged&side=before&workspaceVersion=version-1&expectedRevision=rev-1", "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("GET workspace revision = %d body=%s", status, body)
	}
	if headers.Get("Cache-Control") != "no-store" || headers.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("security headers = %#v", headers)
	}
	if svc.workspaceRevisionPath != "README.md" || svc.workspaceRevisionScope != sessionsvc.WorkspaceDiffUnstaged || svc.workspaceRevisionSide != sessionsvc.WorkspaceBlobBefore || svc.workspaceRevisionVersion != "version-1" || svc.workspaceExpectedRevision != "rev-1" {
		t.Fatalf("service args = path:%q scope:%q side:%q version:%q expected:%q", svc.workspaceRevisionPath, svc.workspaceRevisionScope, svc.workspaceRevisionSide, svc.workspaceRevisionVersion, svc.workspaceExpectedRevision)
	}
}

func TestSessionsAPI_GetWorkspaceFileRevisionAtCommit(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/file/revision?path=README.md&scope=committed&side=after&commitSha=abc123", "")
	if status != http.StatusOK {
		t.Fatalf("GET workspace commit revision = %d body=%s", status, body)
	}
	if got := svc.workspaceSelectionRevision; got.CommitSHA != "abc123" || got.Scope != sessionsvc.WorkspaceDiffCommitted || got.CommitSHAs != nil {
		t.Fatalf("commit revision input = %+v", got)
	}
}

func TestSessionsAPI_RevisionParsesCommaSeparatedCommitShas(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/file/revision?path=README.md&scope=committed&side=before&commitShas=aaa,%20bbb,,ccc&branch=feature%2Flogin&expectedTipSha=tip&expectedBaseSha=base&workspaceVersion=v1", "")
	if status != http.StatusOK {
		t.Fatalf("GET workspace selection revision = %d body=%s", status, body)
	}
	if headers.Get("Cache-Control") != "no-store" || headers.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("security headers = %#v", headers)
	}
	want := sessionsvc.WorkspaceSelectionRevisionInput{
		Path: "README.md", Side: sessionsvc.WorkspaceBlobBefore, Scope: sessionsvc.WorkspaceDiffCommitted, WorkspaceVersion: "v1",
		View:       sessionsvc.WorkspaceView{Branch: "feature/login", ExpectedTipSHA: "tip", ExpectedBaseSHA: "base"},
		CommitSHAs: []string{"aaa", "bbb", "ccc"},
	}
	got := svc.workspaceSelectionRevision
	if got.Path != want.Path || got.Side != want.Side || got.Scope != want.Scope || got.View != want.View || got.WorkspaceVersion != want.WorkspaceVersion || !slices.Equal(got.CommitSHAs, want.CommitSHAs) {
		t.Fatalf("selection revision input = %+v, want %+v", got, want)
	}

	// A PR view alone, without commits, still reads the selection.
	if _, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/file/revision?path=README.md&scope=committed&prNumber=42", ""); status != http.StatusOK || svc.workspaceSelectionRevision.View.PRNumber != 42 {
		t.Fatalf("GET PR view revision = %d, input %+v", status, svc.workspaceSelectionRevision)
	}
	body, status, _ = doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/file/revision?path=README.md&prNumber=abc", "")
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_WORKSPACE_VIEW")
}

func TestSessionsAPI_GetWorkspaceDiffsWithCommitShas(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/workspace/diffs", `{"scope":"committed","paths":["README.md"],"contextLines":3,"commitShas":["aaa","bbb"],"prNumber":42,"sourceUrl":" https://github.com/acme/repo/pull/42 ","expectedTipSha":"tip","expectedBaseSha":"base"}`)
	if status != http.StatusOK {
		t.Fatalf("POST workspace selection diffs = %d body=%s", status, body)
	}
	in := svc.workspaceDiffInput
	wantView := sessionsvc.WorkspaceView{PRNumber: 42, SourceURL: "https://github.com/acme/repo/pull/42", ExpectedTipSHA: "tip", ExpectedBaseSHA: "base"}
	if in.Scope != sessionsvc.WorkspaceDiffCommitted || !slices.Equal(in.CommitSHAs, []string{"aaa", "bbb"}) || in.View != wantView || in.CommitSHA != "" {
		t.Fatalf("selection diff input = %+v", in)
	}

	svc.workspaceErr = apierr.Conflict("WORKSPACE_COMMITS_NOT_COMBINABLE", "The selected commits cannot be combined", map[string]any{"commitSha": "bbb", "paths": []string{"README.md"}, "reason": "conflict"})
	body, status, _ = doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/workspace/diffs", `{"scope":"committed","paths":["README.md"],"contextLines":3,"commitShas":["aaa","bbb"]}`)
	assertErrorCode(t, body, status, http.StatusConflict, "WORKSPACE_COMMITS_NOT_COMBINABLE")
}

func TestSessionsAPI_GetWorkspaceCommitSelection(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceSelection = sessionsvc.WorkspaceCommitSelection{
		View:       sessionsvc.WorkspaceViewInfo{Kind: sessionsvc.WorkspaceViewBranch, Name: "feature/login", TipSHA: "tip", BaseSHA: "base"},
		Contiguous: false, Combinable: true,
		Files:   []sessionsvc.WorkspaceFileSummary{{Path: "a.txt", Status: sessionsvc.WorkspaceFileAdded, Additions: 1, Size: 2}},
		Summary: sessionsvc.WorkspaceSummary{Files: 1, Additions: 1},
	}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/workspace/history/selection", `{"branch":"feature/login","expectedTipSha":"tip","commitShas":["aaa","bbb"],"workspaceVersion":"v1"}`)
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("POST commit selection = %d body=%s", status, body)
	}
	if svc.workspaceSelectionView != (sessionsvc.WorkspaceView{Branch: "feature/login", ExpectedTipSHA: "tip"}) || !slices.Equal(svc.workspaceSelectionSHAs, []string{"aaa", "bbb"}) || svc.workspaceSelectionVersion != "v1" {
		t.Fatalf("service args = view %+v shas %v version %q", svc.workspaceSelectionView, svc.workspaceSelectionSHAs, svc.workspaceSelectionVersion)
	}
	var got controllers.WorkspaceCommitSelectionResponse
	mustJSON(t, body, &got)
	if got.SessionID != "ao-1" || got.TipSHA != "tip" || got.BaseSHA != "base" || got.Contiguous || !got.Combinable || got.Conflict != nil || len(got.Files) != 1 || got.Files[0].Path != "a.txt" || got.Summary.Files != 1 {
		t.Fatalf("response = %+v", got)
	}

	// Commits that cannot be combined are data, not an error.
	svc.workspaceSelection = sessionsvc.WorkspaceCommitSelection{
		View:     sessionsvc.WorkspaceViewInfo{TipSHA: "tip"},
		Conflict: &sessionsvc.WorkspaceCommitSelectionConflict{CommitSHA: "bbb", Paths: []string{"a.txt"}, Reason: sessionsvc.WorkspaceCommitConflict},
	}
	body, status, _ = doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/workspace/history/selection", `{"commitShas":["aaa","bbb"]}`)
	if status != http.StatusOK {
		t.Fatalf("POST conflicting selection = %d body=%s", status, body)
	}
	for _, want := range []string{`"combinable":false`, `"files":[]`, `"conflict":{"commitSha":"bbb","paths":["a.txt"],"reason":"conflict"}`} {
		if !strings.Contains(string(body), want) {
			t.Fatalf("body = %s, want %s", body, want)
		}
	}

	body, status, _ = doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/workspace/history/selection", `{"commitShas":`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_JSON")
	for _, tc := range []struct {
		err    error
		status int
		code   string
	}{
		{apierr.Invalid("INVALID_WORKSPACE_COMMIT_SHA", "Commit SHAs must be full object names", nil), http.StatusBadRequest, "INVALID_WORKSPACE_COMMIT_SHA"},
		{apierr.NotFound("WORKSPACE_COMMIT_NOT_FOUND", "Commit is not available"), http.StatusNotFound, "WORKSPACE_COMMIT_NOT_FOUND"},
		{apierr.Conflict("WORKSPACE_REF_MOVED", "The reviewed branch moved", map[string]any{"tipSha": "new"}), http.StatusConflict, "WORKSPACE_REF_MOVED"},
	} {
		svc.workspaceErr = tc.err
		body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/workspace/history/selection", `{"commitShas":["x"]}`)
		assertErrorCode(t, body, status, tc.status, tc.code)
	}
}

func TestSessionsAPI_SearchWorkspaceFiles(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceSearch = sessionsvc.WorkspaceFileSearch{SessionID: "ao-1", Query: "read", Results: []sessionsvc.WorkspaceFileSearchResult{{Path: "README.md", Status: sessionsvc.WorkspaceFileModified}}, NextCursor: "1"}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/search?query=read&cursor=0&limit=20", "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("GET workspace search = %d body=%s", status, body)
	}
	if svc.workspaceSearchQuery != "read" || svc.workspaceSearchCursor != "0" || svc.workspaceSearchLimit != 20 {
		t.Fatalf("service args = query:%q cursor:%q limit:%d", svc.workspaceSearchQuery, svc.workspaceSearchCursor, svc.workspaceSearchLimit)
	}
	var got controllers.WorkspaceFileSearchResponse
	mustJSON(t, body, &got)
	if len(got.Results) != 1 || got.Results[0].Path != "README.md" || got.NextCursor != "1" {
		t.Fatalf("response = %#v", got)
	}
}

func TestSessionsAPI_SearchWorkspaceContent(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceContentHits = []sessionsvc.WorkspaceContentHit{{Path: "src/a.ts", Line: 7, Text: "\x02close\x03Palette()"}}
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/search/content?query=close", "")
	if status != http.StatusOK || svc.workspaceSearchQuery != "close" {
		t.Fatalf("GET content search = %d query=%q body=%s", status, svc.workspaceSearchQuery, body)
	}
	var got controllers.WorkspaceContentSearchResponse
	mustJSON(t, body, &got)
	if len(got.Results) != 1 || got.Results[0] != (controllers.WorkspaceContentSearchHitResponse{Path: "src/a.ts", Line: 7, Text: "\x02close\x03Palette()"}) {
		t.Fatalf("response = %#v", got)
	}
}

func TestSessionsAPI_ResolveWorkspacePath(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceResolution = sessionsvc.WorkspacePathResolution{SessionID: "ao-1", Kind: sessionsvc.WorkspacePathKindWorkspace, Path: "src/app.ts"}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/resolve?path="+url.QueryEscape("/root/src/app.ts"), "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("GET workspace resolve = %d body=%s", status, body)
	}
	if svc.workspaceResolvePath != "/root/src/app.ts" {
		t.Fatalf("service path = %q, want /root/src/app.ts", svc.workspaceResolvePath)
	}
	var got controllers.WorkspacePathResolutionResponse
	mustJSON(t, body, &got)
	if got.SessionID != "ao-1" || got.Kind != sessionsvc.WorkspacePathKindWorkspace || got.Path != "src/app.ts" {
		t.Fatalf("response = %#v", got)
	}
}

func TestSessionsAPI_MemoryFile(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceFile = sessionsvc.WorkspaceFileDetail{
		SessionID:       "ao-1",
		Path:            "no-artifacts-use-repo.md",
		Status:          sessionsvc.WorkspaceFileUnmodified,
		Content:         "# Rule\n",
		Editable:        true,
		FileFingerprint: "fp-1",
	}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/memory/file?path="+url.QueryEscape("no-artifacts-use-repo.md"), "")
	assertJSON(t, headers)
	if status != http.StatusOK {
		t.Fatalf("GET memory file = %d body=%s", status, body)
	}
	var got controllers.WorkspaceFileResponse
	mustJSON(t, body, &got)
	if got.Path != "no-artifacts-use-repo.md" || got.Content != "# Rule\n" {
		t.Fatalf("GET response = %#v", got)
	}

	_, status, _ = doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/memory/file", "")
	if status != http.StatusBadRequest {
		t.Fatalf("GET memory file without path = %d, want 400", status)
	}

	body, status, _ = doRequest(t, srv, http.MethodPut, "/api/v1/sessions/ao-1/memory/file", `{"path":"no-artifacts-use-repo.md","content":"# New\n","expectedFileFingerprint":"fp-1"}`)
	if status != http.StatusOK {
		t.Fatalf("PUT memory file = %d body=%s", status, body)
	}
	mustJSON(t, body, &got)
	if got.Content != "# New\n" {
		t.Fatalf("PUT response = %#v", got)
	}

	_, status, _ = doRequest(t, srv, http.MethodPut, "/api/v1/sessions/ao-1/memory/file", `{"path":"no-artifacts-use-repo.md","expectedFileFingerprint":"fp-1"}`)
	if status != http.StatusBadRequest {
		t.Fatalf("PUT memory file without content = %d, want 400", status)
	}

	body, status, _ = doRequest(t, srv, http.MethodPut, "/api/v1/sessions/ao-1/memory/file", `{"path":"no-artifacts-use-repo.md","content":"","expectedFileFingerprint":"fp-1"}`)
	if status != http.StatusOK {
		t.Fatalf("PUT memory file with explicit empty content = %d body=%s", status, body)
	}
	mustJSON(t, body, &got)
	if got.Content != "" {
		t.Fatalf("PUT empty content response = %#v", got)
	}
}

func TestSessionsAPI_GetWorkspaceFileBlob(t *testing.T) {
	svc := newFakeSessionService()
	svc.workspaceBlob = sessionsvc.WorkspaceFileBlob{
		Path:      "docs/logo.png",
		MediaType: "image/png",
		Data:      []byte{0x89, 'P', 'N', 'G'},
	}
	srv := newSessionTestServer(t, svc)

	body, status, headers := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/workspace/file/blob?side=before&path="+url.QueryEscape("docs/logo.png"), "")
	if status != http.StatusOK {
		t.Fatalf("GET workspace blob = %d, want 200; body=%s", status, body)
	}
	if contentType := headers.Get("Content-Type"); contentType != "image/png" {
		t.Fatalf("Content-Type = %q, want image/png", contentType)
	}
	if cache := headers.Get("Cache-Control"); cache != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cache)
	}
	if !bytes.Equal(body, []byte{0x89, 'P', 'N', 'G'}) {
		t.Fatalf("body = %q, want raw png bytes", body)
	}
	if svc.workspaceBlob.Side != "" {
		t.Fatalf("fake blob mutated: %#v", svc.workspaceBlob)
	}
}

func TestSessionsAPI_GetWorkspaceFileBlobRequiresPath(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())

	body, status, headers := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/workspace/file/blob?side=after", "")
	assertJSON(t, headers)
	assertErrorCode(t, body, status, http.StatusBadRequest, "WORKSPACE_PATH_REQUIRED")
}

func TestSessionsAPI_StreamWorkspaceChanges(t *testing.T) {
	workspace := t.TempDir()
	svc := newFakeSessionService()
	// Permit the startup reconciliation, then block refresh work to verify
	// that the invalidation edge is sent before scanning the changed workspace.
	scans := 0
	svc.workspaceListHook = func(ctx context.Context) error {
		scans++
		if scans == 1 {
			return nil
		}
		<-ctx.Done()
		return ctx.Err()
	}

	session := svc.sessions["ao-1"]
	session.Metadata.WorkspacePath = workspace
	svc.sessions["ao-1"] = session
	srv := newSessionTestServer(t, svc)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/v1/sessions/ao-1/workspace/events", nil)
	if err != nil {
		t.Fatalf("new workspace stream request: %v", err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatalf("GET workspace stream: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("GET workspace stream = %d body=%s", resp.StatusCode, body)
	}
	if contentType := resp.Header.Get("Content-Type"); !strings.HasPrefix(contentType, "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", contentType)
	}
	if svc.workspaceReconciles != 1 {
		t.Fatalf("workspace reconciles before ready = %d, want 1", svc.workspaceReconciles)
	}

	if err := os.WriteFile(filepath.Join(workspace, "README.md"), []byte("changed\n"), 0o644); err != nil {
		t.Fatalf("write workspace file: %v", err)
	}
	event := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(resp.Body)
		for scanner.Scan() {
			if scanner.Text() == "event: workspace_changed" {
				event <- scanner.Text()
				return
			}
		}
	}()
	select {
	case got := <-event:
		if got != "event: workspace_changed" {
			t.Fatalf("event = %q, want workspace_changed", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for workspace change event")
	}
}

func TestSessionsAPI_SetPreviewEmptyURLNoEntry(t *testing.T) {
	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: t.TempDir()}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/preview", `{}`)
	assertErrorCode(t, body, status, http.StatusNotFound, "NO_PREVIEW_ENTRY")
}

func TestSessionsAPI_SetPreviewNotFound(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/missing-1/preview", `{"url":"http://x"}`)
	assertErrorCode(t, body, status, http.StatusNotFound, "SESSION_NOT_FOUND")
}

func TestSessionsAPI_SpawnBranchNotFetchedReturnsTypedError(t *testing.T) {
	svc := newFakeSessionService()
	svc.spawnErr = apierr.Invalid("BRANCH_NOT_FETCHED", `workspace: branch is not fetched: "feature/missing"`, nil)
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions", `{"projectId":"ao","kind":"worker","branch":"feature/missing","prompt":"fix"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "BRANCH_NOT_FETCHED")
}

// TestSessionsAPI_SpawnRejectsOverlongDisplayName asserts the spawn endpoint
// caps displayName at 100 characters even though the field itself is optional
// (the desktop new-task dialog omits it). `ao spawn` enforces the same limit
// CLI-side before the request is sent.
func TestSessionsAPI_SpawnRejectsOverlongDisplayName(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())

	exact := strings.Repeat("x", 100)
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions", `{"projectId":"ao","harness":"codex","displayName":"`+exact+`"}`)
	if status != http.StatusCreated {
		t.Fatalf("spawn 100-char displayName = %d, want 201; body=%s", status, body)
	}

	overlong := strings.Repeat("x", 101)
	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions", `{"projectId":"ao","harness":"codex","displayName":"`+overlong+`"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "DISPLAY_NAME_TOO_LONG")
}

func TestSessionsAPI_RenameNotFound(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())

	body, status, _ := doRequest(t, srv, "PATCH", "/api/v1/sessions/missing-1", `{"displayName":"Renamed"}`)
	assertErrorCode(t, body, status, http.StatusNotFound, "SESSION_NOT_FOUND")
}

func TestSessionsAPI_RenameValidation(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())

	exact := strings.Repeat("x", 100)
	body, status, _ := doRequest(t, srv, "PATCH", "/api/v1/sessions/ao-1", `{"displayName":"`+exact+`"}`)
	if status != http.StatusOK {
		t.Fatalf("rename 100-char displayName = %d, want 200; body=%s", status, body)
	}

	body, status, _ = doRequest(t, srv, "PATCH", "/api/v1/sessions/ao-1", `{"displayName":"  "}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "DISPLAY_NAME_REQUIRED")

	overlong := strings.Repeat("x", 101)
	body, status, _ = doRequest(t, srv, "PATCH", "/api/v1/sessions/ao-1", `{"displayName":"`+overlong+`"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "DISPLAY_NAME_TOO_LONG")

	body, status, _ = doRequest(t, srv, "PATCH", "/api/v1/sessions/ao-1", `{`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_JSON")
}

func TestSessionsAPI_ListOrchestratorsOnly(t *testing.T) {
	svc := newFakeSessionService()
	now := time.Now().UTC()
	svc.sessions["ao-orch"] = domain.Session{
		SessionRecord: domain.SessionRecord{
			ID:        "ao-orch",
			ProjectID: "ao",
			Kind:      domain.KindOrchestrator,
			Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
			CreatedAt: now,
			UpdatedAt: now,
		},
		Status: domain.StatusIdle,
	}
	svc.sessions["other-orch"] = domain.Session{
		SessionRecord: domain.SessionRecord{
			ID:        "other-orch",
			ProjectID: "other",
			Kind:      domain.KindOrchestrator,
			Activity:  domain.Activity{State: domain.ActivityIdle, LastActivityAt: now},
			CreatedAt: now,
			UpdatedAt: now,
		},
		Status: domain.StatusIdle,
	}
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "GET", "/api/v1/orchestrators", "")
	if status != http.StatusOK {
		t.Fatalf("GET orchestrators = %d, want 200; body=%s", status, body)
	}
	var list struct {
		Sessions []sessionBody `json:"sessions"`
	}
	mustJSON(t, body, &list)
	if len(list.Sessions) != 2 {
		t.Fatalf("len(orchestrators) = %d, want 2; body=%s", len(list.Sessions), body)
	}
	got := map[string]string{}
	for _, sess := range list.Sessions {
		got[sess.ID] = sess.Kind
	}
	if got["ao-orch"] != string(domain.KindOrchestrator) || got["other-orch"] != string(domain.KindOrchestrator) {
		t.Fatalf("missing orchestrators: %#v", got)
	}
	if _, ok := got["ao-1"]; ok {
		t.Fatalf("worker session leaked into orchestrator list: %#v", got)
	}
}

func TestSessionsAPI_SendValidation(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", `{"message":""}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "MESSAGE_REQUIRED")
}

// `ao send` into a chat whose next turn cannot apply its settings, such as a
// model its agent does not offer, must say why rather than answer 500.
func TestSessionsAPI_SendReportsAnInvalidChatSetting(t *testing.T) {
	svc := newFakeSessionService()
	svc.sendErr = fmt.Errorf("%w: this chat can't switch to %q", ports.ErrChatConfigOptionInvalid, "claude-fable-5-2")
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", `{"message":"continue"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "CHAT_CONFIG_OPTION_INVALID")
	if !strings.Contains(string(body), "claude-fable-5-2") {
		t.Fatalf("body = %s, want the reason", body)
	}
}

func TestSessionsAPI_DelegateTask(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/orchestrators/delegate", `{"projectId":"ao","brief":"Fix\u0000 it","branch":" ao/new-task ","agent":"cursor","model":" sonnet-custom ","effort":" high ","mode":"chat","approvalMode":"bypass-permissions","taskPreparation":" prep-token ","attachments":[{"mimeType":"image/png","data":"AQID"}]}`)
	if status != http.StatusAccepted {
		t.Fatalf("delegate = %d, want 202; body=%s", status, body)
	}
	var got struct {
		OK             bool                     `json:"ok"`
		WorkerID       string                   `json:"workerId"`
		OrchestratorID string                   `json:"orchestratorId"`
		Session        *controllers.SessionView `json:"session"`
	}
	mustJSON(t, body, &got)
	if !got.OK || got.WorkerID != "ao-worker" || got.OrchestratorID != "ao-orch" || got.Session == nil || got.Session.ID != "ao-worker" || got.Session.ProjectID != "ao" {
		t.Fatalf("response = %#v", got)
	}
	if svc.delegationInput.ProjectID != "ao" || svc.delegationInput.Brief != "Fix it" || svc.delegationInput.Branch != "ao/new-task" || svc.delegationInput.RequestedAgent != domain.HarnessCursor || svc.delegationInput.Model != "sonnet-custom" || svc.delegationInput.Effort == nil || *svc.delegationInput.Effort != "high" || svc.delegationInput.RequestedMode != domain.SessionModeChat || svc.delegationInput.ApprovalMode != domain.PermissionModeBypassPermissions || svc.delegationInput.TaskPreparation != "prep-token" {
		t.Fatalf("delegation input = %#v", svc.delegationInput)
	}
	if len(svc.delegationInput.Attachments) != 1 {
		t.Fatalf("attachments = %#v, want one", svc.delegationInput.Attachments)
	}
	if got := svc.delegationInput.Attachments[0]; got.Ext != ".png" || string(got.Data) != "\x01\x02\x03" {
		t.Fatalf("attachment = %#v, want decoded png", got)
	}
}

func TestSessionsAPI_DelegateClientRequestHashIgnoresPreparationButBindsTask(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	var firstHash string
	for i, payload := range []string{
		`{"projectId":"ao","brief":"Fix it","taskPreparation":"prep-a","clientRequestId":"draft-1"}`,
		`{"projectId":"ao","brief":"Fix it","taskPreparation":"prep-b","clientRequestId":"draft-1"}`,
		`{"projectId":"ao","brief":"Fix something else","taskPreparation":"prep-b","clientRequestId":"draft-1"}`,
	} {
		_, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/orchestrators/delegate", payload)
		if status != http.StatusAccepted {
			t.Fatalf("request %d status = %d", i, status)
		}
		hash := svc.delegationInput.ClientRequestHash
		if svc.delegationInput.ClientRequestID != "draft-1" || hash == "" {
			t.Fatalf("request %d id/hash = %q/%q", i, svc.delegationInput.ClientRequestID, hash)
		}
		if i == 0 {
			firstHash = hash
		} else if (i == 1) != (hash == firstHash) {
			t.Fatalf("request %d hash = %q, first = %q", i, hash, firstHash)
		}
	}
}

func TestSessionsAPI_PreparesAndCancelsTaskWorkspace(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/projects/ao/tasks/prepare", "")
	if status != http.StatusAccepted || svc.preparedProject != "ao" || !strings.Contains(string(body), `"taskPreparation":"prep-token"`) {
		t.Fatalf("prepare = %d %s, project %q", status, body, svc.preparedProject)
	}
	_, status, _ = doRequest(t, srv, http.MethodPut, "/api/v1/task-preparations/prep-token/agent", `{"agent":"codex","model":"gpt-5","effort":"high","approvalMode":"auto"}`)
	if in := svc.taskAgentInput; status != http.StatusNoContent || svc.taskAgentToken != "prep-token" || in == nil ||
		in.RequestedAgent != domain.HarnessCodex || in.Model != "gpt-5" || in.Effort == nil || *in.Effort != "high" || in.ApprovalMode != domain.PermissionModeAuto {
		t.Fatalf("set agent = %d, token %q, input %+v", status, svc.taskAgentToken, in)
	}
	_, status, _ = doRequest(t, srv, http.MethodDelete, "/api/v1/task-preparations/prep-token/agent", "")
	if status != http.StatusNoContent || svc.taskAgentInput != nil {
		t.Fatalf("stop agent = %d, input %+v", status, svc.taskAgentInput)
	}
	_, status, _ = doRequest(t, srv, http.MethodDelete, "/api/v1/task-preparations/prep-token", "")
	if status != http.StatusNoContent || svc.canceledPreparation != "prep-token" {
		t.Fatalf("cancel = %d, token %q", status, svc.canceledPreparation)
	}
}

func TestSessionsAPI_DelegateTaskAcceptsLongBrief(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	brief := strings.Repeat("a", 100<<10)
	payload, err := json.Marshal(map[string]string{
		"projectId": "ao",
		"brief":     brief,
	})
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/orchestrators/delegate", string(payload))
	if status != http.StatusAccepted {
		t.Fatalf("delegate long brief = %d, want 202; body=%s", status, body)
	}
	if svc.delegationInput.Brief != brief {
		t.Fatalf("delegation brief length = %d, want %d", len(svc.delegationInput.Brief), len(brief))
	}
}

func TestSessionsAPI_DelegateTaskRejectsBriefPastLaunchSafeLimit(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	brief := strings.Repeat("a", (100<<10)+1)
	payload, err := json.Marshal(map[string]string{
		"projectId": "ao",
		"brief":     brief,
	})
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/orchestrators/delegate", string(payload))
	assertErrorCode(t, body, status, http.StatusBadRequest, "TASK_TOO_LONG")
	var got struct {
		Message string `json:"message"`
	}
	mustJSON(t, body, &got)
	if got.Message != "Task must be 100 KiB or fewer" {
		t.Fatalf("error message = %q, want actionable size limit", got.Message)
	}
	if svc.delegationInput.ProjectID != "" {
		t.Fatalf("delegate service called with oversized brief: %#v", svc.delegationInput)
	}
}

func TestSessionsAPI_DelegatesOMPChat(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/orchestrators/delegate",
		`{"projectId":"ao","brief":"Fix it","agent":"omp","mode":"chat"}`)
	if status != http.StatusAccepted {
		t.Fatalf("delegate OMP Chat = %d, want 202; body=%s", status, body)
	}
	if svc.delegationInput.RequestedAgent != domain.HarnessOMP || svc.delegationInput.RequestedMode != domain.SessionModeChat {
		t.Fatalf("delegation input = %#v, want OMP Chat", svc.delegationInput)
	}
}

func TestSessionsAPI_DelegatesQwenChat(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/orchestrators/delegate",
		`{"projectId":"ao","brief":"Fix it","agent":"qwen","mode":"chat"}`)
	if status != http.StatusAccepted {
		t.Fatalf("delegate Qwen Chat = %d, want 202; body=%s", status, body)
	}
	if svc.delegationInput.RequestedAgent != domain.HarnessQwen || svc.delegationInput.RequestedMode != domain.SessionModeChat {
		t.Fatalf("delegation input = %#v, want Qwen Chat", svc.delegationInput)
	}
}

func TestSessionsAPI_DelegateTaskValidationAndServiceError(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/orchestrators/delegate", `{"projectId":"ao","brief":""}`)
	if status != http.StatusAccepted {
		t.Fatalf("promptless delegate = %d, want 202; body=%s", status, body)
	}
	if svc.delegationInput.ProjectID != "ao" || svc.delegationInput.Brief != "" {
		t.Fatalf("promptless delegation input = %#v", svc.delegationInput)
	}

	svc.delegationErr = apierr.Invalid("UNKNOWN_HARNESS", "Unknown requested agent", nil)
	body, status, _ = doRequest(t, srv, "POST", "/api/v1/orchestrators/delegate", `{"projectId":"ao","brief":"Fix it"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "UNKNOWN_HARNESS")

	svc.delegationErr = nil
	body, status, _ = doRequest(t, srv, "POST", "/api/v1/orchestrators/delegate", `{"projectId":"ao","brief":"Fix it","mode":"tuii"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_SESSION_MODE")

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/orchestrators/delegate", `{"projectId":"ao","brief":"Fix it","approvalMode":"sometimes"}`)
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_APPROVAL_MODE")
	var approvalError struct {
		Error   string `json:"error"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	mustJSON(t, body, &approvalError)
	if approvalError.Error != "bad_request" || approvalError.Code != "INVALID_APPROVAL_MODE" || approvalError.Message != "approvalMode is invalid" {
		t.Fatalf("invalid approval envelope = %#v", approvalError)
	}
}

func TestSessionsAPI_DelegateTaskRejectsInvalidAttachments(t *testing.T) {
	tests := []struct {
		name string
		body string
		code string
	}{
		{
			name: "bad base64",
			body: `{"projectId":"ao","brief":"Fix it","attachments":[{"mimeType":"image/png","data":"!!!"}]}`,
			code: "INVALID_ATTACHMENT_DATA",
		},
		{
			name: "empty base64",
			body: `{"projectId":"ao","brief":"Fix it","attachments":[{"mimeType":"image/png","data":""}]}`,
			code: "INVALID_ATTACHMENT_DATA",
		},
		{
			name: "svg",
			body: `{"projectId":"ao","brief":"Fix it","attachments":[{"mimeType":"image/svg+xml","data":"PHN2Zy8+"}]}`,
			code: "UNSUPPORTED_ATTACHMENT_TYPE",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			svc := newFakeSessionService()
			srv := newSessionTestServer(t, svc)
			body, status, _ := doRequest(t, srv, "POST", "/api/v1/orchestrators/delegate", tc.body)
			assertErrorCode(t, body, status, http.StatusBadRequest, tc.code)
		})
	}
}

func TestSessionsAPI_DelegateTaskRejectsOversizedBody(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	// A body past the ~135 MiB spawn attachment cap is rejected while decoding
	// (MaxBytesReader), before attachment size validation and without
	// materializing the whole body. 150 MiB of base64 comfortably exceeds the cap.
	oversized := `{"projectId":"ao","brief":"Fix it","attachments":[{"mimeType":"image/png","data":"` +
		strings.Repeat("A", 150<<20) + `"}]}`
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/orchestrators/delegate", oversized)
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_JSON")
	if svc.delegationInput.ProjectID != "" {
		t.Fatalf("delegate service called with oversized body: %#v", svc.delegationInput)
	}
}

func TestSessionsAPI_SendDuringAHandoffIsARetryableConflict(t *testing.T) {
	svc := newFakeSessionService()
	svc.sendErr = fmt.Errorf("send ao-1: %w", chatsvc.ErrControllerHandoff)
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", `{"message":"hi"}`)
	if status != http.StatusConflict || !strings.Contains(string(body), "CHAT_INTERFACE_TRANSITION") {
		t.Fatalf("send = %d %s, want 409 CHAT_INTERFACE_TRANSITION", status, body)
	}
}

func TestSessionsAPI_SendWithAttachment(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	reqBody := `{"message":"Make the button blue.","attachment":{"mimeType":"image/png","data":"` + base64.StdEncoding.EncodeToString([]byte("snapshot")) + `"}}`
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", reqBody)
	if status != http.StatusOK {
		t.Fatalf("send = %d, want 200; body=%s", status, body)
	}
	if svc.sent != "Make the button blue." {
		t.Fatalf("sent message = %q, want unchanged (attachment referencing happens in the manager)", svc.sent)
	}
	if svc.sentAttachment == nil {
		t.Fatal("sentAttachment is nil, want the decoded attachment")
	}
	if svc.sentAttachment.Ext != ".png" || string(svc.sentAttachment.Data) != "snapshot" {
		t.Fatalf("sentAttachment = %+v, want Ext=.png Data=snapshot", svc.sentAttachment)
	}
	if svc.sentDeliveryOptions.AuthoredByUser {
		t.Fatal("ordinary automation send was marked user-authored")
	}
}

func TestSessionsAPI_SendToAChatOpenElsewhereIsAConflict(t *testing.T) {
	svc := newFakeSessionService()
	svc.sendErr = fmt.Errorf("send ao-1: %w", chatsvc.ErrChatOpenElsewhere)
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", `{"message":"Do the next step","senderSessionId":"ao-orchestrator"}`)
	assertErrorCode(t, body, status, http.StatusConflict, "CHAT_OPEN_ELSEWHERE")
}

func TestSessionsAPI_SendCarriesUserAuthorshipSeparatelyFromDelivery(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", `{"message":"Move this control.","userAuthored":true}`)
	if status != http.StatusOK {
		t.Fatalf("send = %d, want 200; body=%s", status, body)
	}
	if !svc.sentDeliveryOptions.AuthoredByUser {
		t.Fatal("send dropped user-authored delivery fact")
	}
}

func TestSessionsAPI_SendReportsTheDeliveryState(t *testing.T) {
	svc := newFakeSessionService()
	svc.deliveryState = ports.MessageDeliveryQueued
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", `{"message":"Also update the changelog.","senderSessionId":"ao-2"}`)
	var got controllers.SendSessionMessageResponse
	if status != http.StatusOK || json.Unmarshal(body, &got) != nil || got.Delivery != "queued" || !got.OK {
		t.Fatalf("send = %d %s, want 200 with delivery queued", status, body)
	}

	// A sender that reports no state (the plain path) leaves the field out, so
	// older clients and the documented default both read it as accepted.
	svc.deliveryState = ""
	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", `{"message":"hi","userAuthored":true}`)
	if status != http.StatusOK || strings.Contains(string(body), `"delivery"`) {
		t.Fatalf("send = %d %s, want 200 without a delivery field", status, body)
	}
}

func TestSessionsAPI_SendRejectsUnsupportedAttachmentType(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())

	reqBody := `{"message":"Make the button blue.","attachment":{"mimeType":"image/svg+xml","data":"` + base64.StdEncoding.EncodeToString([]byte("<svg/>")) + `"}}`
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", reqBody)
	assertErrorCode(t, body, status, http.StatusBadRequest, "UNSUPPORTED_ATTACHMENT_TYPE")
}

func TestSessionsAPI_SendRejectsOversizedBody(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	// A body past the ~69 MiB send attachment cap is rejected while decoding
	// (MaxBytesReader), before attachment size validation and without
	// materializing the whole body. 80 MiB of base64 comfortably exceeds the cap.
	oversized := `{"message":"Make the button blue.","attachment":{"mimeType":"image/png","data":"` +
		strings.Repeat("A", 80<<20) + `"}}`
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", oversized)
	assertErrorCode(t, body, status, http.StatusBadRequest, "INVALID_JSON")
	if svc.sent != "" {
		t.Fatalf("send service called with oversized body: %q", svc.sent)
	}
}

func TestSessionsAPI_CleanupWithProjectFilter(t *testing.T) {
	svc := newFakeSessionService()
	svc.cleanupResult = []domain.SessionID{"ao-1"}
	svc.cleanupSkipped = []sessionsvc.CleanupSkipped{{SessionID: "ao-2", Code: domain.CleanupSkipDirty, Reason: "workspace has uncommitted changes"}}
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/cleanup?project=ao", "")
	if status != http.StatusOK {
		t.Fatalf("cleanup = %d, want 200; body=%s", status, body)
	}
	var got struct {
		OK      bool     `json:"ok"`
		Cleaned []string `json:"cleaned"`
		Skipped []struct {
			SessionID string `json:"sessionId"`
			Code      string `json:"code"`
			Reason    string `json:"reason"`
		} `json:"skipped"`
	}
	mustJSON(t, body, &got)
	if !got.OK || len(got.Cleaned) != 1 || got.Cleaned[0] != "ao-1" {
		t.Fatalf("cleanup response = %#v", got)
	}
	if len(got.Skipped) != 1 || got.Skipped[0].SessionID != "ao-2" || got.Skipped[0].Code != "dirty" ||
		got.Skipped[0].Reason != "workspace has uncommitted changes" {
		t.Fatalf("cleanup skipped = %#v, want preserved workspace with code and reason", got.Skipped)
	}
	if len(svc.cleanupProjects) != 1 || svc.cleanupProjects[0] != "ao" {
		t.Fatalf("cleanupProjects = %#v, want [ao]", svc.cleanupProjects)
	}
}

// The schema's enum for a cleanup skip code must list exactly the codes the
// session manager can report.
func TestCleanupSkippedSessionCodeEnumMatchesDomain(t *testing.T) {
	field, _ := reflect.TypeFor[controllers.CleanupSkippedSession]().FieldByName("Code")
	want := make([]string, 0, len(domain.CleanupSkipCodes))
	for _, code := range domain.CleanupSkipCodes {
		want = append(want, string(code))
	}
	if got := strings.Split(field.Tag.Get("enum"), ","); !slices.Equal(got, want) {
		t.Fatalf("enum = %q, want %q", got, want)
	}
}

func TestSessionsAPI_CleanupWithoutProjectFilter(t *testing.T) {
	svc := newFakeSessionService()
	svc.cleanupResult = []domain.SessionID{"ao-1", "other-1"}
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/cleanup", "")
	if status != http.StatusOK {
		t.Fatalf("cleanup = %d, want 200; body=%s", status, body)
	}
	var got struct {
		Cleaned []string `json:"cleaned"`
	}
	mustJSON(t, body, &got)
	if len(got.Cleaned) != 2 || got.Cleaned[0] != "ao-1" || got.Cleaned[1] != "other-1" {
		t.Fatalf("cleanup response = %#v", got)
	}
	if len(svc.cleanupProjects) != 1 || svc.cleanupProjects[0] != "" {
		t.Fatalf("cleanupProjects = %#v, want empty project filter", svc.cleanupProjects)
	}
}

type sessionBody struct {
	ID               string `json:"id"`
	ProjectID        string `json:"projectId"`
	IssueID          string `json:"issueId"`
	Kind             string `json:"kind"`
	Harness          string `json:"harness"`
	DisplayName      string `json:"displayName"`
	Branch           string `json:"branch"`
	Status           string `json:"status"`
	SCMStatus        string `json:"scmStatus"`
	KanbanColumn     string `json:"kanbanColumn"`
	DisplayStatus    string `json:"displayStatus"`
	TerminalHandleID string `json:"terminalHandleId"`
}

func TestSessionsAPI_PRRoutes(t *testing.T) {
	svc := newFakeSessionService()
	svc.linkedPRs = []domain.ChangeRequestReference{{URL: "https://gitlab.com/release/notes/-/merge_requests/9", Provider: "gitlab", Host: "gitlab.com", Repository: "release/notes", Number: 9}}
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1/pr", "")
	if status != http.StatusOK {
		t.Fatalf("GET PRs = %d body=%s", status, body)
	}
	var listed struct {
		SessionID string `json:"sessionId"`
		LinkedPRs []struct {
			URL  string `json:"url"`
			Repo string `json:"repo"`
		} `json:"linkedPrs"`
		PRs []struct {
			URL            string `json:"url"`
			Number         int    `json:"number"`
			Title          string `json:"title"`
			State          string `json:"state"`
			StateChangedAt string `json:"stateChangedAt"`
			CreatedAt      string `json:"createdAt"`
			CI             struct {
				State         string `json:"state"`
				FailingChecks []struct {
					Name       string `json:"name"`
					Status     string `json:"status"`
					Conclusion string `json:"conclusion"`
					URL        string `json:"url"`
					LogTail    string `json:"logTail"`
				} `json:"failingChecks"`
			} `json:"ci"`
			Review struct {
				Decision     string `json:"decision"`
				UnresolvedBy []struct {
					ReviewerID string `json:"reviewerId"`
					Count      int    `json:"count"`
					ReviewURL  string `json:"reviewUrl"`
					Links      []struct {
						URL  string `json:"url"`
						File string `json:"file"`
						Line int    `json:"line"`
						Body string `json:"body"`
					} `json:"links"`
				} `json:"unresolvedBy"`
			} `json:"review"`
			Mergeability struct {
				State         string   `json:"state"`
				Reasons       []string `json:"reasons"`
				PRURL         string   `json:"prUrl"`
				ConflictFiles []struct {
					Path string `json:"path"`
				} `json:"conflictFiles"`
			} `json:"mergeability"`
		} `json:"prs"`
	}
	mustJSON(t, body, &listed)
	if listed.SessionID != "ao-1" || len(listed.PRs) != 1 || listed.PRs[0].State != "open" || listed.PRs[0].Title == "" {
		t.Fatalf("GET shape = %#v", listed)
	}
	if len(listed.LinkedPRs) != 1 || listed.LinkedPRs[0].Repo != "release/notes" || listed.LinkedPRs[0].URL != svc.linkedPRs[0].URL {
		t.Fatalf("linked PRs = %#v", listed.LinkedPRs)
	}
	if listed.PRs[0].StateChangedAt != "2026-06-04T11:30:00Z" {
		t.Fatalf("stateChangedAt = %q, want backend-selected PR state time", listed.PRs[0].StateChangedAt)
	}
	if listed.PRs[0].CreatedAt != "2026-06-04T09:00:00Z" {
		t.Fatalf("createdAt = %q, want provider PR creation time", listed.PRs[0].CreatedAt)
	}
	if checks := listed.PRs[0].CI.FailingChecks; len(checks) != 1 || checks[0].Name != "unit" || checks[0].LogTail != "" {
		t.Fatalf("failing checks = %#v", checks)
	}
	if reviewers := listed.PRs[0].Review.UnresolvedBy; len(reviewers) != 1 || reviewers[0].ReviewerID != "reviewer-a" || reviewers[0].ReviewURL == "" || reviewers[0].Links[0].Body != "" {
		t.Fatalf("reviewers = %#v", reviewers)
	}
	if merge := listed.PRs[0].Mergeability; merge.State != "conflicting" || len(merge.ConflictFiles) != 0 || merge.PRURL == "" {
		t.Fatalf("mergeability = %#v", merge)
	}

	body, status, _ = doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/pr/claim", `{"pr":"142"}`)
	if status != http.StatusOK {
		t.Fatalf("claim = %d body=%s", status, body)
	}
	var claimed struct {
		OK            bool     `json:"ok"`
		SessionID     string   `json:"sessionId"`
		PRs           []any    `json:"prs"`
		BranchChanged bool     `json:"branchChanged"`
		TakenOverFrom []string `json:"takenOverFrom"`
	}
	mustJSON(t, body, &claimed)
	if !claimed.OK || claimed.SessionID != "ao-1" || len(claimed.PRs) != 1 || !claimed.BranchChanged || len(claimed.TakenOverFrom) != 0 {
		t.Fatalf("claim shape = %#v", claimed)
	}
}

func TestSessionPRSummaryOmitsUnavailableLifecycleTimes(t *testing.T) {
	payload, err := json.Marshal(controllers.NewSessionPRSummary(sessionsvc.PRSummary{}))
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(payload, &got); err != nil {
		t.Fatal(err)
	}
	if _, ok := got["createdAt"]; ok {
		t.Fatalf("createdAt must be omitted when provider creation time is unavailable: %s", payload)
	}
	if _, ok := got["stateChangedAt"]; ok {
		t.Fatalf("stateChangedAt must be omitted when lifecycle time is unavailable: %s", payload)
	}
}

// A mergeable or not-yet-observed PR has no blocking reasons. The contract
// types reasons as a string array and the desktop reads it with .includes, so
// "no reasons" must serialize as [] and never as null, which crashed the
// session inspector for every open mergeable PR.
func TestSessionPRSummaryReasonsAreNeverNull(t *testing.T) {
	for _, state := range []domain.Mergeability{domain.MergeMergeable, domain.MergeUnknown} {
		payload, err := json.Marshal(controllers.NewSessionPRSummary(sessionsvc.PRSummary{
			State:        domain.PRStateOpen,
			Mergeability: sessionsvc.PRMergeabilitySummary{State: state},
		}))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(payload), `"reasons":[]`) {
			t.Fatalf("%s mergeability must serialize reasons as [], got %s", state, payload)
		}
	}
}

func TestSessionsAPI_ClaimPRErrors(t *testing.T) {
	cases := []struct {
		name string
		body string
		err  error
		code int
		want string
	}{
		{"bad json", `{`, nil, http.StatusBadRequest, "INVALID_JSON"},
		{"missing pr", `{}`, nil, http.StatusBadRequest, "PR_REQUIRED"},
		{"invalid ref", `{"pr":"x"}`, sessionsvc.ErrInvalidPRRef, http.StatusBadRequest, "INVALID_PR_REF"},
		{"session missing", `{"pr":"142"}`, apierr.NotFound("SESSION_NOT_FOUND", "Unknown session"), http.StatusNotFound, "SESSION_NOT_FOUND"},
		{"pr missing", `{"pr":"142"}`, sessionsvc.ErrPRNotFound, http.StatusNotFound, "PR_NOT_FOUND"},
		{"not open", `{"pr":"142"}`, sessionsvc.ErrPRNotOpen, http.StatusConflict, "PR_NOT_OPEN"},
		{"claimed", `{"pr":"142","allowTakeover":false}`, ports.PRClaimedByActiveSessionError{Owner: "ao-2"}, http.StatusConflict, "PR_CLAIMED_BY_ACTIVE_SESSION"},
		{"not claimable", `{"pr":"142"}`, sessionsvc.ErrSessionNotClaimable, http.StatusUnprocessableEntity, "SESSION_NOT_CLAIMABLE"},
		{"mismatch", `{"pr":"142"}`, sessionsvc.ErrProjectMismatch, http.StatusUnprocessableEntity, "PR_PROJECT_MISMATCH"},
		{"scm", `{"pr":"142"}`, sessionsvc.ErrSCMUnavailable, http.StatusServiceUnavailable, "SCM_UNAVAILABLE"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := newFakeSessionService()
			svc.claimErr = tc.err
			srv := newSessionTestServer(t, svc)
			body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/pr/claim", tc.body)
			assertErrorCode(t, body, status, tc.code, tc.want)
			if tc.want == "PR_PROJECT_MISMATCH" {
				for _, hint := range []string{"registered workspace child origin", "ao project get", "full PR/MR URL", "valid root origin", "For single-repo forks", "canonicalRepoURL", "--canonical-repo-url", "--config-json", "Git remotes"} {
					if !strings.Contains(string(body), hint) {
						t.Fatalf("mismatch missing %q guidance: %s", hint, body)
					}
				}
			}
			if tc.want == "INVALID_PR_REF" && !strings.Contains(string(body), "For a workspace child repository, pass its full PR/MR URL") {
				t.Fatalf("invalid ref missing workspace guidance: %s", body)
			}
		})
	}
}

func TestSessionsAPI_SendCarriesCooperativeSenderWithoutHumanAuthorship(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, "POST", "/api/v1/sessions/ao-1/send", `{"message":"Do the next step","senderSessionId":"ao-orchestrator"}`)
	if status != http.StatusOK {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if svc.sentDeliveryOptions.SenderSessionID != "ao-orchestrator" || svc.sentDeliveryOptions.AuthoredByUser {
		t.Fatalf("options=%+v", svc.sentDeliveryOptions)
	}
}

func TestSessionsAPI_InteractionRecencyKeepsHumanTimestampSeparate(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	human := time.Date(2026, 10, 1, 12, 0, 0, 0, time.UTC)
	direction := human.Add(time.Hour)
	rec := svc.sessions["ao-1"]
	rec.Metadata.LatestUserPromptAt = human
	rec.Metadata.LatestInteractionAt = direction
	svc.sessions["ao-1"] = rec
	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions/ao-1", "")
	if status != http.StatusOK {
		t.Fatalf("status=%d body=%s", status, body)
	}
	var response struct {
		Session struct {
			LastUserMessageAt time.Time `json:"lastUserMessageAt"`
			LastInteractionAt time.Time `json:"lastInteractionAt"`
		} `json:"session"`
	}
	if err := json.Unmarshal(body, &response); err != nil {
		t.Fatal(err)
	}
	if !response.Session.LastUserMessageAt.Equal(human) || !response.Session.LastInteractionAt.Equal(direction) {
		t.Fatalf("timestamps=%+v", response)
	}
	// A later human prompt participates without rewriting the orchestration fact.
	rec.Metadata.LatestUserPromptAt = direction.Add(time.Hour)
	svc.sessions["ao-1"] = rec
	body, _, _ = doRequest(t, srv, "GET", "/api/v1/sessions/ao-1", "")
	if err := json.Unmarshal(body, &response); err != nil {
		t.Fatal(err)
	}
	if !response.Session.LastInteractionAt.Equal(rec.Metadata.LatestUserPromptAt) {
		t.Fatalf("new human recency=%v", response.Session.LastInteractionAt)
	}
}

func (f *fakeSessionService) RequestKill(ctx context.Context, id domain.SessionID) (sessionmanager.KillResult, error) {
	freed, err := f.Kill(ctx, id)
	return sessionmanager.KillResult{Freed: freed && !f.cleanupPending, CleanupPending: f.cleanupPending}, err
}

func TestSessionsAPI_KillKeepsArtifactsByDefault(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/kill", "")
	if status != http.StatusOK || strings.Contains(string(body), "artifactsDeleted") {
		t.Fatalf("kill response = %d %s", status, body)
	}
	if len(svc.artifactsDeleted) != 0 {
		t.Fatalf("artifacts deleted without the flag: %v", svc.artifactsDeleted)
	}
}

func TestSessionsAPI_KillDeletesArtifactsWhenAsked(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/kill", `{"deleteArtifacts":true}`)
	var result struct {
		ArtifactsDeleted bool `json:"artifactsDeleted"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK || !result.ArtifactsDeleted || !svc.sessions["ao-1"].IsTerminated {
		t.Fatalf("kill response = %d %s", status, body)
	}
	if len(svc.artifactsDeleted) != 1 || svc.artifactsDeleted[0] != "ao-1" || len(svc.artifactFilesDeleted[0]) != 0 {
		t.Fatalf("artifactsDeleted = %v with files %v, want [ao-1] with none", svc.artifactsDeleted, svc.artifactFilesDeleted)
	}
}

func TestSessionsAPI_KillDeletesOnlyTheArtifactFilesGiven(t *testing.T) {
	svc := newFakeSessionService()
	svc.artifactsKept = []string{"art-2"}
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/kill", `{"deleteArtifactFiles":[{"path":"report.html","id":"art-1","deleteToken":"one"},{"path":"Brand.icon/icon.json","id":"art-2","deleteToken":"two"}]}`)
	if status != http.StatusOK || !strings.Contains(string(body), `"artifactsDeleted":true,"keptArtifactIds":["art-2"]`) {
		t.Fatalf("kill response = %d %s", status, body)
	}
	want := map[string]domain.CountedArtifact{"report.html": {ID: "art-1", DeleteToken: "one"}, "Brand.icon/icon.json": {ID: "art-2", DeleteToken: "two"}}
	if len(svc.artifactFilesDeleted) != 1 || !maps.Equal(svc.artifactFilesDeleted[0], want) {
		t.Fatalf("artifact files deleted = %v, want [%v]", svc.artifactFilesDeleted, want)
	}
}

func TestSessionsAPI_KillDeletesNothingWhenAFileIsNamedTwiceWithAnotherID(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/kill", `{"deleteArtifactFiles":[{"path":"report.html","id":"art-old","deleteToken":"one"},{"path":"report.html","id":"art-1","deleteToken":"one"}]}`)
	if status != http.StatusOK || strings.Contains(string(body), "artifactsDeleted") || !svc.sessions["ao-1"].IsTerminated {
		t.Fatalf("kill response = %d %s", status, body)
	}
	if len(svc.artifactsDeleted) != 0 {
		t.Fatalf("artifacts deleted = %v with files %v, want none", svc.artifactsDeleted, svc.artifactFilesDeleted)
	}
}

func TestSessionsAPI_KillSucceedsWhenArtifactDeleteFails(t *testing.T) {
	svc := newFakeSessionService()
	svc.deleteArtifactsErr = errors.New("disk busy")
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/kill", `{"deleteArtifacts":true}`)
	if status != http.StatusOK || strings.Contains(string(body), "artifactsDeleted") || !svc.sessions["ao-1"].IsTerminated {
		t.Fatalf("kill response = %d %s", status, body)
	}
}

func TestSessionsAPI_KillRejectsMalformedBody(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	_, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/kill", `{"deleteArtifacts":`)
	if status != http.StatusBadRequest || svc.sessions["ao-1"].IsTerminated {
		t.Fatalf("status = %d terminated=%v, want 400 and a live session", status, svc.sessions["ao-1"].IsTerminated)
	}
}

func TestSessionsAPI_KillReportsAcceptedCleanup(t *testing.T) {
	svc := newFakeSessionService()
	svc.cleanupPending = true
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodPost, "/api/v1/sessions/ao-1/kill", "")
	var result struct {
		CleanupPending bool `json:"cleanupPending"`
		Freed          bool `json:"freed"`
	}
	if err := json.Unmarshal(body, &result); err != nil {
		t.Fatal(err)
	}
	if status != http.StatusOK || !result.CleanupPending || result.Freed || !svc.sessions["ao-1"].IsTerminated {
		t.Fatalf("accepted cleanup response = %d %s", status, body)
	}
}

func (f *fakeSessionService) GetWorkspaceSnapshotFile(ctx context.Context, id domain.SessionID, input sessionsvc.WorkspaceSelectionRevisionInput) (sessionsvc.WorkspaceFileDetail, error) {
	f.workspaceSnapshotInput = input
	file, err := f.GetWorkspaceFile(ctx, id, input.Path, "")
	file.Historical = true
	return file, err
}
func (f *fakeSessionService) ListWorkspaceSnapshotTree(ctx context.Context, id domain.SessionID, input sessionsvc.WorkspaceSelectionRevisionInput, filter string) (sessionsvc.WorkspaceTree, error) {
	f.workspaceSnapshotInput = input
	f.workspaceSnapshotFilter = filter
	tree, err := f.ListWorkspaceTree(ctx, id, input.Path)
	tree.Snapshot = true
	return tree, err
}

func (f *fakeSessionService) GetWorkspaceSnapshotBlob(ctx context.Context, id domain.SessionID, input sessionsvc.WorkspaceSelectionRevisionInput) (sessionsvc.WorkspaceFileBlob, error) {
	f.workspaceSnapshotInput = input
	return f.GetWorkspaceFileBlob(ctx, id, input.Path, input.Side)
}

func TestSessionsAPI_SnapshotReadsCarrySourceAndSelection(t *testing.T) {
	for _, route := range []string{"file", "tree", "file/blob"} {
		t.Run(route, func(t *testing.T) {
			svc := newFakeSessionService()
			srv := newSessionTestServer(t, svc)
			sha := strings.Repeat("a", 40)
			body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/"+route+"?snapshot=true&path=src&branch=feature&expectedTipSha="+sha+"&commitShas="+sha+"&filter=needle", "")
			if status != http.StatusOK {
				t.Fatalf("status=%d body=%s", status, body)
			}
			got := svc.workspaceSnapshotInput
			if got.Path != "src" || got.View.Branch != "feature" || got.View.ExpectedTipSHA != sha || len(got.CommitSHAs) != 1 || got.CommitSHAs[0] != sha {
				t.Fatalf("snapshot input=%+v", got)
			}
			if route == "tree" && (svc.workspaceSnapshotFilter != "needle" || !strings.Contains(string(body), `"snapshot":true`)) {
				t.Fatalf("tree=%s filter=%s", body, svc.workspaceSnapshotFilter)
			}
			if route == "file" && !strings.Contains(string(body), `"historical":true`) {
				t.Fatalf("snapshot file missing its marker: %s", body)
			}
		})
	}
}

func TestSessionsAPI_SnapshotRejectsMalformedSource(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/file?snapshot=true&path=src&prNumber=invalid", "")
	if status != http.StatusBadRequest || !strings.Contains(string(body), "INVALID_WORKSPACE_VIEW") {
		t.Fatalf("response=%d %s", status, body)
	}
}

func TestSessionsAPI_SourceSelectorCannotFallBackToLiveFiles(t *testing.T) {
	for _, route := range []string{"file", "tree", "file/blob"} {
		t.Run(route, func(t *testing.T) {
			svc := newFakeSessionService()
			srv := newSessionTestServer(t, svc)
			body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/"+route+"?path=src&branch=feature", "")
			if status != http.StatusOK || svc.workspaceSnapshotInput.View.Branch != "feature" {
				t.Fatalf("source selector fell back to the worktree: %d %s input=%+v", status, body, svc.workspaceSnapshotInput)
			}
		})
	}
}

func TestSessionsAPI_LegacyPreviewDocumentsHaveNoAPIOrigin(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"index.html", "report.md", "image.svg", "asset.js"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("<script>window.preview=true</script>"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	svc := newFakeSessionService()
	sess := svc.sessions["ao-1"]
	sess.Metadata.WorkspacePath = root
	svc.sessions["ao-1"] = sess
	srv := newSessionTestServer(t, svc)
	previewURL, err := previewutil.FileURL(srv.URL, "ao-1", "index.html")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"index.html", "report.md", "image.svg", "asset.js"} {
		_, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/"+name, "")
		if status != 200 || headers.Get("Content-Security-Policy") != "sandbox allow-scripts allow-forms" || headers.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("legacy %s: status=%d headers=%v", name, status, headers)
		}
		_, status, headers = doPreviewOriginRequest(t, srv, previewURL, "/"+name)
		if status != 200 || headers.Get("Content-Security-Policy") != "" {
			t.Fatalf("isolated %s: status=%d headers=%v", name, status, headers)
		}
	}
}

func (f *fakeSessionService) Delete(_ context.Context, id domain.SessionID, cleanup bool) error {
	if f.deleteErr != nil {
		return f.deleteErr
	}
	f.deleted = append(f.deleted, id)
	f.deleteCleanup = append(f.deleteCleanup, cleanup)
	return nil
}

func TestSessionsAPI_DeleteSession(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodDelete, "/api/v1/sessions/ao-1", "")
	if status != http.StatusOK {
		t.Fatalf("delete = %d, want 200; body=%s", status, body)
	}
	var got struct {
		OK        bool   `json:"ok"`
		SessionID string `json:"sessionId"`
	}
	mustJSON(t, body, &got)
	if !got.OK || got.SessionID != "ao-1" || len(svc.deleted) != 1 || svc.deleted[0] != "ao-1" {
		t.Fatalf("delete response = %#v, deleted = %v", got, svc.deleted)
	}
	if _, status, _ := doRequest(t, srv, http.MethodDelete, "/api/v1/sessions/ao-1?cleanup=true", ""); status != http.StatusOK {
		t.Fatalf("delete with cleanup = %d, want 200", status)
	}
	if !slices.Equal(svc.deleteCleanup, []bool{false, true}) {
		t.Fatalf("cleanup flags = %v, want [false true]", svc.deleteCleanup)
	}
}

func TestSessionsAPI_DeleteSessionRefusal(t *testing.T) {
	svc := newFakeSessionService()
	svc.deleteErr = apierr.Conflict("WORKSPACE_NOT_RELEASED", "The session's worktree has not been cleaned up yet.", nil)
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, http.MethodDelete, "/api/v1/sessions/ao-1", "")
	if status != http.StatusConflict || !strings.Contains(string(body), "WORKSPACE_NOT_RELEASED") {
		t.Fatalf("delete = %d %s, want 409 WORKSPACE_NOT_RELEASED", status, body)
	}
}

// An artifact file's response names the file its path resolves to, so the
// desktop can keep a shared page's files to the page's own folder.
func TestSessionsAPI_PreviewArtifactNamesResolvedPath(t *testing.T) {
	artifacts := t.TempDir()
	for _, dir := range []string{"docs", "private"} {
		if err := os.MkdirAll(filepath.Join(artifacts, dir), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"docs/a b.png", "private/customer.png"} {
		if err := os.WriteFile(filepath.Join(artifacts, filepath.FromSlash(name)), []byte("png"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join("..", "private", "customer.png"), filepath.Join(artifacts, "docs", "link.png")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	svc := newFakeSessionService()
	s := svc.sessions["ao-1"]
	s.Metadata = domain.SessionMetadata{WorkspacePath: t.TempDir(), ArtifactDir: artifacts}
	svc.sessions["ao-1"] = s
	srv := newSessionTestServer(t, svc)
	for _, tc := range []struct{ path, want string }{
		{"docs/a%20b.png", "docs/a%20b.png"},
		{"docs/link.png", "private/customer.png"},
	} {
		_, status, headers := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/preview/files/"+tc.path+"?source=artifact&raw=true", "")
		if status != http.StatusOK || headers.Get(previewutil.ResolvedPathHeader) != tc.want {
			t.Fatalf("%s: status %d, %s = %q, want %q", tc.path, status, previewutil.ResolvedPathHeader, headers.Get(previewutil.ResolvedPathHeader), tc.want)
		}
	}
}

// `notes.txt ` and `notes.txt` are different files. A trimmed read handed the
// editor the sibling's content and fingerprint, so the next save was stale.
func TestSessionsAPI_FileReadsKeepBoundarySpacesInPath(t *testing.T) {
	srv := newSessionTestServer(t, newFakeSessionService())
	for _, route := range []string{"workspace/file", "memory/file"} {
		for _, name := range []string{"notes.txt ", " notes.txt"} {
			body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/"+route+"?path="+url.QueryEscape(name), "")
			if status != http.StatusOK {
				t.Fatalf("GET %s %q = %d; body=%s", route, name, status, body)
			}
			var got struct {
				Path string `json:"path"`
			}
			if err := json.Unmarshal(body, &got); err != nil {
				t.Fatal(err)
			}
			if got.Path != name {
				t.Fatalf("GET %s read %q, want %q", route, got.Path, name)
			}
		}
		if _, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/"+route+"?path="+url.QueryEscape("  "), ""); status != http.StatusBadRequest {
			t.Fatalf("GET %s with a blank path = %d, want 400", route, status)
		}
	}
}

func TestSessionsAPI_FileRevisionKeepsBoundarySpacesInPath(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)
	body, status, _ := doRequest(t, srv, http.MethodGet, "/api/v1/sessions/ao-1/workspace/file/revision?side=after&path="+url.QueryEscape("notes.txt "), "")
	if status != http.StatusOK {
		t.Fatalf("GET revision = %d; body=%s", status, body)
	}
	if svc.workspaceRevisionPath != "notes.txt " {
		t.Fatalf("revision read %q, want %q", svc.workspaceRevisionPath, "notes.txt ")
	}
}

// Bots are retired: their list filter is refused, never ignored, so an old
// client cannot mistake every session for one bot's. The parent filter, which
// sessions use for the workers they started, stays.
func TestSessionsAPI_ListRefusesTheRetiredBotFilter(t *testing.T) {
	svc := newFakeSessionService()
	srv := newSessionTestServer(t, svc)

	body, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions?botId=bot-1", "")
	if status != http.StatusBadRequest || !strings.Contains(string(body), "no longer supported") {
		t.Fatalf("GET sessions?botId = %d %s, want 400 naming the retired filter", status, body)
	}
	for _, query := range []string{"project=ao", "parentSessionId=ao-1"} {
		if _, status, _ := doRequest(t, srv, "GET", "/api/v1/sessions?"+query, ""); status != http.StatusOK {
			t.Fatalf("GET sessions?%s = %d, want 200", query, status)
		}
	}
}
