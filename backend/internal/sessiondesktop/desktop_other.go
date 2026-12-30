//go:build !linux

package sessiondesktop

import "context"

// New returns the optional desktop viewer and its shutdown function.
func New(context.Context, string, Sessions) (Viewer, func()) { return nil, func() {} }
