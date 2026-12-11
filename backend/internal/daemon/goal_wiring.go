package daemon

import (
	"context"
	"encoding/json"
	"log/slog"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/cdc"
	goalsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/goal"
	sessionsvc "github.com/aoagents/agent-orchestrator/backend/internal/service/session"
	"github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite"
)

// startGoals builds the goal service and runs its runner, waking it when a
// session's activity or a pull request changes.
func startGoals(ctx context.Context, store *sqlite.Store, sessions *sessionsvc.Service, broadcaster *cdc.Broadcaster, logger *slog.Logger) (*goalsvc.Service, <-chan struct{}) {
	service := goalsvc.New(goalsvc.Deps{Store: store, Sessions: sessions, Logger: logger})
	unsubscribe := broadcaster.Subscribe(func(e cdc.Event) {
		if goalRelevant(e) {
			service.Kick()
		}
	})
	runnerDone := service.Run(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		<-runnerDone
		unsubscribe()
	}()
	return service, done
}

func goalRelevant(e cdc.Event) bool {
	if strings.HasPrefix(string(e.Type), "pr_") {
		return true
	}
	if e.Type != cdc.EventSessionUpdated {
		return false
	}
	var payload struct {
		Activity     *string `json:"activity"`
		IsTerminated *bool   `json:"isTerminated"`
	}
	if err := json.Unmarshal(e.Payload, &payload); err != nil {
		return false
	}
	return payload.Activity != nil || payload.IsTerminated != nil
}
