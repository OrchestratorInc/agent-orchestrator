//go:build !linux

package sessiondesktop

import "context"

func New(context.Context, string, Sessions) (Viewer, func()) { return nil, func() {} }
