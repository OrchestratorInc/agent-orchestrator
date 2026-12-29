package codexappserver

import (
	"context"
	"encoding/json"
	"fmt"
)

// Connection is an app-server RPC connection.
type Connection = conn

// RPCError is an app-server protocol error.
type RPCError = rpcError

type connectionOptions struct {
	NextRequestID int64
	MaxFrameBytes int
	FilterFrame   func(json.RawMessage) json.RawMessage
}

// FrameTooLargeError reports an app-server frame above the configured limit.
type FrameTooLargeError struct {
	Read  int
	Limit int
}

func (e *FrameTooLargeError) Error() string {
	return fmt.Sprintf("app-server frame exceeded the size limit of %d MiB", e.Limit>>20)
}

func (c *conn) Request(ctx context.Context, method string, params, out any) error {
	return c.request(ctx, method, params, out)
}
