package computeruse

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/coder/websocket"
)

// Freefall local protocol adapter (Variant C).
// Speaks Freefall's local loopback WebSocket protocol (ws://127.0.0.1:8765/v1/session),
// keeping it strictly loopback-only and translating events to AO's Command contract.
// Freefall is MIT-licensed (Copyright (c) Walid Boulanouar).

const (
	freefallTimeout       = 30 * time.Second
	freefallMediaKindJPEG = byte(1)
)

type freefallEnvelope struct {
	Type    string         `json:"type"`
	ID      string         `json:"id,omitempty"`
	Session string         `json:"session,omitempty"`
	TS      float64        `json:"ts,omitempty"`
	Data    map[string]any `json:"data,omitempty"`
}

func planWithFreefall(ctx context.Context, wsURL string, req VisionRequest) (Command, VisionResponse, error) {
	if err := validateLoopbackWSURL(wsURL); err != nil {
		return Command{}, VisionResponse{}, err
	}
	ctx, cancel := context.WithTimeout(ctx, freefallTimeout)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: &http.Client{CheckRedirect: refusePlannerRedirect}})
	if err != nil {
		return Command{}, VisionResponse{}, fmt.Errorf("freefall connect: %w", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	platform := req.Platform
	if platform == "darwin" || platform == "" {
		platform = "macos"
	}
	createMsg := freefallEnvelope{
		Type: "session.create",
		TS:   float64(time.Now().UnixMilli()) / 1000.0,
		Data: map[string]any{
			"mode":     "dry-run",
			"platform": platform,
		},
	}
	if err := writeFreefallJSON(ctx, conn, createMsg); err != nil {
		return Command{}, VisionResponse{}, err
	}

	imgBytes, _ := compressImageForVision(req.ImageBytes, req.MimeType)
	if len(imgBytes) > 0 {
		frame := make([]byte, 13+len(imgBytes))
		frame[0] = freefallMediaKindJPEG
		binary.BigEndian.PutUint32(frame[1:5], uint32(max(0, req.Window.Geometry.Width)))
		binary.BigEndian.PutUint32(frame[5:9], uint32(max(0, req.Window.Geometry.Height)))
		binary.BigEndian.PutUint32(frame[9:13], 1)
		copy(frame[13:], imgBytes)
		if err := conn.Write(ctx, websocket.MessageBinary, frame); err != nil {
			return Command{}, VisionResponse{}, fmt.Errorf("freefall send frame: %w", err)
		}
	}

	promptMsg := freefallEnvelope{
		Type: "user.message",
		TS:   float64(time.Now().UnixMilli()) / 1000.0,
		Data: map[string]any{"text": req.Goal},
	}
	if err := writeFreefallJSON(ctx, conn, promptMsg); err != nil {
		return Command{}, VisionResponse{}, err
	}

	parser := NewStreamingCommandParser(req.Window.Geometry)
	var out VisionResponse
	out.Model = "freefall-local"

	for {
		msgType, raw, err := conn.Read(ctx)
		if err != nil {
			return Command{}, out, fmt.Errorf("freefall read: %w", err)
		}
		if msgType != websocket.MessageText {
			continue
		}
		var env freefallEnvelope
		if json.Unmarshal(raw, &env) != nil {
			continue
		}
		switch env.Type {
		case "computer.input", "command.dispatch":
			if out.FirstTokenAt.IsZero() {
				out.FirstTokenAt = time.Now()
			}
			line, _ := env.Data["line"].(string)
			if line == "" {
				line, _ = env.Data["command"].(string)
			}
			if line != "" {
				cmd, err := ParseCommandLine(line)
				if err != nil {
					return Command{}, out, err
				}
				if err := ValidateCommand(&cmd, req.Window.Geometry); err != nil {
					return Command{}, out, err
				}
				cmd.Source = string(PlannerFreefall)
				out.DoneAt = time.Now()
				return cmd, out, nil
			}
		case "assistant.delta", "brain.delta":
			delta, _ := env.Data["text"].(string)
			if delta == "" {
				delta, _ = env.Data["delta"].(string)
			}
			if delta != "" {
				if out.FirstTokenAt.IsZero() {
					out.FirstTokenAt = time.Now()
				}
				if cmd, ok, _ := parser.Push(delta); ok {
					cmd.Source = string(PlannerFreefall)
					out.DoneAt = time.Now()
					return cmd, out, nil
				}
			}
		case "assistant.done", "turn.done":
			if cmd, err := parser.Finalize(); err == nil {
				cmd.Source = string(PlannerFreefall)
				out.DoneAt = time.Now()
				return cmd, out, nil
			}
			text, _ := env.Data["text"].(string)
			out.DoneAt = time.Now()
			return Command{Action: "done", Message: strings.TrimSpace(text), Source: string(PlannerFreefall)}, out, nil
		case "error":
			msg, _ := env.Data["message"].(string)
			if msg == "" {
				msg = "freefall planner error"
			}
			return Command{}, out, fmt.Errorf("freefall: %s", msg)
		}
	}
}

func writeFreefallJSON(ctx context.Context, conn *websocket.Conn, msg freefallEnvelope) error {
	raw, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	return conn.Write(ctx, websocket.MessageText, raw)
}
