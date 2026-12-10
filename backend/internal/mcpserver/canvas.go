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

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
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
	// BaseRevision, when set, is the frame revision the change was made from:
	// the daemon refuses it if the frame was written since.
	BaseRevision *int `json:"baseRevision,omitempty"`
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

// dropNewFramePlaces clears x and y on entries that create a frame. The canvas
// places a new frame itself, where the user already watches it being drawn,
// so an agent's coordinates only move a frame that exists. Only a new frame
// needs a title, so an entry without one is a move: of a frame on the canvas,
// or of one an earlier entry of this call made (whose id the store may have
// generated from its title).
func (s *server) dropNewFramePlaces(ctx context.Context, base string, frames []CanvasFrameInput) error {
	placed := false
	for _, f := range frames {
		placed = placed || f.X != nil || f.Y != nil
	}
	if !placed {
		return nil
	}
	var doc Canvas
	if err := s.daemon.GetJSON(ctx, base, &doc); err != nil {
		return err
	}
	onCanvas := make(map[string]bool, len(doc.Frames))
	for _, f := range doc.Frames {
		onCanvas[f.ID] = true
	}
	for i := range frames {
		id := strings.TrimSpace(frames[i].ID)
		if (id != "" && onCanvas[id]) || frames[i].Title == nil {
			continue
		}
		frames[i].X, frames[i].Y = nil, nil
		// A later entry in the same call may move the frame this one made.
		if id != "" {
			onCanvas[id] = true
		}
	}
	return nil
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
	if err := s.dropNewFramePlaces(ctx, base, args.Frames); err != nil {
		return mcpToolError(err)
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
	content := []mcp.Content{mcpText("Written: " + strings.Join(resp.IDs, ", ") + ". The user sees them on the canvas now."), text}
	// Each page that changed comes back as a screenshot, so one call both
	// draws and checks it.
	shots := 0
	for i, input := range args.Frames {
		if input.HTML == nil || i >= len(resp.IDs) {
			continue
		}
		if shots == maxCanvasShotsPerCall {
			content = append(content, mcpText("More frames changed than are shown here; check the rest with canvas_screenshot."))
			break
		}
		shots++
		frame, ok := findCanvasFrame(resp.Canvas, resp.IDs[i])
		if !ok {
			continue
		}
		content = append(content, s.canvasFrameShot(ctx, frame, *input.HTML)...)
	}
	return &mcp.CallToolResult{Content: content}
}

// maxCanvasShotsPerCall caps the screenshots one write returns.
const maxCanvasShotsPerCall = 4

// CanvasEdit is one find-and-replace change to a frame's page.
type CanvasEdit struct {
	Find    string `json:"find"`
	Replace string `json:"replace"`
	All     bool   `json:"all,omitempty"`
}

// applyCanvasEdits applies the edits in order. Each find must match exactly
// once, or at least once with all set, so an edit never lands somewhere the
// agent did not mean.
func applyCanvasEdits(html string, edits []CanvasEdit) (string, error) {
	for i, edit := range edits {
		if edit.Find == "" {
			return "", fmt.Errorf("edits[%d].find is empty", i)
		}
		switch n := strings.Count(html, edit.Find); {
		case n == 0:
			return "", fmt.Errorf("edits[%d].find is not in the page; canvas_screenshot shows the page, and find must match its source exactly", i)
		case n > 1 && !edit.All:
			return "", fmt.Errorf("edits[%d].find matches %d places; add more of the surrounding text, or set all to change every one", i, n)
		default:
			// The result's size is known before it is built, so an edit that
			// multiplies the page is refused without allocating it.
			if grown := len(html) + n*(len(edit.Replace)-len(edit.Find)); grown > maxCanvasFrameBytes {
				return "", fmt.Errorf("edits[%d] makes the page %d bytes; a frame holds at most %d", i, grown, maxCanvasFrameBytes)
			}
		}
		html = strings.ReplaceAll(html, edit.Find, edit.Replace)
	}
	return html, nil
}

// callCanvasEditFrame changes part of a frame's page without resending it.
func (s *server) callCanvasEditFrame(ctx context.Context, raw json.RawMessage) *mcp.CallToolResult {
	base, err := canvasSessionPath()
	if err != nil {
		return mcpToolError(err)
	}
	var args struct {
		ID    string       `json:"id"`
		Edits []CanvasEdit `json:"edits"`
	}
	if err := decodeArgs(raw, &args); err != nil {
		return mcpToolError(err)
	}
	if strings.TrimSpace(args.ID) == "" {
		return mcpToolError(errors.New("id is required"))
	}
	if len(args.Edits) == 0 {
		return mcpToolError(errors.New("edits must list at least one change"))
	}
	var source struct {
		HTML     string `json:"html"`
		Revision *int   `json:"revision"`
	}
	if err := s.daemon.GetJSON(ctx, base+"/frames/"+url.PathEscape(args.ID)+"/source", &source); err != nil {
		return mcpToolError(fmt.Errorf("no frame %q to edit (canvas_read lists them): %w", args.ID, err))
	}
	html, err := applyCanvasEdits(source.HTML, args.Edits)
	if err != nil {
		return mcpToolError(err)
	}
	html, missing, err := InlineLocalImages(html)
	if err != nil {
		return mcpToolError(err)
	}
	if len(missing) > 0 {
		return mcpToolError(MissingImagesError(missing))
	}
	if len(html) > maxCanvasFrameBytes {
		return mcpToolError(fmt.Errorf("the edited page is %d bytes; a frame holds at most %d", len(html), maxCanvasFrameBytes))
	}
	var resp struct {
		Canvas Canvas   `json:"canvas"`
		IDs    []string `json:"ids"`
	}
	// The edit was made on the page as read: if the user (the design bar) or
	// another call wrote the frame since, the daemon refuses it rather than
	// dropping that change.
	frames := []CanvasFrameInput{{ID: args.ID, HTML: &html, BaseRevision: source.Revision}}
	if err := s.daemon.PostJSON(ctx, base+"/frames", map[string]any{"frames": frames}, &resp); err != nil {
		return mcpToolError(err)
	}
	text, err := mcpJSON(resp)
	if err != nil {
		return mcpToolError(err)
	}
	content := []mcp.Content{mcpText(fmt.Sprintf("Edited %s: %d change(s). The user sees it on the canvas now.", args.ID, len(args.Edits))), text}
	if frame, ok := findCanvasFrame(resp.Canvas, args.ID); ok {
		content = append(content, s.canvasFrameShot(ctx, frame, html)...)
	}
	return &mcp.CallToolResult{Content: content}
}

func findCanvasFrame(doc Canvas, id string) (CanvasFrame, bool) {
	for _, frame := range doc.Frames {
		if frame.ID == id {
			return frame, true
		}
	}
	return CanvasFrame{}, false
}

// canvasFrameShot renders a frame's page at its own width: the screenshot and
// a short report, or a note when it cannot (the desktop app is closed).
func (s *server) canvasFrameShot(ctx context.Context, frame CanvasFrame, html string) []mcp.Content {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	width := min(max(frame.Width, 240), 1600)
	resp, _, err := s.postRenderCheck(ctx, sessionID, staticFramePage(html), width)
	if err != nil {
		return []mcp.Content{mcpText(fmt.Sprintf("No screenshot of %s: %v", frame.ID, err))}
	}
	report := struct {
		ID              string `json:"id"`
		Title           string `json:"title"`
		Width           int    `json:"width"`
		FrameHeight     int    `json:"frameHeight"`
		ContentHeight   int    `json:"contentHeight"`
		ConsoleMessages any    `json:"consoleMessages"`
		Note            string `json:"note,omitempty"`
	}{ID: frame.ID, Title: frame.Title, Width: width, FrameHeight: frame.Height, ContentHeight: resp.ContentHeight, ConsoleMessages: resp.ConsoleMessages}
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
	data, err := json.Marshal(report)
	if err != nil {
		return nil
	}
	png, err := base64.StdEncoding.DecodeString(resp.Screenshot.Data)
	if err != nil {
		return []mcp.Content{mcpText(fmt.Sprintf("No screenshot of %s: decode screenshot: %v", frame.ID, err))}
	}
	return []mcp.Content{&mcp.ImageContent{MIMEType: "image/png", Data: png}, mcpText(string(data))}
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
	frame, ok := findCanvasFrame(doc, args.ID)
	if !ok {
		return mcpToolError(fmt.Errorf("no frame %q on the canvas; canvas_read lists them", args.ID))
	}
	var source struct {
		HTML string `json:"html"`
	}
	if err := s.daemon.GetJSON(ctx, base+"/frames/"+url.PathEscape(args.ID)+"/source", &source); err != nil {
		return mcpToolError(err)
	}
	shot := s.canvasFrameShot(ctx, frame, source.HTML)
	if len(shot) == 1 {
		return &mcp.CallToolResult{Content: shot, IsError: true}
	}
	return &mcp.CallToolResult{Content: shot}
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
	`Frames are static HTML and CSS: the canvas does not run JavaScript, so scripts, event handlers and iframes are dropped. ` +
	`CSS animations, transitions, :hover styles, inline SVG, images and web fonts (Google Fonts links or @font-face) all work. ` +
	`The canvas places each new frame itself, where the user is already watching it being drawn, filling gaps first and growing the board into a compact grid that stays in view. ` +
	`Coordinates are CSS pixels; x grows right and y grows down. x and y only move a frame that already exists (send its id with them); they are ignored on a new frame. ` +
	`The user can pin comments on frames, each at a point on the page (x, y), on an area of it (x, y, width, height) or on one element ` +
	`(its path from <body>, each tag with its place among same-tag siblings, like body>main:1>h1:1, and its tag and text). ` +
	`canvas_read lists the open ones. Comments the user sends from the chat arrive as comments on the artifact "Design canvas" (File: canvas), ` +
	`each naming its comment id in brackets, its frame and where on it. When you have dealt with a comment, resolve it with canvas_resolve_comments. ` +
	`Writing a page returns its screenshot, so look at it and fix what is off. ` +
	`For fixes, use canvas_edit_frame with small find-and-replace changes instead of resending the whole page: it is much faster.`

var canvasFrameItemSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		"id": map[string]any{
			"type": "string", "pattern": "^[a-z0-9][a-z0-9-]{0,63}$",
			"description": "The frame to update. For a new frame, an id to give it; omit it to name the frame after its title.",
		},
		"title":  map[string]any{"type": "string", "minLength": 1, "maxLength": 120, "description": "Name shown above the frame, a few words."},
		"x":      map[string]any{"type": "integer", "description": "Left edge on the board, in CSS pixels. Only moves a frame already on the canvas; a new frame is placed by the canvas."},
		"y":      map[string]any{"type": "integer", "description": "Top edge on the board, in CSS pixels. Only moves a frame already on the canvas; a new frame is placed by the canvas."},
		"width":  map[string]any{"type": "integer", "minimum": 32, "maximum": 4096},
		"height": map[string]any{"type": "integer", "minimum": 32, "maximum": 16384},
		"html": map[string]any{
			"type": "string", "minLength": 1, "maxLength": maxMCPHTMLChars,
			"description": "The frame's complete HTML page with its CSS inline (no JavaScript: the canvas shows frames as static HTML and CSS). Send it only for a new page or a redesign; for fixes use canvas_edit_frame. To move or resize a frame, send just id with x, y, width or height.",
		},
	},
}

var canvasTools = []*mcp.Tool{
	{
		Name: "canvas_read", Title: "Read the canvas",
		Description: "Lists the frames on the design canvas with their ids, titles, places and sizes, and the comments the user pinned on them. " + canvasGuide,
		InputSchema: map[string]any{"type": "object", "properties": map[string]any{}},
		Annotations: &mcp.ToolAnnotations{Title: "Read the canvas", ReadOnlyHint: true, DestructiveHint: boolPtr(false), IdempotentHint: true, OpenWorldHint: boolPtr(false)},
	},
	{
		Name: "canvas_put_frames", Title: "Draw on the canvas",
		Description: "Creates frames on the design canvas, or updates existing ones by id: their page, title, place or size. " +
			"Several frames in one call land together. A new frame needs title, width, height and html. " +
			"Returns a screenshot of each page it wrote (up to 4). " + canvasGuide + " " + mcpPageRules,
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"frames": map[string]any{"type": "array", "minItems": 1, "maxItems": maxCanvasFramesPerCall, "items": canvasFrameItemSchema},
			},
			"required": []string{"frames"},
		},
		Annotations: &mcp.ToolAnnotations{Title: "Draw on the canvas", ReadOnlyHint: false, DestructiveHint: boolPtr(false), IdempotentHint: false, OpenWorldHint: boolPtr(false)},
	},
	{
		Name: "canvas_edit_frame", Title: "Edit a canvas frame",
		Description: "Changes part of one frame's page with find-and-replace edits, applied in order, and returns a screenshot of the result. " +
			"Each find must match the page's source exactly and only once (set all to change every match). " +
			"Use it for fixes and tweaks instead of resending the whole page with canvas_put_frames.",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"id": map[string]any{"type": "string", "description": "The frame's id."},
				"edits": map[string]any{
					"type": "array", "minItems": 1, "maxItems": 50,
					"items": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"find":    map[string]any{"type": "string", "minLength": 1, "description": "Exact text in the page to change, with enough around it to be unique."},
							"replace": map[string]any{"type": "string", "description": "What to put in its place."},
							"all":     map[string]any{"type": "boolean", "description": "Change every match instead of requiring exactly one."},
						},
						"required": []string{"find", "replace"},
					},
				},
			},
			"required": []string{"id", "edits"},
		},
		Annotations: &mcp.ToolAnnotations{Title: "Edit a canvas frame", ReadOnlyHint: false, DestructiveHint: boolPtr(false), IdempotentHint: false, OpenWorldHint: boolPtr(false)},
	},
	{
		Name: "canvas_delete_frames", Title: "Delete canvas frames",
		Description: "Removes frames from the design canvas by id.",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"ids": map[string]any{"type": "array", "minItems": 1, "items": map[string]any{"type": "string"}},
			},
			"required": []string{"ids"},
		},
		Annotations: &mcp.ToolAnnotations{Title: "Delete canvas frames", ReadOnlyHint: false, DestructiveHint: boolPtr(true), IdempotentHint: true, OpenWorldHint: boolPtr(false)},
	},
	{
		Name: "canvas_screenshot", Title: "Screenshot a canvas frame",
		Description: "Renders one frame at its own width in the Orchestrator desktop app and returns a PNG screenshot, " +
			"the page's content height, and its console messages. Look at every frame you draw and fix what is off: spacing, " +
			"alignment, contrast, text that overflows or wraps badly, content taller than the frame. It only works while the desktop app is running.",
		InputSchema: map[string]any{
			"type":       "object",
			"properties": map[string]any{"id": map[string]any{"type": "string", "description": "The frame's id."}},
			"required":   []string{"id"},
		},
		Annotations: &mcp.ToolAnnotations{Title: "Screenshot a canvas frame", ReadOnlyHint: true, DestructiveHint: boolPtr(false), IdempotentHint: true, OpenWorldHint: boolPtr(true)},
	},
	{
		Name: "canvas_resolve_comments", Title: "Resolve canvas comments",
		Description: "Resolves comments the user pinned on the design canvas, by id, once you have acted on them. Resolved comments disappear from the canvas.",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"ids": map[string]any{"type": "array", "minItems": 1, "items": map[string]any{"type": "string"}},
			},
			"required": []string{"ids"},
		},
		Annotations: &mcp.ToolAnnotations{Title: "Resolve canvas comments", ReadOnlyHint: false, DestructiveHint: boolPtr(false), IdempotentHint: true, OpenWorldHint: boolPtr(false)},
	},
	{
		Name: "canvas_export", Title: "Keep frames as artifacts",
		Description: "Keeps frames as session artifacts, one HTML file per frame named after its title, and lists them in the user's Artifacts tab. " +
			"Use it when the user wants to keep, share or hand off a design. Exporting an unchanged frame again adds nothing.",
		InputSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"ids": map[string]any{"type": "array", "minItems": 1, "items": map[string]any{"type": "string"}},
			},
			"required": []string{"ids"},
		},
		Annotations: &mcp.ToolAnnotations{Title: "Keep frames as artifacts", ReadOnlyHint: false, DestructiveHint: boolPtr(false), IdempotentHint: true, OpenWorldHint: boolPtr(false)},
	},
}

// canvasOffered reports whether this session's tool server offers the canvas
// tools: the design canvas (Developer mode) was on as the session started.
func canvasOffered() bool { return os.Getenv(config.EnvCanvas) == "1" }

var canvasHandlers = map[string]func(*server, context.Context, json.RawMessage) *mcp.CallToolResult{
	"canvas_read": func(s *server, ctx context.Context, _ json.RawMessage) *mcp.CallToolResult {
		return s.callCanvasRead(ctx)
	},
	"canvas_put_frames":       (*server).callCanvasPutFrames,
	"canvas_edit_frame":       (*server).callCanvasEditFrame,
	"canvas_delete_frames":    (*server).callCanvasDeleteFrames,
	"canvas_screenshot":       (*server).callCanvasScreenshot,
	"canvas_resolve_comments": (*server).callCanvasResolveComments,
	"canvas_export":           (*server).callCanvasExport,
}

// addCanvasTools lists the canvas tools when the canvas is on.
func (s *server) addCanvasTools() {
	if !canvasOffered() {
		return
	}
	for _, tool := range canvasTools {
		call := canvasHandlers[tool.Name]
		s.mcp.AddTool(tool, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			return call(s, ctx, req.Params.Arguments), nil
		})
	}
}

func isCanvasTool(name string) bool {
	_, ok := canvasHandlers[name]
	return ok
}
