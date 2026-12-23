package daemon

import (
	"context"
	"encoding/json"
	"log/slog"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	chatsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/chat"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/service/sessionreplace"
	teamsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/team"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// replaceSpawner spawns through the session service, so a repeated client
// request id returns the session the first click made.
type replaceSpawner struct{ svc *sessionsvc.Service }

func (r replaceSpawner) Spawn(ctx context.Context, cfg ports.SpawnConfig) (domain.SessionRecord, int, int, error) {
	sess, promptBytes, systemBytes, err := r.svc.Spawn(ctx, cfg)
	return sess.SessionRecord, promptBytes, systemBytes, err
}

// wireSessionReplace builds the service that starts a new session in the
// worktree of a session that cannot resume.
func wireSessionReplace(store *sqlite.Store, sessionSvc *sessionsvc.Service, chat *chatsvc.Service, team *teamsvc.Service, accounts sessionreplace.Accounts, log *slog.Logger) *sessionreplace.Service {
	return sessionreplace.New(sessionreplace.Deps{
		Sessions: store,
		Spawner:  replaceSpawner{svc: sessionSvc},
		Links:    store,
		PRs:      store,
		Accounts: accounts,
		Turns:    chat.SessionTurns,
		ChangedFiles: func(ctx context.Context, rec domain.SessionRecord) []string {
			return chat.ChangedFiles(ctx, rec)
		},
		Claims: func(ctx context.Context, rec domain.SessionRecord) ([]sessionreplace.Claim, error) {
			return sessionClaims(ctx, team, rec)
		},
		NeedsResume: func(ctx context.Context, id domain.SessionID) (bool, error) {
			sess, err := sessionSvc.Get(ctx, id)
			if err != nil {
				return false, err
			}
			return sess.NeedsResume || sess.Activity.State == domain.ActivityExited, nil
		},
		Log: log,
	})
}

// sessionClaims lists the tasks a session holds in the team queue. A project
// without a queue returns an error; the note then says the claims are unknown.
func sessionClaims(ctx context.Context, team *teamsvc.Service, rec domain.SessionRecord) ([]sessionreplace.Claim, error) {
	raw, err := team.Execute(ctx, rec.ProjectID, teamsvc.Request{
		Operation: "queue",
		SessionID: string(rec.ID),
		Arguments: json.RawMessage(`{"action":"list","owner":"me"}`),
	})
	if err != nil {
		return nil, err
	}
	var out struct {
		Tasks []struct {
			ID    string `json:"id"`
			Title string `json:"title"`
			State string `json:"state"`
		} `json:"tasks"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	var claims []sessionreplace.Claim
	for _, task := range out.Tasks {
		// Only work in progress is a claim. Done and cancelled tasks are not.
		if task.State == "running" || task.State == "review" {
			claims = append(claims, sessionreplace.Claim{ID: task.ID, Title: task.Title, State: task.State})
		}
	}
	return claims, nil
}
