package opencodev2

import (
	"context"
	"log/slog"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/opencode"
)

// DataHome returns the XDG_DATA_HOME OpenCode 2 is launched with after
// preserving any pre-isolation OpenCode store. Its database and sessions live
// under <data home>/opencode-v2-home/opencode.
func DataHome(ctx context.Context) (string, error) { return opencode.PrepareV2DataHome(ctx) }

// LaunchDataHome also syncs provider credentials changed since AO's initial
// one-time store copy. Failure must not block an already-authenticated isolated
// OpenCode installation (or an installation with no source credentials).
func LaunchDataHome(ctx context.Context, binary string) (string, error) {
	home, err := DataHome(ctx)
	if err != nil {
		return "", err
	}
	if err := opencode.SyncV2Credentials(ctx, binary, home); err != nil {
		slog.WarnContext(ctx, "opencode-v2: could not sync provider credentials", "error", err)
	}
	return home, nil
}
