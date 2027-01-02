package opencodev2

import (
	"context"
	"log/slog"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/agent/opencode"
)

// DataHome prepares the private database and preserves any pre-isolation store.
func DataHome(ctx context.Context) (string, error) { return opencode.PrepareV2DataHome(ctx) }

// SetDataHome overrides any inherited OPENCODE_DB with the private database.
func SetDataHome(env map[string]string, home string) {
	env["OPENCODE_DB"] = opencode.V2DatabasePath(home)
}

// LaunchDataHome also syncs provider credentials changed since AO's initial
// one-time store copy. Failure must not block an already-authenticated isolated
// OpenCode installation (or an installation with no source credentials).
func LaunchDataHome(ctx context.Context, binary, workDir, nativeID string, env map[string]string) (string, error) {
	home, err := sessionDataHome(ctx, binary, nativeID, env)
	if err != nil {
		return "", err
	}
	budget := 15 * time.Second
	if deadline, ok := ctx.Deadline(); ok {
		remaining := time.Until(deadline)
		budget = min(budget, remaining/2, remaining-3*time.Second)
		if budget <= 0 {
			return home, ctx.Err()
		}
	}
	syncCtx, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	if err := opencode.SyncV2Credentials(syncCtx, binary, home, workDir, env); err != nil {
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		slog.WarnContext(ctx, "opencode-v2: could not sync provider credentials", "error", err)
	}
	return home, ctx.Err()
}
