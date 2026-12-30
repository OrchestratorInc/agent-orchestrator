package daemon

import (
	"cmp"
	"context"
	"log/slog"
	"os"
	"time"

	localdevice "github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/device/local"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/workspace/dirseed"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/devices"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	sessionsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/session"
)

// deviceSessions is the slice of the session service the device service
// reads: workspace paths for platform detection, termination for freeing
// leases, and every session's worktree for the storage sweep.
type deviceSessions interface {
	Get(ctx context.Context, id domain.SessionID) (domain.Session, error)
	List(ctx context.Context, filter sessionsvc.ListFilter) ([]domain.Session, error)
}

// deviceProjects lists the projects that exist, so the device service can
// delete a removed one's saved app builds.
type deviceProjects interface {
	ListProjects(ctx context.Context) ([]domain.ProjectRecord, error)
}

// newDeviceService builds the simulator and emulator service with the local
// provider. Nothing installs or starts until the user opts in.
func newDeviceService(dataDir string, sessions deviceSessions, projects deviceProjects, log *slog.Logger) *devices.Service {
	// The daemon is the ao binary: a lease's command runs it to start a device
	// that was shut down for going unused.
	aoCommand, err := os.Executable()
	if err != nil {
		aoCommand = ""
	}
	return devices.New(devices.Config{
		DataDir:  dataDir,
		Provider: localdevice.New(localdevice.Config{DataDir: dataDir, Log: log, AOCommand: aoCommand}),
		Sessions: func(ctx context.Context, id domain.SessionID) (devices.SessionInfo, error) {
			sess, err := sessions.Get(ctx, id)
			if err != nil {
				return devices.SessionInfo{}, err
			}
			return devices.SessionInfo{WorkspacePath: sess.Metadata.WorkspacePath, ProjectID: sess.ProjectID, Terminated: sess.IsTerminated}, nil
		},
		Workspaces: deviceWorkspaces(sessions),
		Projects: func(ctx context.Context) ([]domain.ProjectID, error) {
			records, err := projects.ListProjects(ctx)
			if err != nil {
				return nil, err
			}
			ids := make([]domain.ProjectID, 0, len(records))
			for _, r := range records {
				ids = append(ids, domain.ProjectID(r.ID))
			}
			return ids, nil
		},
		CloneTree:      dirseed.CloneTree,
		ReapStartDelay: 26 * time.Second,
		Log:            log,
	})
}

// deviceWorkspaces lists every session's worktree for the storage sweep,
// archived sessions included: their worktrees can outlive them. A session is
// last touched at its last event (agent activity, a PR, CI or review change),
// and busy while its agent works, which a chat with an open question may be.
func deviceWorkspaces(sessions deviceSessions) devices.WorkspaceLister {
	return func(ctx context.Context) ([]devices.WorkspaceInfo, error) {
		list, err := sessions.List(ctx, sessionsvc.ListFilter{})
		if err != nil {
			return nil, err
		}
		out := make([]devices.WorkspaceInfo, 0, len(list))
		for _, sess := range list {
			if sess.Metadata.WorkspacePath == "" {
				continue
			}
			working := sess.Activity.State == domain.ActivityActive ||
				(sess.Activity.State == domain.ActivityWaitingInput && sess.Mode == domain.SessionModeChat)
			out = append(out, devices.WorkspaceInfo{
				Path:       sess.Metadata.WorkspacePath,
				LastActive: sess.LastEventAt(),
				Busy:       !sess.IsTerminated && working,
				Session:    sess.ID,
				Title:      cmp.Or(sess.TerminalTitle, sess.DisplayName, string(sess.IssueID), string(sess.ID)),
				Project:    string(sess.ProjectID),
				Ended:      sess.IsTerminated,
			})
		}
		return out, nil
	}
}
