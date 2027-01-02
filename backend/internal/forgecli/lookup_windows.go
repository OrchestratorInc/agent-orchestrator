package forgecli

import (
	"context"
	"os/exec"
	"time"
)

// LookupCache is a no-op on Windows, where lookup never invokes a shell.
type LookupCache struct{}

// NewLookupCache returns a Windows placeholder.
func NewLookupCache(func() time.Time) *LookupCache { return &LookupCache{} }

// WithContext leaves Windows lookups unchanged.
func (*LookupCache) WithContext(ctx context.Context) context.Context { return ctx }

// LookPath uses the daemon PATH on Windows.
func LookPath(ctx context.Context, name string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return exec.LookPath(name)
}
