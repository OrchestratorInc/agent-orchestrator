package session

import (
	"cmp"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/hostcall"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// ProjectIntake reads and replaces a project's issue intake settings here.
type ProjectIntake interface {
	TrackerIntake(ctx context.Context, id domain.ProjectID) (domain.TrackerIntakeConfig, error)
	SetTrackerIntake(ctx context.Context, id domain.ProjectID, intake domain.TrackerIntakeConfig) error
}

// SetProjectIntake lets a project move hand issue intake over.
func (s *Service) SetProjectIntake(p ProjectIntake) { s.projectIntake = p }

// ProjectMoveRequest moves every live session of a project to another computer.
type ProjectMoveRequest struct {
	Destination hostcall.Host
	// ProjectID is the destination's project for this repository.
	ProjectID domain.ProjectID
	// CallerSessionID is the session that asked. It moves when its turn ends
	// instead of being stopped, so the request can return to it first.
	CallerSessionID domain.SessionID
}

// ProjectMoveStatus is where a project move stands.
type ProjectMoveStatus struct {
	State string `json:"state" enum:"moving,done,failed"`
	Moved int    `json:"moved"`
	Total int    `json:"total"`
	// Current is the session moving now.
	Current domain.SessionID `json:"current,omitempty"`
	// Intake is "moved" when issue intake now runs there, "failed" when it
	// could not be handed over, and empty when it was off.
	Intake string `json:"intake,omitempty" enum:"moved,failed"`
	// Warnings list what did not carry over with a session that moved.
	Warnings []string `json:"warnings,omitempty"`
	Error    string   `json:"error,omitempty"`
	Code     string   `json:"code,omitempty"`
}

type projectMoveRun struct {
	mu     sync.Mutex
	status ProjectMoveStatus
}

func (r *projectMoveRun) get() ProjectMoveStatus {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.status
}

func (r *projectMoveRun) set(change func(*ProjectMoveStatus)) {
	r.mu.Lock()
	defer r.mu.Unlock()
	change(&r.status)
}

// StartProjectMove moves a project's live sessions to another computer in the
// background, the orchestrator first, and stops at the first that does not
// move. Issue intake is off here while they move and runs there once all have.
func (s *Service) StartProjectMove(ctx context.Context, projectID domain.ProjectID, in ProjectMoveRequest) (ProjectMoveStatus, error) {
	if in.Destination.HostID == "" || in.Destination.URL == "" || in.Destination.Token == "" || in.ProjectID == "" {
		return ProjectMoveStatus{}, apierr.Invalid("INVALID_MOVE", "destination.hostId, destination.url, destination.token and projectId are required", nil)
	}
	if s.projectIntake == nil {
		return ProjectMoveStatus{}, apierr.NotImplemented("PROJECT_MOVE_UNAVAILABLE", "This daemon cannot move projects.")
	}
	run := &projectMoveRun{status: ProjectMoveStatus{State: "moving"}}
	for {
		old, loaded := s.projectMoves.LoadOrStore(projectID, run)
		if !loaded {
			break
		}
		if oldRun, _ := old.(*projectMoveRun); oldRun.get().State == "moving" {
			return ProjectMoveStatus{}, apierr.Conflict("PROJECT_MOVING", "This project is already moving.", nil)
		}
		if s.projectMoves.CompareAndSwap(projectID, old, run) {
			break
		}
	}
	go runProjectMove(context.WithoutCancel(ctx), s, s.projectIntake, s.logger, &s.hostMoves, projectID, in, run)
	return run.get(), nil
}

// ProjectMove reports the last move of a project.
func (s *Service) ProjectMove(projectID domain.ProjectID) (ProjectMoveStatus, bool) {
	run, ok := s.projectMoves.Load(projectID)
	if !ok {
		return ProjectMoveStatus{}, false
	}
	r, _ := run.(*projectMoveRun)
	return r.get(), true
}

// projectMoveSource is the part of Service a project move runs on.
type projectMoveSource interface {
	moveSource
	List(ctx context.Context, filter ListFilter) ([]domain.Session, error)
}

func runProjectMove(ctx context.Context, s projectMoveSource, intakes ProjectIntake, logger *slog.Logger, hostMoves *sync.Map, projectID domain.ProjectID, in ProjectMoveRequest, run *projectMoveRun) {
	fail := func(code, message string) {
		run.set(func(st *ProjectMoveStatus) { st.State, st.Code, st.Error, st.Current = "failed", code, message, "" })
		logger.Warn("project move stopped", "project", projectID, "destination", in.Destination.Label, "code", code, "error", message)
	}
	there := hostMover{in: HostMoveRequest{Destination: in.Destination, ProjectID: in.ProjectID}, client: hostcall.NewClient(http.DefaultClient, 0)}
	workspace, err := there.workspaceThere(ctx)
	if err != nil {
		fail(apiCode(err), err.Error())
		return
	}
	if workspace != nil {
		fail("TRANSFER_UNSUPPORTED", workspace.Name+" on "+there.label()+" is a workspace of several repositories. A whole project can only move to a project of just its repository; move sessions one at a time instead.")
		return
	}
	intake, err := intakes.TrackerIntake(ctx, projectID)
	resuming := !intake.Enabled && intake.MoveHostID != ""
	if err == nil && resuming && (intake.MoveHostID != in.Destination.HostID || intake.MoveProjectID != in.ProjectID) {
		fail("INTAKE_MOVE_PENDING", "Finish the pending issue intake move to its original destination first.")
		return
	}
	if err == nil && intake.Enabled {
		off := intake
		off.Enabled = false
		off.MoveHostID, off.MoveProjectID = in.Destination.HostID, in.ProjectID
		err = intakes.SetTrackerIntake(ctx, projectID, off)
	}
	if err != nil {
		fail("INTAKE_NOT_PAUSED", "Issue intake could not be turned off here, so no session moved.")
		return
	}
	intake.Enabled = intake.Enabled || resuming
	intake.MoveHostID, intake.MoveProjectID = "", ""
	restore := func() {
		// After a restart the destination may already have enabled intake.
		if intake.Enabled && !resuming {
			_ = intakes.SetTrackerIntake(ctx, projectID, intake)
		}
	}
	active := true
	moved := map[domain.SessionID]bool{}
	for {
		// A worker that issue intake started before the pause moves too.
		live, err := s.List(ctx, ListFilter{ProjectID: projectID, Active: &active})
		if err != nil {
			restore()
			fail("PROJECT_MOVE_FAILED", "Could not list the project's sessions: "+err.Error())
			return
		}
		live = slices.DeleteFunc(live, func(sess domain.Session) bool { return moved[sess.ID] })
		if len(live) == 0 {
			break
		}
		// The orchestrator moves first, so each worker reports to it there.
		slices.SortStableFunc(live, func(a, b domain.Session) int {
			return cmp.Compare(boolRank(a.Kind != domain.KindOrchestrator), boolRank(b.Kind != domain.KindOrchestrator))
		})
		total := len(moved) + len(live)
		for _, sess := range live {
			run.set(func(st *ProjectMoveStatus) { st.Current, st.Total = sess.ID, total })
			move := &hostMoveRun{cancel: make(chan struct{}), status: HostMoveStatus{State: "moving", Step: "prepare"}}
			hostMoves.Store(sess.ID, move)
			caller := sess.ID == in.CallerSessionID
			runHostMove(ctx, s, logger, sess.ID, HostMoveRequest{
				Destination: in.Destination, ProjectID: in.ProjectID, TransferID: newTransferID(),
				StopTurn: !caller, AfterTurn: caller,
			}, move)
			st := move.get()
			run.set(func(project *ProjectMoveStatus) { project.Warnings = append(project.Warnings, st.Warnings...) })
			if st.State != "done" {
				restore()
				title := cmp.Or(sess.DisplayName, string(sess.ID))
				fail(st.Code, "Moved "+strconv.Itoa(len(moved))+" of "+strconv.Itoa(total)+", then stopped: \""+title+"\" did not move: "+st.Error)
				return
			}
			moved[sess.ID] = true
			run.set(func(st *ProjectMoveStatus) { st.Moved = len(moved) })
		}
	}
	handedOver := ""
	if intake.Enabled {
		handedOver = "moved"
		if !intakeThere(ctx, intakes, projectID, in, intake) {
			handedOver = "failed"
		} else {
			intake.Enabled = false
			if err := intakes.SetTrackerIntake(ctx, projectID, intake); err != nil {
				handedOver = "failed"
			}
		}
	}
	run.set(func(st *ProjectMoveStatus) { st.State, st.Current, st.Intake = "done", "", handedOver })
}

func boolRank(b bool) int {
	if b {
		return 1
	}
	return 0
}

// intakeThere turns issue intake on in the destination's project. When that
// fails and intake is known to be off there, it runs here again, so exactly
// one computer picks up the repository's issues; when it is unknown, neither
// is turned on twice.
func intakeThere(ctx context.Context, intakes ProjectIntake, here domain.ProjectID, in ProjectMoveRequest, intake domain.TrackerIntakeConfig) bool {
	there := hostMover{in: HostMoveRequest{Destination: in.Destination}, client: hostcall.NewClient(http.DefaultClient, 0)}
	path := "/api/v1/projects/" + string(in.ProjectID)
	read := func() (string, map[string]json.RawMessage, error) {
		var out struct {
			Project struct {
				Name   string                     `json:"name"`
				Config map[string]json.RawMessage `json:"config"`
			} `json:"project"`
		}
		err := there.call(ctx, http.MethodGet, path, nil, &out, time.Minute)
		return out.Project.Name, out.Project.Config, err
	}
	name, cfg, err := read()
	if err == nil {
		if cfg == nil {
			cfg = map[string]json.RawMessage{}
		}
		raw, _ := json.Marshal(intake)
		cfg["trackerIntake"] = raw
		if err = there.call(ctx, http.MethodPut, path, map[string]any{"displayName": name, "config": cfg}, nil, time.Minute); err == nil {
			return true
		}
	}
	// A write whose answer was lost may have landed: turn intake on here only when it is known to be off there.
	if _, cfg, readErr := read(); readErr == nil {
		var there domain.TrackerIntakeConfig
		raw, present := cfg["trackerIntake"]
		if present && json.Unmarshal(raw, &there) != nil {
			return false
		}
		if there == intake {
			return true
		}
		if !there.Enabled {
			_ = intakes.SetTrackerIntake(ctx, here, intake)
		}
	}
	return false
}
