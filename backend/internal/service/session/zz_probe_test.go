package session

import (
	"context"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	sessionmanager "github.com/aoagents/agent-orchestrator/backend/internal/session_manager"
	"github.com/aoagents/agent-orchestrator/backend/internal/telemetrymeta"
)

func TestZZProbe(t *testing.T) {
	for name, inner := range map[string]error{
		"cancel":  context.Canceled,
		"timeout": context.DeadlineExceeded,
		"owner":   errors.Errorf("prepare chat controller environment: %w: persist browser capability verifier: session controller ownership changed before browser capability rotation", sessionmanager.ErrSpawnBrowser),
		"sqlite":  errors.Errorf("prepare chat controller environment: %w: persist browser capability verifier: database is locked", sessionmanager.ErrSpawnBrowser),
	} {
		err := errors.Errorf("spawn s: %w: %w", sessionmanager.ErrChatController, errors.Errorf("%w: persistent host: %w", ports.ErrChatDriverUnavailable, inner))
		_, code := telemetrymeta.ErrorKindAndCode(toSpawnAPIError(err))
		step, cause := sessionmanager.ClassifySpawnFailure(err, sessionmanager.SpawnTraceFacts{})
		t.Logf("%-8s code=%s step=%s cause=%s", name, code, step, cause)
	}
}
