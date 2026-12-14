package daemon

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
)

// routineWorkers starts each routine run as a hidden worker in a fresh checkout of the project.
type routineWorkers struct{ sessions *sessionsvc.Service }

func (w routineWorkers) Start(ctx context.Context, projectID domain.ProjectID, orchestratorID domain.SessionID, r domain.OrchestratorRoutine, dueAt time.Time) (domain.SessionID, error) {
	key := "routine:" + r.ID + "@" + dueAt.UTC().Format(time.RFC3339)
	sum := sha256.Sum256([]byte(key))
	sess, _, _, err := w.sessions.Spawn(ctx, ports.SpawnConfig{
		ProjectID: projectID, Kind: domain.KindWorker, ParentSessionID: orchestratorID,
		Prompt:          fmt.Sprintf("Routine '%s', scheduled for %s:\n\n%s", r.Name, dueAt.Local().Format("Mon 2 Jan 15:04"), r.Instruction),
		RequestedOutput: domain.RequestedOutputRoutine, RequestedMode: domain.SessionModeChat,
		DisplayName: "Routine: " + r.Name, DisplayNameExplicit: true,
		ClientRequestID: key, ClientRequestHash: hex.EncodeToString(sum[:]), Async: true,
	})
	return sess.ID, err
}

func (w routineWorkers) Stop(ctx context.Context, id domain.SessionID) error {
	_, err := w.sessions.RequestKill(ctx, id)
	return err
}

func (w routineWorkers) Remove(ctx context.Context, id domain.SessionID) error {
	return w.sessions.Delete(ctx, id, true)
}

func routineWorkerSession(store interface {
	GetSession(ctx context.Context, id domain.SessionID) (domain.SessionRecord, bool, error)
}) func(context.Context, domain.SessionID) bool {
	return func(ctx context.Context, id domain.SessionID) bool {
		rec, ok, err := store.GetSession(ctx, id)
		return err == nil && ok && rec.RequestedOutput == domain.RequestedOutputRoutine
	}
}
