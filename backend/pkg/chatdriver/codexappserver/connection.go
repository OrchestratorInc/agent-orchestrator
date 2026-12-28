package codexappserver

import (
	"context"
	"fmt"
	"io"
	"log/slog"
)

type Connection = conn
type Notification = notification
type ServerRequest = serverRequest
type RPCError = rpcError

type ConnectionOptions struct {
	NextRequestID      int64
	MaxFrameBytes      int
	HandleRequest      func(context.Context, ServerRequest)
	HandleNotification func(Notification)
}

type FrameTooLargeError struct {
	Read  int
	Limit int
}

func (e *FrameTooLargeError) Error() string {
	return fmt.Sprintf("app-server frame exceeded the size limit of %d MiB", e.Limit>>20)
}

func NewConnection(input io.WriteCloser, output io.Reader, log *slog.Logger, options ConnectionOptions) *Connection {
	return newConnWithOptions(input, output, log, nil, options)
}

func (c *conn) Request(ctx context.Context, method string, params, out any) error {
	return c.request(ctx, method, params, out)
}

func (c *conn) Notify(method string, params any) error { return c.notify(method, params) }

func (c *conn) Send(value any) error { return c.write(value) }

func (c *conn) Notifications() <-chan Notification { return c.notifs() }

func (c *conn) Done() <-chan struct{} { return c.wait() }

func (c *conn) ReadError() error { return c.err() }

func (c *conn) CloseWrite() error { return c.closeWrite() }

func (c *conn) DiscardNotifications() { c.discardNotifications() }
