//go:build !darwin && !linux

package mobilebridge

import (
	"context"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

func lockWakeSetup(context.Context, string) (func(), error) {
	return nil, errors.New("wake helper setup is unsupported on this platform")
}
