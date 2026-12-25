package runtimeselect

import (
	"context"
	"log/slog"
)

// StopTmuxPanes does nothing: Windows sessions never ran in tmux.
func StopTmuxPanes(context.Context, string, *slog.Logger) {}
