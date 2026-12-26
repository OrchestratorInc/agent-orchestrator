package daemon

import (
	"context"
	"log/slog"
	"runtime"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/resourcestop"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	settingssvc "github.com/aoagents/agent-orchestrator/backend/internal/service/settings"
)

// stoppedScreenLines is how much of a stopped terminal agent's screen is read for the reason it gave.
const stoppedScreenLines = 60

func startResourceStops(ctx context.Context, dataDir string, store resourcestop.Sessions, rt ports.Runtime, stopping func(domain.SessionID) bool, sessions *sessionsvc.Service, settings *settingssvc.Service, log *slog.Logger) (*resourcestop.Tracker, <-chan struct{}) {
	tracker := resourcestop.New(resourcestop.Deps{
		DataDir:  dataDir,
		Sessions: store,
		Stopping: stopping,
		Output: func(ctx context.Context, rec domain.SessionRecord) (string, error) {
			return rt.GetOutput(ctx, ports.RuntimeHandle{ID: rec.Metadata.RuntimeHandleID}, stoppedScreenLines)
		},
		Tell: func(ctx context.Context, project domain.ProjectID, skip []domain.SessionID, message string) error {
			err := sessions.TellOrchestrators(ctx, project, skip, message)
			if err != nil && !errors.Is(err, sessionsvc.ErrNoOrchestrator) {
				log.Warn("tell the orchestrator about a stopped agent", "project", project, "err", err)
			}
			return err
		},
		Offload: func(ctx context.Context) bool {
			snapshot, err := settings.Get(ctx)
			return err == nil && snapshot.CloudOffload.Enabled
		},
		SwapOnDisk: runtime.GOOS == "darwin",
		Logger:     log,
	})
	stop := tracker.Start(ctx)
	return tracker, stop
}
