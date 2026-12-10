package controllers

import (
	"cmp"
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/access"
	"github.com/aoagents/agent-orchestrator/backend/internal/approval"
	"github.com/aoagents/agent-orchestrator/backend/internal/caller"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/envelope"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/requestscope"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
)

// WorkerSpawnProposal contains the inputs accepted by the worker approval endpoint.
type WorkerSpawnProposal struct {
	ProjectID           domain.ProjectID    `json:"projectId"`
	ParentSessionID     domain.SessionID    `json:"parentSessionId"`
	Kind                domain.SessionKind  `json:"kind,omitempty"`
	Harness             domain.AgentHarness `json:"harness,omitempty"`
	Mode                domain.SessionMode  `json:"mode,omitempty"`
	Model               string              `json:"model,omitempty"`
	Effort              string              `json:"effort,omitempty"`
	Branch              string              `json:"branch,omitempty"`
	BaseBranch          string              `json:"baseBranch,omitempty"`
	DisplayName         string              `json:"displayName,omitempty"`
	DisplayNameExplicit bool                `json:"displayNameExplicit,omitempty"`
	Prompt              string              `json:"prompt"`
	ClientRequestID     string              `json:"clientRequestId,omitempty"`
	Async               bool                `json:"async"`
}

type workerSpawnState struct {
	worker                                               approval.WorkerSpawn
	callerRole                                           domain.SessionKind
	callerHarness                                        domain.AgentHarness
	generation, conversation, branch, projectFingerprint string
}

func (c *SessionsController) workerSpawnState(r *http.Request, in WorkerSpawnProposal) (workerSpawnState, error) {
	var state workerSpawnState
	ctx := r.Context()
	who := access.CallerFrom(ctx)
	refused := apierr.Forbidden("WORKER_SPAWN_REFUSED", "Approval is available only to an active Auto chat starting a worker in its own project")
	if who.Kind != access.CallerSession || who.Grant != nil || who.ID == "" || who.ID != caller.From(ctx) ||
		who.ID != string(in.ParentSessionID) || in.ProjectID == "" || requestscope.IsLAN(ctx) ||
		r.Header.Get("X-AO-Side-Conversation") != "" {
		return state, refused
	}
	parent, err := c.Svc.GetRecord(ctx, in.ParentSessionID)
	if err != nil {
		return state, err
	}
	if parent.ID != in.ParentSessionID || parent.ProjectID != in.ProjectID || parent.BotID != "" || parent.IsTerminated ||
		parent.Mode != domain.SessionModeChat || parent.HibernatedAt != nil || parent.IsTaskPreparation ||
		(parent.Kind != domain.KindWorker && parent.Kind != domain.KindOrchestrator) || parent.ProvisionState.WithDefault() != domain.SessionProvisionReady {
		return state, refused
	}
	var snap chatsvc.Snapshot
	if paged, ok := c.Conversations.(pagedConversationService); ok {
		snap, err = paged.SnapshotPage(ctx, parent.ID, 0, 0, 1)
	} else {
		snap, err = c.Conversations.Snapshot(ctx, parent.ID)
	}
	if err != nil {
		return state, err
	}
	conv := snap.Conversation
	if (snap.Controller != ports.ChatControllerBusy && snap.Controller != ports.ChatControllerReady) ||
		snap.SessionID != parent.ID || snap.Harness != parent.Harness || conv.ID == "" || conv.ReviewID != "" ||
		conv.SessionID != parent.ID || conv.ProjectID != parent.ProjectID || conv.Settings.PlanMode || conv.Settings.ApprovalMode != domain.PermissionModeAuto {
		return state, refused
	}
	project, err := c.Projects.Get(ctx, in.ProjectID)
	if err != nil {
		return state, err
	}
	if project.Status != "ok" || project.Project == nil || project.Project.ID != in.ProjectID || project.Project.Config == nil {
		return state, refused
	}
	cfg := *project.Project.Config
	harness := cmp.Or(in.Harness, cfg.Worker.Harness)
	if harness == "" {
		return state, refused
	}
	defaults := sessionmanager.WorkerAgentConfig(harness, cfg)
	perm := defaults.Permissions
	if perm == "" || domain.PortablePermissionMode(harness, perm) == domain.PermissionModeBypassPermissions {
		perm = domain.PermissionModeAuto
	}
	mode := in.Mode
	if mode == "" {
		settings, err := c.Settings.Get(ctx)
		if err != nil {
			return state, err
		}
		mode = domain.NormalizeSessionMode(settings.DefaultSessionMode)
	}
	state.worker = approval.WorkerSpawn{ParentSessionID: parent.ID, ProjectID: parent.ProjectID, Harness: harness,
		Mode: mode, Permissions: perm, Model: cmp.Or(in.Model, defaults.Model), Effort: cmp.Or(in.Effort, defaults.Effort),
		DisplayName: in.DisplayName, Branch: in.Branch, BaseBranch: in.BaseBranch, Prompt: in.Prompt}
	state.callerRole, state.callerHarness = parent.Kind, parent.Harness
	state.generation, state.conversation, state.branch = parent.Metadata.ControllerGeneration, conv.ID, conv.ActiveBranchID
	state.projectFingerprint = clientRequestFingerprint("worker approval", project.Project, nil)
	return state, nil
}

func (c *SessionsController) proposeWorker(w http.ResponseWriter, r *http.Request) {
	if c.Svc == nil || c.Projects == nil || c.Settings == nil || c.Conversations == nil || c.Approvals == nil {
		envelope.WriteError(w, r, apierr.Unavailable("WORKER_APPROVAL_UNAVAILABLE", "Orchestrator cannot request approval for this worker"))
		return
	}
	var in WorkerSpawnProposal
	r.Body = http.MaxBytesReader(w, r.Body, 2*maxPromptLen)
	if err := decodeJSONStrict(r, &in); err != nil || (in.Kind != "" && in.Kind != domain.KindWorker) || (in.Mode != "" && !in.Mode.Valid()) ||
		strings.TrimSpace(in.Prompt) == "" || len(in.Prompt) > maxPromptLen || !validClientRequestID(in.ClientRequestID) {
		envelope.WriteAPIError(w, r, http.StatusBadRequest, "validation", "INVALID_WORKER_PROPOSAL", "Provide one ordinary worker with a prompt and valid session settings", nil)
		return
	}
	before, err := c.workerSpawnState(r, in)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	out, err := c.Approvals.Request(ctx, approval.Request{Kind: approval.KindWorkerSpawn, SessionID: string(in.ParentSessionID),
		Category: approval.KindWorkerSpawn, Action: "Start one worker in " + string(in.ProjectID), Worker: &before.worker, Timeout: 45 * time.Second})
	if err != nil || ctx.Err() != nil || out.Decision != approval.DecisionAllowOnce {
		envelope.WriteError(w, r, apierr.Forbidden("WORKER_SPAWN_NOT_APPROVED", "The worker was not started. An explicit Allow once decision in Orchestrator is required"))
		return
	}
	after, err := c.workerSpawnState(r, in)
	if err != nil {
		envelope.WriteError(w, r, err)
		return
	}
	if ctx.Err() != nil || before != after {
		envelope.WriteError(w, r, apierr.Conflict("WORKER_PROPOSAL_CHANGED", "The worker proposal expired or its settings changed. Request approval again", nil))
		return
	}
	worker := before.worker
	c.spawnSession(w, r, SpawnSessionRequest{ParentSessionID: worker.ParentSessionID, ProjectID: worker.ProjectID, Kind: domain.KindWorker,
		Harness: worker.Harness, Mode: worker.Mode, ApprovalMode: worker.Permissions, Model: worker.Model, Effort: worker.Effort, Prompt: worker.Prompt,
		DisplayName: worker.DisplayName, DisplayNameExplicit: worker.DisplayName != "", Branch: worker.Branch, BaseBranch: worker.BaseBranch,
		ClientRequestID: in.ClientRequestID, Async: true})
}
