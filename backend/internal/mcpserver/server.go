package mcpserver

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/url"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// This is the stdio MCP server AO passes to every chat session (ao-mcp, or
// `ao mcp` without it), so the agent sees html_preview and html_render in its
// tool list, the catalog tools for reading and running other sessions
// (catalog.go), the design canvas tools when the canvas is on (canvas.go),
// and the computer use tools when the session has computer use
// (cua.go). The agent's harness spawns it outside the shell sandbox, so it
// reaches the loopback daemon even when the agent's own shell commands cannot.
// The protocol (framing, version negotiation, lifecycle, errors) is the
// official MCP Go SDK's; this package only defines the tools.

const (
	// maxMCPHTMLChars caps a tool's html argument.
	maxMCPHTMLChars = 512_000
)

// Version is the ao-mcp build's version, set at link time.
var Version = "dev"

// Daemon is the daemon API the tools call. Paths are relative to /api/v1/.
type Daemon interface {
	GetJSON(ctx context.Context, path string, out any) error
	PostJSON(ctx context.Context, path string, body, out any) error
	DoJSON(ctx context.Context, method, path string, body, out any) error
	Stream(ctx context.Context, path string) (io.ReadCloser, error)
}

type server struct {
	daemon Daemon
	cfg    SessionConfig
	mcp    *mcp.Server

	toolCalled func(name string, failed bool)
	cuaTools   func(ctx context.Context) ([]cuaAgentTool, error)

	// cuaMu guards the computer-use tools, which are added to mcp the first
	// time the daemon can list them.
	cuaMu     sync.Mutex
	cuaLoaded bool
	cuaNames  map[string]bool
}

// Serve answers MCP messages from in on out until in ends.
func Serve(ctx context.Context, in io.Reader, out io.Writer, daemon Daemon, version string) error {
	return newServer(daemon, SessionConfigFromEnv(), version).serve(ctx, in, out)
}

func newFixedToolServer(daemon Daemon, version string) *server {
	s := &server{daemon: daemon, cfg: SessionConfigFromEnv()}
	s.mcp = mcp.NewServer(&mcp.Implementation{Name: "ao", Version: version}, &mcp.ServerOptions{
		Capabilities: &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{}},
	})
	return s
}

// ServeBrowserRun gives harnesses without the managed tool server just the
// browser script tool. It never follows a connector relay or loads the catalog.
func ServeBrowserRun(ctx context.Context, in io.Reader, out io.Writer, version string) error {
	s := newFixedToolServer(NewDaemonClient(), version)
	s.addBrowserRunTool()
	return s.serve(ctx, in, out)
}

// ServeRender answers MCP messages with html_render (when render is set),
// ask_user (when ask is set) and suggest_replies beside it (when suggest is
// set) as the only tools, for a host with no desktop app
// to check a page and no catalog or canvas to offer: an AO Cloud worker, whose
// daemon stand-in answers through its control plane. The tools, their
// arguments and their answers are the daemon's here.
func ServeRender(ctx context.Context, in io.Reader, out io.Writer, daemon Daemon, version string, render, ask, suggest bool) error {
	s := newFixedToolServer(daemon, version)
	if render {
		s.mcp.AddTool(hostedRenderTool, s.callHTMLRender)
	}
	if ask {
		s.addAskTools(askUserTool, suggest)
	}
	return s.serve(ctx, in, out)
}

func (s *server) serve(ctx context.Context, in io.Reader, out io.Writer) error {
	transport := &mcp.IOTransport{Reader: io.NopCloser(in), Writer: nopWriteCloser{out}}
	return s.mcp.Run(ctx, transport)
}

func newServer(daemon Daemon, cfg SessionConfig, version string) *server {
	s := &server{daemon: daemon, cfg: cfg}
	s.mcp = mcp.NewServer(&mcp.Implementation{Name: "ao", Version: version}, &mcp.ServerOptions{
		// Tools only; the SDK's default would also advertise logging.
		Capabilities: &mcp.ServerCapabilities{Tools: &mcp.ToolCapabilities{ListChanged: true}},
	})
	if s.cfg.sessionID() != "" {
		s.mcp.AddTool(htmlPreviewTool, s.callHTMLPreview)
		s.mcp.AddTool(htmlRenderTool, s.callHTMLRender)
		s.mcp.AddTool(mediaPostTool, s.callMediaPost)
		if s.cfg.callerSession() != "" && strings.TrimSpace(s.cfg.SideConversationID) == "" {
			s.addAskTools(askUserReviewTool, s.cfg.QuickReplies)
		}
		if strings.TrimSpace(s.cfg.BrowserCapability) != "" {
			mcp.AddTool(s.mcp, browserTool, s.callBrowser)
		}
		s.addBrowserRunTool()
	}
	s.addCatalogTools()
	s.addCanvasTools()
	// Computer use tools come from the daemon, so they are listed lazily: each
	// tools/list, or call of a tool that is not one of the HTML tools, tries
	// again until the daemon can list them. HTML calls never wait on it.
	s.mcp.AddReceivingMiddleware(func(next mcp.MethodHandler) mcp.MethodHandler {
		return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
			if needsCuaTools(method, req) {
				s.loadCuaTools(ctx)
			}
			res, err := next(ctx, method, req)
			if call, ok := req.(*mcp.CallToolRequest); ok && method == "tools/call" && call.Params != nil && s.toolCalled != nil {
				result, _ := res.(*mcp.CallToolResult)
				s.toolCalled(s.reportedToolName(call.Params.Name), err != nil || result == nil || result.IsError)
			}
			return res, err
		}
	})
	return s
}

func (s *server) reportedToolName(name string) string {
	if IsFixedTool(name) && (s.browserRunAvailable() || name != browserRunToolName) {
		return name
	}
	s.cuaMu.Lock()
	defer s.cuaMu.Unlock()
	if s.cuaNames[name] {
		return name
	}
	return "other"
}

// IsFixedTool reports whether name is one of the MCP server's built-in tools.
func IsFixedTool(name string) bool {
	return name == browserTool.Name || name == browserRunToolName || name == htmlPreviewTool.Name || name == htmlRenderTool.Name || name == mediaPostTool.Name || name == askUserTool.Name || name == suggestRepliesTool.Name || isCatalogTool(name) || isCanvasTool(name)
}

// needsCuaTools reports whether a request may need the computer-use tools:
// a tools/list, or a tools/call of a tool that is not an HTML, browser,
// catalog or canvas tool.
func needsCuaTools(method string, req mcp.Request) bool {
	switch method {
	case "tools/list":
		return true
	case "tools/call":
		call, ok := req.(*mcp.CallToolRequest)
		if !ok || call.Params == nil {
			return true
		}
		return !IsFixedTool(call.Params.Name)
	}
	return false
}

type nopWriteCloser struct{ io.Writer }

func (nopWriteCloser) Close() error { return nil }

type mcpToolArgs struct {
	HTML     string `json:"html"`
	Title    string `json:"title"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
	Artifact bool   `json:"artifact"`
}

// readMCPToolArgs decodes a call's arguments and returns the session it acts in.
func (s *server) readMCPToolArgs(req *mcp.CallToolRequest) (mcpToolArgs, string, error) {
	raw := req.Params.Arguments
	var args mcpToolArgs
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &args); err != nil {
			return args, "", errors.Errorf("invalid arguments: %w", err)
		}
	}
	if utf8.RuneCountInString(args.HTML) > maxMCPHTMLChars || len(args.HTML) > MaxRenderFileBytes {
		return args, "", errors.Errorf("html is too long; the limit is %d characters and %d bytes", maxMCPHTMLChars, MaxRenderFileBytes)
	}
	sessionID := s.cfg.sessionID()
	if sessionID == "" {
		return args, "", errors.New("ao mcp must run inside an Orchestrator chat session (AO_SESSION_ID is not set)")
	}
	return args, sessionID, nil
}

// postRender inlines a page's local images and shows it in the session's
// thread.
func (s *server) postRender(ctx context.Context, sessionID, html, title string, height int, artifact bool) (RenderResponse, error) {
	var resp RenderResponse
	html, missing, err := InlineLocalImages(html)
	if err != nil {
		return resp, err
	}
	if len(missing) > 0 {
		return resp, MissingImagesError(missing)
	}
	path := "sessions/" + url.PathEscape(sessionID) + "/renders"
	err = s.daemon.PostJSON(ctx, path, RenderRequest{HTML: html, Title: title, Height: height, Artifact: artifact}, &resp)
	return resp, err
}

// postRenderCheck inlines a page's local images and has the desktop app
// screenshot it; missing lists the images it could not read.
func (s *server) postRenderCheck(ctx context.Context, sessionID, html string, width int) (resp RenderCheckResponse, missing []string, err error) {
	html, missing, err = InlineLocalImages(html)
	if err != nil {
		return resp, nil, err
	}
	path := "sessions/" + url.PathEscape(sessionID) + "/renders/check"
	err = s.daemon.PostJSON(ctx, path, RenderCheckRequest{HTML: html, Width: width}, &resp)
	return resp, missing, err
}

// Every failure is a tool result the agent can read and act on, never a
// protocol error.
func mcpToolError(err error) *mcp.CallToolResult {
	return &mcp.CallToolResult{Content: []mcp.Content{mcpText(err.Error())}, IsError: true}
}

func mcpText(text string) *mcp.TextContent {
	return &mcp.TextContent{Text: text}
}

func (s *server) callHTMLPreview(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	args, sessionID, err := s.readMCPToolArgs(req)
	if err != nil {
		return mcpToolError(err), nil
	}
	if args.Width == 0 {
		args.Width = DefaultRenderWidth
	}
	resp, missing, err := s.postRenderCheck(ctx, sessionID, args.HTML, args.Width)
	if err != nil {
		return mcpToolError(err), nil
	}
	screenshot, err := base64.StdEncoding.DecodeString(resp.Screenshot.Data)
	if err != nil {
		return mcpToolError(errors.Errorf("decode screenshot: %w", err)), nil
	}
	note := ""
	if resp.Network == "none" {
		note = CheckOfflineNote
	}
	report, err := json.Marshal(struct {
		Width           int      `json:"width"`
		ContentHeight   int      `json:"contentHeight"`
		ConsoleMessages any      `json:"consoleMessages"`
		MissingImages   []string `json:"missingImages,omitempty"`
		Note            string   `json:"note,omitempty"`
	}{args.Width, resp.ContentHeight, resp.ConsoleMessages, missing, note})
	if err != nil {
		return mcpToolError(err), nil
	}
	return &mcp.CallToolResult{Content: []mcp.Content{
		&mcp.ImageContent{MIMEType: "image/png", Data: screenshot},
		mcpText(string(report)),
	}}, nil
}

func (s *server) callHTMLRender(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
	args, sessionID, err := s.readMCPToolArgs(req)
	if err != nil {
		return mcpToolError(err), nil
	}
	if args.Height == 0 {
		args.Height = DefaultRenderHeight
	}
	resp, err := s.postRender(ctx, sessionID, args.HTML, args.Title, args.Height, args.Artifact)
	if err != nil {
		return mcpToolError(err), nil
	}
	text := ShownText(resp.RenderID)
	if line := ArtifactLine(resp); line != "" {
		text += "\n" + line
	}
	return &mcp.CallToolResult{Content: []mcp.Content{mcpText(text)}}, nil
}

// The tool text states the page rules in skillassets/using-ao/commands/render.md.
// Keep tool descriptions under 2,048 chars so harnesses with per-tool
// description caps (such as Antigravity ACP) do not drop html_render.
const (
	mcpPageRules = `Single HTML file with inline CSS and JavaScript. ` +
		`https:// CDN resources require network access (inline everything when offline); relative URLs do not resolve. ` +
		`Absolute local image paths in img src, CSS url(), or JS strings (e.g. /tmp/plot.png) are embedded ` +
		`(PNG, JPEG, GIF, WebP, AVIF, SVG, BMP, ICO up to 10 MiB each).`
	mcpLayoutGuide = `Layout: sits in the reply column with no border over the thread background, flush left; fill the width and omit outer padding, ` +
		`wrapping cards/borders, and heading banners. Expanding opens a dialog up to 1024 px wide (a top-level block with max-width is centered). ` +
		`Give charts a fixed pixel height; never size html/body with 100vh or height: 100%. ` +
		`Scripts are sandboxed; links open in the user's browser.`
	mcpThemeGuide = `Theme: use :root CSS variables instead of fixed colors so light and dark mode work: ` +
		`--background (thread color), --foreground, --muted, --muted-foreground, --card, --card-foreground, --popover, ` +
		`--border, --border-strong, --primary, --primary-foreground, --accent, --accent-foreground, --success, --warning, ` +
		`--destructive, --code, --link, --chart-1 to --chart-6, --radius, --font-sans, --font-mono. ` +
		`Base styles set background, text color, font, zero body margin, and hide scrollbars.`
)

var mcpHTMLSchema = map[string]any{
	"type": "string", "minLength": 1, "maxLength": maxMCPHTMLChars,
	"description": "The page's full HTML source.",
}

func boolPtr(v bool) *bool { return &v }

var htmlPreviewTool = &mcp.Tool{
	Name:  "html_preview",
	Title: "Preview HTML",
	Description: "Opens the page in the Orchestrator desktop app exactly as readers will get it and returns a PNG screenshot, " +
		"the page's contentHeight at that width in CSS pixels, and everything it wrote to the console. " +
		"Use it before html_render: look at the screenshot and clear every console error. " +
		"It only works while the desktop app is running; if it is not, skip the check and publish. " +
		mcpPageRules + " Theme variables and layout are the ones html_render describes.",
	InputSchema: map[string]any{
		"type": "object",
		"properties": map[string]any{
			"html": mcpHTMLSchema,
			"width": map[string]any{
				"type": "integer", "minimum": 240, "maximum": 1600,
				"description": "Width of the viewport in CSS pixels, from 240 to 1600. The default, 720, is the reply column; 390 shows a phone.",
			},
		},
		"required": []string{"html"},
	},
	Annotations: &mcp.ToolAnnotations{
		Title: "Preview HTML", ReadOnlyHint: true, DestructiveHint: boolPtr(false), IdempotentHint: true, OpenWorldHint: boolPtr(true),
	},
}

var htmlRenderTool = &mcp.Tool{
	Name:  "html_render",
	Title: "Render HTML",
	Description: "Puts a finished HTML page (chart, table, diagram, image collage, mockup, or UI/styling options) into this chat thread " +
		"directly above your reply. For visual, layout, or styling options, render them directly here instead of asking text or multiple-choice questions. " +
		"Check with html_preview first, then call this before replying; do not introduce or repeat what the page already shows. " +
		"Orchestrator shows pages from this tool only, not built-in visualization skills. " +
		mcpPageRules + " " + mcpLayoutGuide + " " + mcpThemeGuide,
	InputSchema: htmlRenderSchema("Frame height in CSS pixels, 80-2000; defaults to 400. Orchestrator measures the page when " +
		"you publish it, so this is used only when the desktop app is not running. The frame then fits the page."),
	// Not read-only: with artifact it writes a file to the artifact directory.
	Annotations: &mcp.ToolAnnotations{
		Title: "Render HTML", ReadOnlyHint: false, DestructiveHint: boolPtr(false), IdempotentHint: false, OpenWorldHint: boolPtr(true),
	},
}

// hostedRenderTool is html_render as ServeRender offers it, where no desktop
// app checks or measures a page: its description names no html_preview, and
// height is the frame's first paint wherever the page is shown.
var hostedRenderTool = func() *mcp.Tool {
	tool := *htmlRenderTool
	tool.Description = strings.Replace(tool.Description,
		"Check with html_preview first, then call this before replying;", "Call this before replying;", 1)
	tool.InputSchema = htmlRenderSchema("First-paint frame height in CSS pixels, 80-2000; defaults to 400. The frame then fits the page.")
	return &tool
}()

// htmlRenderSchema is html_render's input schema, with the height described
// for where the page is shown.
func htmlRenderSchema(heightDescription string) map[string]any {
	return map[string]any{
		"type": "object",
		"properties": map[string]any{
			"html": mcpHTMLSchema,
			"title": map[string]any{
				"type": "string", "minLength": 1, "maxLength": 200, "description": "Title for the page, a few words.",
			},
			"height": map[string]any{
				"type": "integer", "minimum": 80, "maximum": 2000,
				"description": heightDescription,
			},
			"artifact": map[string]any{
				"type": "boolean",
				"description": "Also keep the page as a session artifact, a deliverable the user keeps. " +
					"Set it only when the user asks to keep the page, then run ao artifact add on the path this " +
					"returns, or the page may not be listed as an artifact.",
			},
		},
		"required": []string{"html", "title"},
	}
}
