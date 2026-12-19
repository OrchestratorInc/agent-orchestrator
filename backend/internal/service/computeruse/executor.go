package computeruse

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"os"
	"strconv"
	"strings"
	"time"
)

type WindowInfo struct {
	PID      int            `json:"pid"`
	WindowID int64          `json:"windowId"`
	App      string         `json:"app"`
	Title    string         `json:"title"`
	Geometry WindowGeometry `json:"geometry"`
}

type CapturedWindow struct {
	Window         WindowBinding
	ImageBytes     []byte
	MimeType       string
	ScreenshotPath string
	TreeSummary    string
	RenderWarning  string
	CaptureMS      int64
}

type ExecutionOutcome struct {
	OK             bool
	Summary        string
	Error          string
	ScreenshotPath string
	Images         []Image
	DispatchMS     int64
	VerifyMS       int64
}

// DeviceExecutor abstracts local capture and input execution on the device so
// Cua Driver works out of the box and native OS clients can plug in behind it.
type DeviceExecutor interface {
	ListWindows(ctx context.Context, sessionID, target string) ([]WindowInfo, error)
	LaunchApp(ctx context.Context, sessionID, target, app string) error
	CaptureWindow(ctx context.Context, sessionID, target string, win WindowBinding) (CapturedWindow, error)
	ExecuteCommand(ctx context.Context, sessionID, target string, win WindowBinding, cmd Command, dryRun bool) (ExecutionOutcome, error)
}

type cuaDeviceExecutor struct {
	svc *Service
}

func (e *cuaDeviceExecutor) ListWindows(ctx context.Context, sessionID, target string) ([]WindowInfo, error) {
	res, err := e.svc.callDriverTool(ctx, CallRequest{
		Tool:      "list_windows",
		SessionID: sessionID,
		Target:    target,
	})
	if err != nil {
		return nil, err
	}
	return parseWindowList(res.Result), nil
}

func (e *cuaDeviceExecutor) LaunchApp(ctx context.Context, sessionID, target, app string) error {
	_, err := e.svc.callDriverTool(ctx, CallRequest{
		Tool:      "launch_app",
		Arguments: map[string]any{"name": app},
		SessionID: sessionID,
		Target:    target,
	})
	return err
}

func (e *cuaDeviceExecutor) CaptureWindow(ctx context.Context, sessionID, target string, win WindowBinding) (CapturedWindow, error) {
	start := time.Now()
	res, err := e.svc.callDriverTool(ctx, CallRequest{
		Tool: "get_window_state",
		Arguments: map[string]any{
			"pid":          win.PID,
			"window_id":    win.WindowID,
			"max_elements": 120,
		},
		SessionID: sessionID,
		Target:    target,
	})
	if err != nil {
		return CapturedWindow{}, err
	}
	captureMS := time.Since(start).Milliseconds()

	captured := CapturedWindow{
		Window:    win,
		CaptureMS: captureMS,
	}
	if fields, ok := res.Result.(map[string]any); ok {
		captured.TreeSummary = extractTreeSummary(fields)
		captured.RenderWarning, _ = fields["render_warning"].(string)
		if w := toInt(fields["width"]); w > 0 {
			captured.Window.Geometry.Width = w
		}
		if h := toInt(fields["height"]); h > 0 {
			captured.Window.Geometry.Height = h
		}
		if app, _ := fields["app"].(string); app != "" && captured.Window.App == "" {
			captured.Window.App = app
		}
		if title, _ := fields["title"].(string); title != "" && captured.Window.Title == "" {
			captured.Window.Title = title
		}
	}
	if len(res.Images) > 0 {
		img := res.Images[len(res.Images)-1]
		captured.ScreenshotPath = img.Path
		captured.MimeType = img.MimeType
		if data, readErr := os.ReadFile(img.Path); readErr == nil {
			captured.ImageBytes = data
			if captured.Window.Geometry.Width == 0 || captured.Window.Geometry.Height == 0 {
				if cfg, _, decErr := image.DecodeConfig(strings.NewReader(string(data))); decErr == nil {
					captured.Window.Geometry.Width = cfg.Width
					captured.Window.Geometry.Height = cfg.Height
				}
			}
		}
	}
	return captured, nil
}

func (e *cuaDeviceExecutor) ExecuteCommand(ctx context.Context, sessionID, target string, win WindowBinding, cmd Command, dryRun bool) (ExecutionOutcome, error) {
	if dryRun {
		return ExecutionOutcome{
			OK:      true,
			Summary: "dry-run: " + cmd.RedactedSummary(),
		}, nil
	}
	if cmd.Action == "wait" {
		timer := time.NewTimer(time.Duration(cmd.WaitMS) * time.Millisecond)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return ExecutionOutcome{}, ctx.Err()
		case <-timer.C:
			return ExecutionOutcome{OK: true, Summary: cmd.RedactedSummary()}, nil
		}
	}
	if cmd.Action == "open" {
		start := time.Now()
		err := e.LaunchApp(ctx, sessionID, target, cmd.App)
		if err != nil {
			return ExecutionOutcome{OK: false, Error: err.Error(), DispatchMS: time.Since(start).Milliseconds()}, err
		}
		return ExecutionOutcome{OK: true, Summary: cmd.RedactedSummary(), DispatchMS: time.Since(start).Milliseconds()}, nil
	}

	tool, args, err := mapCommandToDriverCall(win, cmd)
	if err != nil {
		return ExecutionOutcome{OK: false, Error: err.Error()}, err
	}

	start := time.Now()
	res, err := e.svc.callDriverTool(ctx, CallRequest{
		Tool:      tool,
		Arguments: args,
		SessionID: sessionID,
		Target:    target,
	})
	elapsed := time.Since(start).Milliseconds()
	if err != nil {
		return ExecutionOutcome{
			OK:         false,
			Error:      err.Error(),
			Images:     res.Images,
			DispatchMS: elapsed,
		}, err
	}
	outcome := ExecutionOutcome{
		OK:         true,
		Summary:    cmd.RedactedSummary(),
		Images:     res.Images,
		DispatchMS: elapsed,
	}
	if len(res.Images) > 0 {
		outcome.ScreenshotPath = res.Images[len(res.Images)-1].Path
	}
	return outcome, nil
}

func mapCommandToDriverCall(win WindowBinding, cmd Command) (string, map[string]any, error) {
	baseWindow := func() map[string]any {
		return map[string]any{"pid": win.PID, "window_id": win.WindowID}
	}
	switch cmd.Action {
	case "click", "double_click", "right_click":
		args := baseWindow()
		if cmd.ElementToken != "" {
			args["element_token"] = cmd.ElementToken
		} else {
			args["x"] = *cmd.X
			args["y"] = *cmd.Y
		}
		if cmd.Action == "double_click" {
			args["count"] = 2
		}
		if cmd.Action == "right_click" {
			args["button"] = "right"
		}
		return "click", args, nil
	case "type":
		args := baseWindow()
		args["text"] = cmd.Text
		if cmd.ElementToken != "" {
			args["element_token"] = cmd.ElementToken
		} else if cmd.X != nil && cmd.Y != nil {
			args["x"] = *cmd.X
			args["y"] = *cmd.Y
		} else if win.Geometry.Width > 0 && win.Geometry.Height > 0 {
			args["x"] = win.Geometry.Width / 2
			args["y"] = win.Geometry.Height / 2
		}
		return "type_text", args, nil
	case "press":
		if len(cmd.Keys) == 1 {
			args := baseWindow()
			args["key"] = cmd.Keys[0]
			return "press_key", args, nil
		}
		return "run_steps", map[string]any{
			"pid":       win.PID,
			"window_id": win.WindowID,
			"steps": []any{
				map[string]any{
					"tool": "hotkey",
					"args": map[string]any{"pid": win.PID, "window_id": win.WindowID, "keys": cmd.Keys},
				},
			},
		}, nil
	case "scroll":
		stepArgs := baseWindow()
		if cmd.X != nil && cmd.Y != nil {
			stepArgs["x"] = *cmd.X
			stepArgs["y"] = *cmd.Y
		}
		direction := "down"
		amount := cmd.DY
		if amount < 0 {
			direction = "up"
			amount = -amount
		} else if amount == 0 && cmd.DX != 0 {
			if cmd.DX < 0 {
				direction = "left"
				amount = -cmd.DX
			} else {
				direction = "right"
				amount = cmd.DX
			}
		}
		notches := max(1, amount/120)
		stepArgs["direction"] = direction
		stepArgs["amount"] = notches
		return "run_steps", map[string]any{
			"pid":       win.PID,
			"window_id": win.WindowID,
			"steps": []any{
				map[string]any{"tool": "scroll", "args": stepArgs},
			},
		}, nil
	case "drag":
		return "run_steps", map[string]any{
			"pid":       win.PID,
			"window_id": win.WindowID,
			"steps": []any{
				map[string]any{
					"tool": "drag",
					"args": map[string]any{
						"pid":       win.PID,
						"window_id": win.WindowID,
						"from_x":    *cmd.X,
						"from_y":    *cmd.Y,
						"to_x":      *cmd.ToX,
						"to_y":      *cmd.ToY,
					},
				},
			},
		}, nil
	default:
		return "", nil, fmt.Errorf("cannot execute command action %q on driver", cmd.Action)
	}
}

func parseWindowList(result any) []WindowInfo {
	var rawList []any
	switch v := result.(type) {
	case map[string]any:
		if w, ok := v["windows"].([]any); ok {
			rawList = w
		}
	case []any:
		rawList = v
	}
	windows := make([]WindowInfo, 0, len(rawList))
	for _, item := range rawList {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		info := WindowInfo{
			PID:      toInt(m["pid"]),
			WindowID: toInt64(m["window_id"]),
			App:      firstString(m, "app", "app_name", "owner_name", "name"),
			Title:    firstString(m, "title", "window_title"),
			Geometry: WindowGeometry{
				X:      toInt(m["x"]),
				Y:      toInt(m["y"]),
				Width:  toInt(m["width"]),
				Height: toInt(m["height"]),
			},
		}
		if bounds, ok := m["bounds"].(map[string]any); ok {
			if info.Geometry.Width == 0 {
				info.Geometry.Width = toInt(bounds["width"])
			}
			if info.Geometry.Height == 0 {
				info.Geometry.Height = toInt(bounds["height"])
			}
			if info.Geometry.X == 0 {
				info.Geometry.X = toInt(bounds["x"])
			}
			if info.Geometry.Y == 0 {
				info.Geometry.Y = toInt(bounds["y"])
			}
		}
		if info.PID > 0 && info.WindowID > 0 {
			windows = append(windows, info)
		}
	}
	return windows
}

func extractTreeSummary(fields map[string]any) string {
	for _, key := range []string{"tree_markdown", "tree_diff", "tree"} {
		if s, ok := fields[key].(string); ok && strings.TrimSpace(s) != "" {
			return s
		}
	}
	if elements, ok := fields["elements"].([]any); ok && len(elements) > 0 {
		encoded, err := json.Marshal(elements)
		if err == nil {
			return string(encoded)
		}
	}
	return ""
}

func firstString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func toInt(v any) int {
	return int(toInt64(v))
}

func toInt64(v any) int64 {
	switch n := v.(type) {
	case int:
		return int64(n)
	case int64:
		return n
	case float64:
		return int64(n)
	case json.Number:
		i, _ := n.Int64()
		return i
	case string:
		i, _ := strconv.ParseInt(strings.TrimSpace(n), 10, 64)
		return i
	}
	return 0
}
