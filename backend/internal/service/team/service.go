// Package team connects the Python-owned team workflow to AO's native sessions.
package team

import (
	"bytes"
	"context"
	"crypto/sha256"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	projectsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/project"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	// persistenthost owns the chat host descriptor the team-hook fence reads.
	// The import is that single record read; all provider control stays behind
	// the NativeSessions seam.
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/persistenthost"
)

//go:embed python/aoteam/*.py python/aoteam/protocol.md
var runtimeFiles embed.FS

type Projects interface {
	Get(context.Context, domain.ProjectID) (projectsvc.GetResult, error)
	List(context.Context) ([]projectsvc.Summary, error)
}

// NativeSessions is deliberately narrow so existing session services and fakes
// can supply the same lifecycle boundary without changing the native session kind.
type NativeSessions interface {
	GetRecord(context.Context, domain.SessionID) (domain.SessionRecord, error)
	Get(context.Context, domain.SessionID) (domain.Session, error)
	Spawn(context.Context, ports.SpawnConfig) (domain.Session, int, int, error)
	Send(context.Context, domain.SessionID, string, *ports.SpawnAttachment) error
	ExitAgent(context.Context, domain.SessionID) (sessionsvc.ExitAgentOutcome, error)
	ResumeAgent(context.Context, domain.SessionID) (sessionsvc.ResumeAgentOutcome, error)
}

type Request struct {
	Operation string          `json:"operation"`
	SessionID string          `json:"sessionId,omitempty"`
	Arguments json.RawMessage `json:"arguments,omitempty"`
}

type Service struct {
	linked *linkedQueue
	// linkedState holds the queue roles that linked chats received.
	linkedState linkedState
	dataDir     string
	projects    Projects
	sessions    NativeSessions
	log         *slog.Logger
	once        sync.Once
	runtime     string
	err         error
}

func New(dataDir string, projects Projects, sessions NativeSessions, log *slog.Logger) *Service {
	return &Service{dataDir: dataDir, projects: projects, sessions: sessions, log: log}
}

var safeID = regexp.MustCompile(`^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$`)

func (s *Service) statePath(project domain.ProjectID) (string, error) {
	if !safeID.MatchString(string(project)) {
		return "", apierr.Invalid("TEAM_PROJECT_REQUIRED", "A valid project ID is required", nil)
	}
	return filepath.Join(s.dataDir, "teams", string(project)), nil
}

func (s *Service) enabled(project domain.ProjectID) bool {
	path, err := s.statePath(project)
	if err != nil {
		return false
	}
	_, err = os.Stat(filepath.Join(path, "team.sqlite3"))
	return err == nil
}

func (s *Service) prepareRuntime() (string, error) {
	s.once.Do(func() {
		hash := sha256.New()
		_ = fs.WalkDir(runtimeFiles, "python", func(path string, entry fs.DirEntry, err error) error {
			if err != nil {
				return err
			}
			if !entry.IsDir() {
				data, readErr := runtimeFiles.ReadFile(path)
				if readErr != nil {
					return readErr
				}
				_, _ = hash.Write([]byte(path))
				_, _ = hash.Write(data)
			}
			return nil
		})
		s.runtime = filepath.Join(s.dataDir, "team-runtime", fmt.Sprintf("%x", hash.Sum(nil))[:16])
		s.err = fs.WalkDir(runtimeFiles, "python", func(path string, entry fs.DirEntry, err error) error {
			if err != nil || entry.IsDir() {
				return err
			}
			data, err := runtimeFiles.ReadFile(path)
			if err != nil {
				return err
			}
			target := filepath.Join(s.runtime, filepath.FromSlash(strings.TrimPrefix(path, "python/")))
			if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
				return err
			}
			return os.WriteFile(target, data, 0o600)
		})
	})
	return s.runtime, s.err
}

func pythonCommand() (string, error) {
	if configured := strings.TrimSpace(os.Getenv("AO_TEAM_PYTHON")); configured != "" {
		return configured, nil
	}
	for _, name := range []string{"python3", "python"} {
		if path, err := exec.LookPath(name); err == nil {
			return path, nil
		}
	}
	return "", fmt.Errorf("team workflow requires Python 3.11+; set AO_TEAM_PYTHON")
}

func (s *Service) call(ctx context.Context, project domain.ProjectID, session, operation string, arguments any) (json.RawMessage, error) {
	state, err := s.statePath(project)
	if err != nil {
		return nil, err
	}
	resolved, err := s.projects.Get(ctx, project)
	if err != nil {
		return nil, err
	}
	if resolved.Project == nil || resolved.Project.FolderMissing {
		return nil, apierr.Invalid("TEAM_PROJECT_UNAVAILABLE", "Project folder and configuration must be available", nil)
	}
	input := map[string]any{"project_id": project, "project_path": resolved.Project.Path,
		"state_path": state, "session_id": session, "operation": operation, "arguments": arguments}
	if operation == "queue" || operation == "queue-pr-sync" {
		// Placement comes from the execution daemon, never from a CLI flag.
		host, err := os.Hostname()
		if err != nil {
			return nil, err
		}
		input["execution_host"] = host
		if operation == "queue-pr-sync" {
			input["operation"] = "queue"
			input["queue_pr_sync"] = true
		}
	}
	if session != "" {
		record, err := s.sessions.GetRecord(ctx, domain.SessionID(session))
		if err != nil {
			return nil, err
		}
		if record.ProjectID != project {
			return nil, apierr.Invalid("TEAM_PROJECT_MISMATCH", "Agent session belongs to a different project", nil)
		}
		input["workspace_path"] = record.Metadata.WorkspacePath
	}
	return s.invokeRuntime(ctx, input)
}

func (s *Service) invokeRuntime(ctx context.Context, input map[string]any) (json.RawMessage, error) {
	runtime, err := s.prepareRuntime()
	if err != nil {
		return nil, err
	}
	python, err := pythonCommand()
	if err != nil {
		return nil, err
	}
	encoded, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	command := aoprocess.CommandContext(ctx, python, "-m", "aoteam.runtime")
	aoprocess.ConfigureTreeCancellation(command)
	command.Env = append(os.Environ(), "PYTHONPATH="+runtime, "PYTHONIOENCODING=utf-8", "PYTHONDONTWRITEBYTECODE=1")
	command.Stdin = bytes.NewReader(encoded)
	var output, diagnostic bytes.Buffer
	command.Stdout = &output
	command.Stderr = &diagnostic
	runErr := command.Run()
	var response struct {
		Result  json.RawMessage `json:"result"`
		Error   string          `json:"error"`
		Code    string          `json:"code"`
		Details map[string]any  `json:"details"`
	}
	if err := json.Unmarshal(output.Bytes(), &response); err != nil {
		return nil, fmt.Errorf("team Python runtime failed: %v %s", runErr, strings.TrimSpace(diagnostic.String()))
	}
	if response.Error != "" {
		switch response.Code {
		case "TASK_NOT_FOUND", "ROLE_REQUEST_NOT_FOUND":
			return nil, apierr.NotFound(response.Code, response.Error)
		case "TASK_FORBIDDEN":
			return nil, apierr.Forbidden(response.Code, response.Error)
		case "TASK_TAKEN", "TASK_STALE", "TASK_BLOCKED", "TASK_CYCLE", "TASK_BUSY", "TASK_REQUEST_CONFLICT", "TASK_STATE", "ROLE_PENDING", "ROLE_DECIDED":
			return nil, apierr.Conflict(response.Code, response.Error, response.Details)
		}
		return nil, apierr.Invalid("TEAM_OPERATION_FAILED", response.Error, nil)
	}
	if runErr != nil {
		return nil, fmt.Errorf("team Python runtime: %w", runErr)
	}
	return response.Result, nil
}

var publicOperations = map[string]bool{
	"queue":  true,
	"enable": true, "status": true, "export": true, "role-add": true, "agent-add": true,
	"agent-control": true, "mission-create": true, "task-assign": true, "submit": true,
	"review": true, "send": true, "ack": true, "inbox": true, "block": true, "unblock": true,
	"memory-policy": true, "memory-search": true, "memory-browse": true, "memory-read": true, "memory-context": true,
	"memory-related": true, "memory-write": true, "memory-capture": true, "memory-lint": true, "memory-commit": true,
	"memory-recover": true,
	"draft-create":   true, "draft-update": true, "draft-release": true,
	"agent-reparent": true, "mission-reassign": true,
	"mission-staff":     true,
	"principal-set":     true,
	"context-broadcast": true,
	"thread-create":     true, "thread-close": true, "thread-reopen": true, "thread-promote": true,
}

func (s *Service) Execute(ctx context.Context, project domain.ProjectID, request Request) (json.RawMessage, error) {
	if request.Operation == "queue" && s.linked != nil && s.linked.matches(project) {
		return s.forwardQueue(ctx, project, request)
	}
	if specOperations[request.Operation] {
		return s.specOperation(ctx, project, request.Operation, request.Arguments)
	}
	if !publicOperations[request.Operation] {
		return nil, apierr.Invalid("TEAM_OPERATION_UNKNOWN", "Unknown team operation", nil)
	}
	var arguments any = map[string]any{}
	if len(request.Arguments) > 0 {
		if err := json.Unmarshal(request.Arguments, &arguments); err != nil {
			return nil, apierr.Invalid("INVALID_JSON", "Team arguments must be valid JSON", nil)
		}
	}
	result, err := s.call(ctx, project, request.SessionID, request.Operation, arguments)
	if err != nil || request.Operation != "agent-control" {
		return result, err
	}
	var control struct {
		Agent  string `json:"agent"`
		Action string `json:"action"`
	}
	if err := json.Unmarshal(request.Arguments, &control); err != nil {
		return nil, err
	}
	state, err := s.call(ctx, project, "", "status", map[string]any{})
	if err != nil {
		return nil, err
	}
	var snapshot struct {
		Agents []nativeAgent `json:"agents"`
	}
	if err := json.Unmarshal(state, &snapshot); err != nil {
		return nil, err
	}
	for _, agent := range snapshot.Agents {
		if agent.ID != control.Agent || agent.SessionID == nil {
			continue
		}
		id := domain.SessionID(*agent.SessionID)
		if control.Action == "cancel" {
			_, err = s.sessions.ExitAgent(ctx, id)
		}
		if control.Action == "resume" {
			var native domain.Session
			native, err = s.sessions.Get(ctx, id)
			if err == nil && (native.NeedsResume || native.Activity.State == domain.ActivityExited) {
				_, err = s.sessions.ResumeAgent(ctx, id)
			}
		}
	}
	return result, err
}

func (s *Service) resolve(ctx context.Context, project domain.ProjectID, session domain.SessionID) (string, error) {
	record, err := s.sessions.GetRecord(ctx, session)
	if err != nil {
		return "", err
	}
	result, err := s.call(ctx, project, "", "resolve", map[string]any{
		"session_id": session, "request_id": record.ClientRequestID, "orchestrator": record.Kind == domain.KindOrchestrator,
	})
	if err != nil {
		return "", err
	}
	var resolved struct {
		Agent string `json:"agent"`
	}
	if err := json.Unmarshal(result, &resolved); err != nil {
		return "", err
	}
	return resolved.Agent, nil
}

// Instructions is invoked by AO's normal system-prompt builder, including restore.
func (s *Service) Instructions(ctx context.Context, project domain.ProjectID, session domain.SessionID) (string, error) {
	if s.linked != nil && s.linked.matches(project) && session != "" {
		return s.linkedInstructions(ctx, project, session), nil
	}
	if !s.enabled(project) {
		return "", nil
	}
	agent, err := s.resolve(ctx, project, session)
	if err != nil || agent == "" {
		return "", err
	}
	result, err := s.call(ctx, project, string(session), "instructions", map[string]any{"agent": agent})
	if err != nil {
		return "", err
	}
	var response struct {
		Text string `json:"text"`
	}
	err = json.Unmarshal(result, &response)
	return response.Text, err
}

func (s *Service) Hook(ctx context.Context, session domain.SessionID, event string, launchID string) (json.RawMessage, error) {
	record, err := s.sessions.GetRecord(ctx, session)
	if err != nil {
		return nil, err
	}
	if !s.enabled(record.ProjectID) {
		return json.RawMessage(`{}`), nil
	}
	agent, err := s.resolve(ctx, record.ProjectID, session)
	if err != nil || agent == "" {
		return json.RawMessage(`{}`), err
	}
	if !s.hookLaunchAllowed(session, record, strings.TrimSpace(launchID)) {
		s.log.Debug("dropping stale team hook", "session", session, "agent", agent, "event", event)
		return json.RawMessage(`{}`), nil
	}
	return s.call(ctx, record.ProjectID, string(session), "hook", map[string]any{"event": event})
}

// hookLaunchAllowed fences a mailbox callback to the live provider generation,
// mirroring the lifecycle's launch-generation boundary: terminal runtimes
// compare against the session's committed launch id, chat providers against
// the boot recorded in their host descriptor (controller generations rotate
// across reconnects that reuse the provider process, so they cannot fence
// hooks). A callback naming any other generation is dropped before it can
// read mail or mark it delivered. Empty identities predate fencing — old
// installs, providers that sanitize hook env — and an empty expectation means
// the record predates its first launch; both stay accepted.
func (s *Service) hookLaunchAllowed(session domain.SessionID, record domain.SessionRecord, launchID string) bool {
	if launchID == "" {
		return true
	}
	var expected string
	if domain.NormalizeSessionMode(record.Mode) == domain.SessionModeChat {
		boot, err := persistenthost.ReadBootID(s.dataDir, string(session))
		if err != nil {
			s.log.Debug("team hook boot lookup failed; accepting", "session", session, "error", err)
			return true
		}
		expected = boot
	} else {
		expected = strings.TrimSpace(record.Metadata.RuntimeLaunchID)
	}
	return expected == "" || expected == launchID
}

type nativeAgent struct {
	ID       string `json:"id"`
	Tier     string `json:"tier"`
	Parent   string `json:"parent"`
	Provider string `json:"provider"`
	// Model is the Principal's optional model choice for this agent. Empty
	// keeps the harness's default model.
	Model      *string            `json:"model"`
	RequestID  string             `json:"request_id"`
	SessionID  *string            `json:"session_id"`
	Mode       domain.SessionMode `json:"mode"`
	NotifiedAt float64            `json:"notified_at"`
	// Title and Prompt are set for thread agents: the thread's name and the
	// Principal's ask that starts it.
	Title  *string `json:"title"`
	Prompt *string `json:"prompt"`
}

const teamLaunchPrompt = "Read your project team role, run `ao team inbox`, and handle assigned work. Follow datashard protocols."

// spawnConfig is the native launch request for a queued team agent. A thread
// starts with the Principal's own ask and is named by its title; other agents
// start by reading their role and inbox.
func spawnConfig(project domain.ProjectID, agent nativeAgent) ports.SpawnConfig {
	kind := domain.KindWorker
	requestID := agent.RequestID
	if agent.Tier == "orchestrator" {
		kind = domain.KindOrchestrator
		requestID = ""
	}
	prompt := teamLaunchPrompt
	displayName := agent.ID + " (" + agent.Tier + ")"
	if agent.Prompt != nil && strings.TrimSpace(*agent.Prompt) != "" {
		prompt = *agent.Prompt
		if agent.Title != nil && strings.TrimSpace(*agent.Title) != "" {
			displayName = *agent.Title
		}
	}
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte(agent.RequestID)))
	var config ports.AgentConfig
	if agent.Model != nil {
		config.Model = strings.TrimSpace(*agent.Model)
	}
	return ports.SpawnConfig{
		ProjectID: project, Kind: kind, Harness: domain.AgentHarness(agent.Provider),
		ClientRequestID: requestID, ClientRequestHash: hash, RequestedMode: agent.Mode,
		DisplayName: displayName, DisplayNameExplicit: true,
		Prompt: prompt, AgentConfig: config,
		Async: true,
	}
}

func (s *Service) dispatchProject(ctx context.Context, project domain.ProjectID) error {
	result, err := s.call(ctx, project, "", "dispatch", map[string]any{})
	if err != nil {
		return err
	}
	var response struct {
		Agents []nativeAgent `json:"agents"`
	}
	if err := json.Unmarshal(result, &response); err != nil {
		return err
	}
	for _, agent := range response.Agents {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if agent.SessionID == nil {
			session, _, _, launchErr := s.sessions.Spawn(ctx, spawnConfig(project, agent))
			arguments := map[string]any{"agent": agent.ID}
			if launchErr != nil {
				arguments["error"] = launchErr.Error()
			} else {
				arguments["session_id"] = session.ID
			}
			attached, err := s.call(ctx, project, "", "launch-result", arguments)
			if err != nil {
				return err
			}
			var state struct {
				Cancelled bool `json:"cancelled"`
			}
			if err := json.Unmarshal(attached, &state); err != nil {
				return err
			}
			if launchErr == nil && state.Cancelled {
				if _, err := s.sessions.ExitAgent(ctx, session.ID); err != nil {
					return err
				}
			}
			continue
		}
		// Existing busy sessions receive mail through native lifecycle hooks.
		// Idle sessions are woken from durable state, including after daemon restart.
		session, err := s.sessions.Get(ctx, domain.SessionID(*agent.SessionID))
		if err == nil && session.ProvisionState == domain.SessionProvisionFailed {
			message := session.ProvisionError
			if message == "" {
				message = "Native session provisioning failed. Open the session to inspect and retry"
			}
			if _, err := s.call(ctx, project, "", "native-failed", map[string]any{"agent": agent.ID, "error": message}); err != nil {
				return err
			}
			continue
		}
		if err != nil || session.IsTerminated || session.Activity.State != domain.ActivityIdle {
			continue
		}
		if time.Since(time.Unix(int64(agent.NotifiedAt), 0)) < 30*time.Second {
			continue
		}
		wake, err := s.call(ctx, project, "", "wake", map[string]any{"agent": agent.ID})
		if err != nil {
			return err
		}
		var notification struct {
			Needed  bool   `json:"needed"`
			Message string `json:"message"`
		}
		if err := json.Unmarshal(wake, &notification); err != nil {
			return err
		}
		if !notification.Needed {
			continue
		}
		if err := s.sessions.Send(ctx, session.ID, notification.Message, nil); err != nil {
			s.log.Warn("team mailbox wake deferred", "agent", agent.ID, "error", err)
			continue
		}
		if _, err := s.call(ctx, project, "", "wake-result", map[string]any{"agent": agent.ID}); err != nil {
			return err
		}
	}
	return nil
}

// startupBroadcastReason is the context-update notice posted to every running
// agent the first time this daemon process sees each team project, so agents
// that survived a deploy or restart reload their instructions and datashard.
const startupBroadcastReason = "AO daemon started; team code, instructions, or memory policy may have changed"

// broadcastStartup posts the startup context-update notice once per project
// per daemon run. The notice never wakes an agent, so a restart cannot reawaken
// idle or capped agents; each picks it up on its next prompt or tool call.
func (s *Service) broadcastStartup(ctx context.Context, project domain.ProjectID, done map[domain.ProjectID]bool) {
	if done[project] {
		return
	}
	if _, err := s.call(ctx, project, "", "startup-broadcast", map[string]any{"reason": startupBroadcastReason}); err != nil {
		if ctx.Err() == nil {
			s.log.Warn("team context broadcast deferred", "project", project, "error", err)
		}
		return
	}
	done[project] = true
}

// Start supervises queued launches and durable mailbox wakeups. AO owns the
// native controllers, process recovery, and conversation persistence throughout.
func (s *Service) Start(ctx context.Context) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(3 * time.Second)
		defer ticker.Stop()
		broadcast := map[domain.ProjectID]bool{}
		for tick := 0; ; tick++ {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if tick%5 == 0 {
					s.syncLinkedRoles(ctx)
				}
				projects, err := s.projects.List(ctx)
				if err != nil {
					s.log.Warn("team project scan", "error", err)
					continue
				}
				for _, project := range projects {
					if !s.enabled(project.ID) {
						continue
					}
					s.broadcastStartup(ctx, project.ID, broadcast)
					if err := s.dispatchProject(ctx, project.ID); err != nil && ctx.Err() == nil {
						s.log.Warn("team dispatch deferred", "project", project.ID, "error", err)
					}
				}
			}
		}
	}()
	return done
}
