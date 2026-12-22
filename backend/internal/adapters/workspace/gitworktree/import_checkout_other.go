//go:build !darwin

package gitworktree

import "context"

func (w *Workspace) importCheckout(context.Context, string, string, string) func(context.Context) error {
	return nil
}
