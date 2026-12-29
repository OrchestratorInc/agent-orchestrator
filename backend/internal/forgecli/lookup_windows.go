package forgecli

import (
	"context"
	"os/exec"
)

// WithLookupCache is a no-op on Windows, where lookup never invokes a shell.
func WithLookupCache(ctx context.Context) context.Context { return ctx }

// LookPath uses the daemon PATH on Windows.
func LookPath(ctx context.Context, name string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return exec.LookPath(name)
}
