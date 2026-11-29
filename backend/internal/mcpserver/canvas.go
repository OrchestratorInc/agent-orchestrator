package mcpserver

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// The design canvas tools: the agent draws frames (self-contained HTML pages)
// on an infinite board the user watches live in the Canvas tab beside the chat.

// CanvasFrame mirrors the daemon's canvas frame.
type CanvasFrame struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	X        int    `json:"x"`
	Y        int    `json:"y"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
	Revision int    `json:"revision"`
}

// Canvas mirrors the daemon's canvas.
type Canvas struct {
	Revision int             `json:"revision"`
	Frames   []CanvasFrame   `json:"frames"`
	Comments []CanvasComment `json:"comments,omitempty"`
}

// CanvasComment mirrors a comment the user pinned on a frame.
type CanvasComment struct {
	ID      string `json:"id"`
	FrameID string `json:"frameId"`
	X       int    `json:"x"`
	Y       int    `json:"y"`
	Width   int    `json:"width,omitempty"`
	Height  int    `json:"height,omitempty"`
	Element *struct {
		Selector string `json:"selector"`
		Tag      string `json:"tag"`
		Text     string `json:"text,omitempty"`
	} `json:"element,omitempty"`
	Text string `json:"text"`
}

// CanvasFrameInput mirrors one frame of the daemon's put request.
type CanvasFrameInput struct {
	ID     string  `json:"id,omitempty"`
	Title  *string `json:"title,omitempty"`
	X      *int    `json:"x,omitempty"`
	Y      *int    `json:"y,omitempty"`
	Width  *int    `json:"width,omitempty"`
	Height *int    `json:"height,omitempty"`
	HTML   *string `json:"html,omitempty"`
}

const maxCanvasFramesPerCall = 20

// maxCanvasFrameBytes mirrors the daemon's limit on one frame's page.
const maxCanvasFrameBytes = 2 << 20

func canvasSessionPath() (string, error) {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return "", errors.New("ao mcp must run inside an Orchestrator chat session (AO_SESSION_ID is not set)")
	}
	return "sessions/" + url.PathEscape(sessionID) + "/canvas", nil
}

func decodeArgs(raw json.RawMessage, out any) error {
	if len(raw) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("invalid arguments: %w", err)
	}
	return nil
}

func mcpJSON(v any) (*mcp.TextContent, error) {
	data, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return mcpText(string(data)), nil
}

func (s *server) callCanvasRead(ctx context.Context) *mcp.CallToolResult {
	base, err := canvasSessionPath()
	if err != nil {
		return mcpToolError(err)
	}
	var doc Canvas
	if err := s.daemon.GetJSON(ctx, base, &doc); err != nil {
		return mcpToolError(err)
	}
	text, err := mcpJSON(doc)
	if err != nil {
		return mcpToolError(err)
	}
	return &mcp.CallToolResult{Content: []mcp.Content{text}}
}

func (s *server) callCanvasPutFrames(ctx context.Context, raw json.RawMessage) *mcp.CallToolResult {
	base, err := canvasSessionPath()
	if err != nil {
		return mcpToolError(err)
	}
	var args struct {
		Frames []CanvasFrameInput `json:"frames"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return mcpToolError(err)
	}
	if len(args.Frames) == 0 || len(args.Frames) > maxCanvasFramesPerCall {
		return mcpToolError(fmt.Errorf("frames must list 1 to %d frames", maxCanvasFramesPerCall))
	}
	for i := range args.Frames {
		html := args.Frames[i].HTML
		if html == nil {
			continue
		}
		if len(*html) > MaxRenderFileBytes {
			return mcpToolError(fmt.Errorf("frames[%d].html is too long; the limit is %d bytes", i, MaxRenderFileBytes))
		}
		inlined, missing, err := InlineLocalImages(*html)
		if err != nil {
			return mcpToolError(err)
		}
		if len(missing) > 0 {
			return mcpToolError(MissingImagesError(missing))
		}
		if len(inlined) > maxCanvasFrameBytes {
			return mcpToolError(fmt.Errorf("frames[%d] is %d bytes with its local images inlined; a frame holds at most %d. Use smaller or compressed images", i, len(inlined), maxCanvasFrameBytes))
		}
		args.Frames[i].HTML = &inlined
	}
	var resp struct {
		Canvas Canvas   `json:"canvas"`
		IDs    []string `json:"ids"`
	}
	if err := s.daemon.PostJSON(ctx, base+"/frames", map[string]any{"frames": args.Frames}, &resp); err != nil {
		return mcpToolError(err)
	}
	text, err := mcpJSON(resp)
	if err != nil {
		return mcpToolError(err)
	}
	return &mcp.CallToolResult{Content: []mcp.Content{
		mcpText("Written: " + strings.Join(resp.IDs, ", ") + ". The user sees them on the canvas now. Check each with canvas_screenshot before you call it done."),
		text,
	}}
}

func (s *server) callCanvasDeleteFrames(ctx context.Context, raw json.RawMessage) *mcp.CallToolResult {
	base, err := canvasSessionPath()
	if err != nil {
		return mcpToolError(err)
	}
	var args struct {
		IDs []string `json:"ids"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return mcpToolError(err)
	}
	var doc Canvas
	if err := s.daemon.PostJSON(ctx, base+"/frames/delete", map[string]any{"ids": args.IDs}, &doc); err != nil {
		return mcpToolError(err)
	}
	text, err := mcpJSON(doc)
	if err != nil {
		return mcpToolError(err)
	}
	return &mcp.CallToolResult{Content: []mcp.Content{text}}
}

// callCanvasScreenshot renders one frame at its own width in the desktop app,
// the way html_preview checks a page.
func (s *server) callCanvasScreenshot(ctx context.Context, raw json.RawMessage) *mcp.CallToolResult {
	base, err := canvasSessionPath()
	if err != nil {
		return mcpToolError(err)
	}
	var args struct {
		ID string `json:"id"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return mcpToolError(err)
	}
	if strings.TrimSpace(args.ID) == "" {
		return mcpToolError(errors.New("id is required"))
	}
	var doc Canvas
	if err := s.daemon.GetJSON(ctx, base, &doc); err != nil {
		return mcpToolError(err)
	}
	var frame *CanvasFrame
	for i := range doc.Frames {
		if doc.Frames[i].ID == args.ID {
			frame = &doc.Frames[i]
		}
	}
	if frame == nil {
		return mcpToolError(fmt.Errorf("no frame %q on the canvas; canvas_read lists them", args.ID))
	}
	var source struct {
		HTML string `json:"html"`
	}
	if err := s.daemon.GetJSON(ctx, base+"/frames/"+url.PathEscape(args.ID)+"/source", &source); err != nil {
		return mcpToolError(err)
	}
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	width := min(max(frame.Width, 240), 1600)
	resp, _, err := s.postRenderCheck(ctx, sessionID, source.HTML, width)
	if err != nil {
		return mcpToolError(err)
	}
	screenshot, err := base64.StdEncoding.DecodeString(resp.Screenshot.Data)
	if err != nil {
		return mcpToolError(fmt.Errorf("decode screenshot: %w", err))
	}
	report := struct {
		ID              string `json:"id"`
		Width           int    `json:"width"`
		FrameHeight     int    `json:"frameHeight"`
		ContentHeight   int    `json:"contentHeight"`
		ConsoleMessages any    `json:"consoleMessages"`
		Note            string `json:"note,omitempty"`
	}{ID: frame.ID, Width: width, FrameHeight: frame.Height, ContentHeight: resp.ContentHeight, ConsoleMessages: resp.ConsoleMessages}
	var notes []string
	if width != frame.Width {
		notes = append(notes, fmt.Sprintf("The screenshot is %d px wide; the frame is %d px.", width, frame.Width))
	}
	if resp.ContentHeight > frame.Height {
		notes = append(notes, fmt.Sprintf("The page is %d px tall but the frame shows only %d px; raise the frame's height or tighten the page.", resp.ContentHeight, frame.Height))
	}
	if resp.Network == "none" {
		notes = append(notes, CheckOfflineNote)
	}
	report.Note = strings.Join(notes, " ")
	text, err := mcpJSON(report)
	if err != nil {
		return mcpToolError(err)
	}
	return &mcp.CallToolResult{Content: []mcp.Content{
		&mcp.ImageContent{MIMEType: "image/png", Data: screenshot},
		text,
	}}
}

func (s *server) callCanvasResolveComments(ctx context.Context, raw json.RawMessage) *mcp.CallToolResult {
	base, err := canvasSessionPath()
	if err != nil {
		return mcpToolError(err)
	}
	var args struct {
		IDs []string `json:"ids"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return mcpToolError(err)
	}
	if len(args.IDs) == 0 {
		return mcpToolError(errors.New("ids must list at least one comment"))
	}
	var doc Canvas
	if err := s.daemon.PostJSON(ctx, base+"/comments/resolve", map[string]any{"ids": args.IDs}, &doc); err != nil {
		return mcpToolError(err)
	}
	text, err := mcpJSON(doc)
	if err != nil {
		return mcpToolError(err)
	}
	return &mcp.CallToolResult{Content: []mcp.Content{text}}
}

func (s *server) callCanvasExport(ctx context.Context, raw json.RawMessage) *mcp.CallToolResult {
	base, err := canvasSessionPath()
	if err != nil {
		return mcpToolError(err)
	}
	var args struct {
		IDs []string `json:"ids"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return mcpToolError(err)
	}
	var resp struct {
		Files []struct {
			FrameID string `json:"frameId"`
			Path    string `json:"path"`
			AbsPath string `json:"absPath"`
		} `json:"files"`
	}
	if err := s.daemon.PostJSON(ctx, base+"/export", map[string]any{"ids": args.IDs}, &resp); err != nil {
		return mcpToolError(err)
	}
	lines := make([]string, 0, len(resp.Files)+1)
	lines = append(lines, "Kept as session artifacts (already registered; the user sees them in the Artifacts tab):")
	for _, f := range resp.Files {
		lines = append(lines, f.FrameID+" → "+f.AbsPath)
	}
	return &mcp.CallToolResult{Content: []mcp.Content{mcpText(strings.Join(lines, "\n"))}}
}

const canvasGuide = `The design canvas is an infinite board in the Canvas tab beside this chat, where the user watches you design live. ` +
	`Use it when the user asks you to design, mock up, sketch, explore or compare UI: screens, components, flows, variants, posters, slides. ` +
	`Each frame is one self-contained HTML page shown at exactly its width and height, like an artboard in Figma: ` +
	`give it a real size (390x844 for a phone, 1440x900 for a desktop screen, 1280x720 for a slide) and design the page to fill it. ` +
	`The frame clips what does not fit, so set html and body to the frame's size and give the page its own background. ` +
	`Lay frames out deliberately: variants of one screen side by side in a row, steps of a flow left to right, separate ideas on separate rows, with gaps of about 80 px. ` +
	`Coordinates are CSS pixels; x grows right and y grows down. A new frame without x and y goes to the right of the others. ` +
	`The user can pin comments on frames, each at a point on the page (x, y), on an area of it (x, y, width, height) or on one element (a CSS selector, its tag and text). ` +
	`canvas_read lists the open ones; when you have dealt with a comment, resolve it with canvas_resolve_comments.`

var canvasFrameItemSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"id": map[string]any{
			"type": "string", "pattern": "^[a-z0-9][a-z0-9-]{0,63}$",
			"description": "The frame to update. For a new frame, an id to give it; omit it to name the frame after its title.",
		},
		"title":  map[string]any{"type": "string", "minLength": 1, "maxLength": 120, "description": "Name shown above the frame, a few words."},
		"x":      map[string]any{"type": "integer", "description": "Left edge on the board, in CSS pixels."},
		"y":      map[string]any{"type": "integer", "description": "Top edge on the board, in CSS pixels."},
		"width":  map[string]any{"type": "integer", "minimum": 32, "maximum": 4096},
		"height": map[string]any{"type": "integer", "minimum": 32, "maximum": 16384},
		"html": map[string]any{
			"type": "string", "minLength": 1, "maxLength": maxMCPHTMLChars,
			"description": "The frame's complete HTML page with its CSS and JavaScript inline. Send it only when the page changes; to move or resize a frame, send just id with x, y, width or height.",
		},
	},
}

// canvasTool is one design canvas tool and the call that runs it.
type canvasTool struct {
	*mcp.Tool
	call func(s *server, ctx context.Context, raw json.RawMessage) *mcp.CallToolResult
}

func (t canvasTool) handler(s *server) mcp.ToolHandler {
	return func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
		return t.call(s, ctx, req.Params.Arguments), nil
	}
}

var canvasIDsSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"ids": map[string]any{"type": "array", "minItems": 1, "items": map[string]any{"type": "string"}},
	},
	"required": []string{"ids"},
}

var canvasTools = []canvasTool{
	{
		Tool: &mcp.Tool{
			Name:        "canvas_read",
			Title:       "Read the canvas",
			Description: "Lists the frames on the design canvas with their ids, titles, places and sizes, and the comments the user pinned on them. " + canvasGuide,
			InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
			Annotations: &mcp.ToolAnnotations{
				Title: "Read the canvas", ReadOnlyHint: true, DestructiveHint: boolPtr(false), IdempotentHint: true, OpenWorldHint: boolPtr(false),
			},
		},
		call: func(s *server, ctx context.Context, _ json.RawMessage) *mcp.CallToolResult {
			return s.callCanvasRead(ctx)
		},
	},
	{
		Tool: &mcp.Tool{
			Name:  "canvas_put_frames",
			Title: "Draw on the canvas",
			Description: "Creates frames on the design canvas, or updates existing ones by id: their page, title, place or size. " +
				"Several frames in one call land together. A new frame needs title, width, height and html. " + canvasGuide + " " + mcpPageRules,
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"frames": map[string]any{"type": "array", "minItems": 1, "maxItems": maxCanvasFramesPerCall, "items": canvasFrameItemSchema},
				},
				"required": []string{"frames"},
			},
			Annotations: &mcp.ToolAnnotations{
				Title: "Draw on the canvas", ReadOnlyHint: false, DestructiveHint: boolPtr(false), IdempotentHint: false, OpenWorldHint: boolPtr(false),
			},
		},
		call: (*server).callCanvasPutFrames,
	},
	{
		Tool: &mcp.Tool{
			Name:        "canvas_delete_frames",
			Title:       "Delete canvas frames",
			Description: "Removes frames from the design canvas by id.",
			InputSchema: canvasIDsSchema,
			Annotations: &mcp.ToolAnnotations{
				Title: "Delete canvas frames", ReadOnlyHint: false, DestructiveHint: boolPtr(true), IdempotentHint: true, OpenWorldHint: boolPtr(false),
			},
		},
		call: (*server).callCanvasDeleteFrames,
	},
	{
		Tool: &mcp.Tool{
			Name:  "canvas_screenshot",
			Title: "Screenshot a canvas frame",
			Description: "Renders one frame at its own width in the Orchestrator desktop app and returns a PNG screenshot, " +
				"the page's content height, and its console messages. Look at every frame you draw and fix what is off: spacing, " +
				"alignment, contrast, text that overflows or wraps badly, content taller than the frame. It only works while the desktop app is running.",
			InputSchema: map[string]any{
				"type":       "object",
				"properties": map[string]any{"id": map[string]any{"type": "string", "description": "The frame's id."}},
				"required":   []string{"id"},
			},
			Annotations: &mcp.ToolAnnotations{
				Title: "Screenshot a canvas frame", ReadOnlyHint: true, DestructiveHint: boolPtr(false), IdempotentHint: true, OpenWorldHint: boolPtr(true),
			},
		},
		call: (*server).callCanvasScreenshot,
	},
	{
		Tool: &mcp.Tool{
			Name:        "canvas_resolve_comments",
			Title:       "Resolve canvas comments",
			Description: "Resolves comments the user pinned on the design canvas, by id, once you have acted on them. Resolved comments disappear from the canvas.",
			InputSchema: canvasIDsSchema,
			Annotations: &mcp.ToolAnnotations{
				Title: "Resolve canvas comments", ReadOnlyHint: false, DestructiveHint: boolPtr(false), IdempotentHint: true, OpenWorldHint: boolPtr(false),
			},
		},
		call: (*server).callCanvasResolveComments,
	},
	{
		Tool: &mcp.Tool{
			Name:  "canvas_export",
			Title: "Keep frames as artifacts",
			Description: "Keeps frames as session artifacts, one HTML file per frame named after its title, and lists them in the user's Artifacts tab. " +
				"Use it when the user wants to keep, share or hand off a design. Exporting an unchanged frame again adds nothing.",
			InputSchema: canvasIDsSchema,
			Annotations: &mcp.ToolAnnotations{
				Title: "Keep frames as artifacts", ReadOnlyHint: false, DestructiveHint: boolPtr(false), IdempotentHint: true, OpenWorldHint: boolPtr(false),
			},
		},
		call: (*server).callCanvasExport,
	},
}
