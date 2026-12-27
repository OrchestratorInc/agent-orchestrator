//go:build !linux && !darwin && !windows

package desktopauth

import (
	"context"
	"errors"
	"net"
)

func listen(string) (net.Listener, error)            { return nil, errors.ErrUnsupported }
func dial(context.Context, string) (net.Conn, error) { return nil, errors.ErrUnsupported }
func sameUser(net.Conn, bool) bool                   { return false }
