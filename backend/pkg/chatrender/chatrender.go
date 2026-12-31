// Package chatrender is what a host outside the daemon needs to show an
// agent's HTML page in a chat thread the way the daemon does: the html_render
// MCP tool and the local image inlining `ao render` applies before it
// publishes, and the served document (AO's theme and bootstrap) with the
// sandbox it runs in. The AO Cloud control plane and its workers use it, so a
// Cloud chat's pages read, look and are confined as a local chat's are.
package chatrender

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/mcpserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/renderpage"
	"github.com/aoagents/agent-orchestrator/backend/pkg/askuser"
	"github.com/aoagents/agent-orchestrator/backend/pkg/quickreply"
	"github.com/aoagents/agent-orchestrator/backend/pkg/secretrequest"
)

// Limits and defaults of a published page, as `ao render` and html_render
// apply them.
const (
	// MaxFileBytes caps the page an agent writes, before its images are inlined.
	MaxFileBytes = mcpserver.MaxRenderFileBytes
	// MaxPageBytes caps the page with its images inlined, as published.
	MaxPageBytes = 25 << 20
	// DefaultHeight is the frame height a page published without one opens at.
	DefaultHeight = mcpserver.DefaultRenderHeight
	MinHeight     = 80
	MaxHeight     = 2000
	// MaxTitleRunes caps a page's title.
	MaxTitleRunes = 200
)

// ContentSecurityPolicy is the sandbox a served page runs in: scripts run, on
// an opaque origin, with no popups, top navigation or workers.
const ContentSecurityPolicy = renderpage.ContentSecurityPolicy

// Version names the bootstrap Document adds, for an ETag: a page fetched
// before an upgrade is not reused after it.
var Version = renderpage.Version

// Document is the page served for a stored render: the agent's HTML with AO's
// theme style and bootstrap script ahead of its own markup.
func Document(stored []byte) []byte { return renderpage.Document(stored) }

// FileName is the file a kept render is saved as, from its title.
func FileName(title string) string { return renderpage.FileName(title) }

// InlineLocalImages swaps each local image a page names by absolute path for
// a data URI; missing lists those it could not read.
func InlineLocalImages(html string) (inlined string, missing []string, err error) {
	return mcpserver.InlineLocalImages(html)
}

// MissingImagesError tells the agent which images it must fix.
func MissingImagesError(missing []string) error { return mcpserver.MissingImagesError(missing) }

// ShownText tells the agent its page is on screen.
func ShownText(renderID string) string { return mcpserver.ShownText(renderID) }

// ArtifactLine reports where a publish kept the page as an artifact, or why it
// did not; it is empty when no artifact was asked for.
func ArtifactLine(resp Response) string { return mcpserver.ArtifactLine(resp) }

// Request is a page to publish: its HTML with images inlined, its title, its
// first-paint height, and whether to keep it as an artifact too.
type Request = mcpserver.RenderRequest

// Response names the published render and any artifact kept.
type Response = mcpserver.RenderResponse

// Publisher shows a page in the thread of the chat session sessionID, as the
// daemon's POST /api/v1/sessions/{sessionId}/renders does.
type Publisher func(ctx context.Context, sessionID string, req Request) (Response, error)

// ServeMCP answers MCP messages from in on out until in ends, offering
// html_render (the daemon's tool, arguments and answers) and publishing
// through publish. The session is the one AO_SESSION_ID names, as for the
// daemon's tool server.
func ServeMCP(ctx context.Context, in io.Reader, out io.Writer, publish Publisher, version string) error {
	if publish == nil {
		return errors.New("chatrender: a publisher is required")
	}
	return mcpserver.ServeRender(ctx, in, out, publisherDaemon{publish: publish}, version, true, false, false, false)
}

// Asker shows an agent's questions in the chat of session sessionID and waits
// for the answers, as the daemon's POST
// /api/v1/sessions/{sessionId}/conversation/questions does.
type Asker func(ctx context.Context, sessionID string, req askuser.Request) (askuser.Response, error)

// ServeMCPWithAsk is ServeMCP offering ask_user too, answered by ask. A nil
// publish offers ask_user alone, for a session that keeps no pages.
func ServeMCPWithAsk(ctx context.Context, in io.Reader, out io.Writer, publish Publisher, ask Asker, version string) error {
	if ask == nil {
		return errors.New("chatrender: an asker is required")
	}
	return ServeTools(ctx, in, out, Tools{Publish: publish, Ask: ask}, version)
}

// Suggester records the quick replies the orchestrator of session sessionID
// offers with its next message, as the daemon's POST
// /api/v1/sessions/{sessionId}/conversation/quick-replies does.
type Suggester func(ctx context.Context, sessionID string, req quickreply.Request) error

// SecretRequester shows an agent's request_secret card in the chat of session
// sessionID and waits for the user, as the daemon's POST
// /api/v1/sessions/{sessionId}/conversation/secrets does.
type SecretRequester func(ctx context.Context, sessionID string, req secretrequest.Request) (secretrequest.Response, error)

// Tools answers the tools ServeTools offers; one left nil is not offered, and
// Suggest is offered only beside Ask.
type Tools struct {
	Publish Publisher
	Ask     Asker
	Suggest Suggester
	Secret  SecretRequester
}

// ServeTools answers MCP messages from in on out until in ends, offering
// html_render, ask_user, suggest_replies and request_secret as tools has them.
func ServeTools(ctx context.Context, in io.Reader, out io.Writer, tools Tools, version string) error {
	return mcpserver.ServeRender(ctx, in, out, publisherDaemon{publish: tools.Publish, ask: tools.Ask, suggest: tools.Suggest, secret: tools.Secret}, version,
		tools.Publish != nil, tools.Ask != nil, tools.Suggest != nil, tools.Secret != nil)
}

// publisherDaemon is the daemon API html_render, ask_user, suggest_replies and
// request_secret call, answered by a Publisher, an Asker, a Suggester and a
// SecretRequester.
type publisherDaemon struct {
	publish Publisher
	ask     Asker
	suggest Suggester
	secret  SecretRequester
}

func sessionRoute(path, suffix string) (string, bool) {
	rest, ok := strings.CutPrefix(path, "sessions/")
	escaped, found := strings.CutSuffix(rest, suffix)
	if !ok || !found || escaped == "" || strings.Contains(escaped, "/") {
		return "", false
	}
	sessionID, err := url.PathUnescape(escaped)
	return sessionID, err == nil
}

func (d publisherDaemon) PostJSON(ctx context.Context, path string, body, out any) error {
	if sessionID, ok := sessionRoute(path, "/conversation/quick-replies"); ok && d.suggest != nil {
		req, ok := body.(quickreply.Request)
		if !ok {
			return fmt.Errorf("chatrender: unexpected request %T", body)
		}
		return d.suggest(ctx, sessionID, req)
	}
	var resp any
	if sessionID, ok := sessionRoute(path, "/conversation/questions"); ok && d.ask != nil {
		req, ok := body.(askuser.Request)
		if !ok {
			return fmt.Errorf("chatrender: unexpected request %T", body)
		}
		answer, err := d.ask(ctx, sessionID, req)
		if err != nil {
			return err
		}
		resp = answer
	} else if sessionID, ok := sessionRoute(path, "/conversation/secrets"); ok && d.secret != nil {
		req, ok := body.(secretrequest.Request)
		if !ok {
			return fmt.Errorf("chatrender: unexpected request %T", body)
		}
		answer, err := d.secret(ctx, sessionID, req)
		if err != nil {
			return err
		}
		resp = answer
	} else if sessionID, ok := sessionRoute(path, "/renders"); ok && d.publish != nil {
		req, ok := body.(Request)
		if !ok {
			return fmt.Errorf("chatrender: unexpected request %T", body)
		}
		published, err := d.publish(ctx, sessionID, req)
		if err != nil {
			return err
		}
		resp = published
	} else {
		return fmt.Errorf("chatrender: %s is not offered", path)
	}
	// Through JSON, as the daemon's answer reaches the tool.
	encoded, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	return json.Unmarshal(encoded, out)
}

func (d publisherDaemon) GetJSON(_ context.Context, path string, _ any) error {
	return fmt.Errorf("chatrender: %s is not offered", path)
}

func (d publisherDaemon) DoJSON(_ context.Context, method, path string, _, _ any) error {
	return fmt.Errorf("chatrender: %s %s is not offered", method, path)
}

func (d publisherDaemon) Stream(_ context.Context, path string) (io.ReadCloser, error) {
	return nil, fmt.Errorf("chatrender: %s is not offered", path)
}
