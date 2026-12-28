package computeruse

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const wsReadLimit = 8 << 20

type wsMessage struct {
	Type string          `json:"type"`
	Data json.RawMessage `json:"data,omitempty"`
}

type wsConnectData struct {
	SessionID   string        `json:"sessionId,omitempty"`
	AOSessionID string        `json:"aoSessionId,omitempty"`
	Goal        string        `json:"goal,omitempty"`
	Window      WindowBinding `json:"window"`
	Platform    string        `json:"platform,omitempty"`
}

type wsObserveData struct {
	Revision    int64         `json:"revision"`
	Goal        string        `json:"goal,omitempty"`
	Window      WindowBinding `json:"window"`
	ImageBase64 string        `json:"imageBase64,omitempty"`
	MimeType    string        `json:"mimeType,omitempty"`
	TreeSummary string        `json:"treeSummary,omitempty"`
	CursorOnly  bool          `json:"cursorOnly,omitempty"`
	Pointer     *[2]int       `json:"pointer,omitempty"`
	CaptureMS   int64         `json:"captureMs,omitempty"`
}

type wsAckData struct {
	CommandID string `json:"commandId"`
	Revision  int64  `json:"revision"`
	OK        bool   `json:"ok"`
	Error     string `json:"error,omitempty"`
	VerifyMS  int64  `json:"verifyMs,omitempty"`
}

type wsStopData struct {
	Reason string `json:"reason,omitempty"`
}

// ServeWebSocket upgrades a loopback client connection for the 6-stage
// computer-use session contract (Connect -> Observe -> Decide -> Parse ->
// Execute -> Verify). On disconnect, all pending and active work is cancelled
// immediately and unacknowledged commands are never replayed.
func (s *Service) ServeWebSocket(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(wsReadLimit)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "") }()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	var writeMu sync.Mutex
	sendEvent := func(eventType string, data any) error {
		encoded, err := json.Marshal(map[string]any{"type": eventType, "data": data})
		if err != nil {
			return err
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		writeCtx, writeCancel := context.WithTimeout(ctx, 10*time.Second)
		defer writeCancel()
		return conn.Write(writeCtx, websocket.MessageText, encoded)
	}

	var (
		gs      *GatewaySession
		history []ActionHistoryItem
		histMu  sync.Mutex
		wg      sync.WaitGroup
	)
	defer func() {
		if gs != nil {
			gs.Stop("client_disconnected")
			s.gateway.Remove(gs.sessionID)
		}
		cancel()
		wg.Wait()
	}()

	processFrame := func(gs *GatewaySession, obs FrameObservation) {
		defer wg.Done()
		current := obs
		for {
			if !s.computerUseEnabled(ctx) {
				gs.Stop("computer_use_disabled")
				_ = sendEvent("error", map[string]any{"code": "COMPUTER_USE_DISABLED", "message": errDisabled.Message})
				return
			}
			s.mu.Lock()
			cfg := s.engineCfg
			s.mu.Unlock()

			stepCtx, stepCancel := context.WithCancel(ctx)
			gs.SetActiveCancel(stepCancel)
			histMu.Lock()
			histCopy := append([]ActionHistoryItem(nil), history...)
			histMu.Unlock()

			cmd, metric, planErr := s.planObservation(stepCtx, cfg, current, histCopy, gs.aoSessionID, gs.LastScroll())
			stepCancel()

			fresh, nextPending := gs.FinishActive(current.Revision)
			if gs.IsStopped() {
				metric.Outcome = "stopped"
				s.metrics.record(metric)
				return
			}
			if !fresh {
				// A newer frame superseded this request: reject stale reply and run newest pending frame.
				metric.Outcome = "stale_rejected"
				metric.ErrorCategory = "superseded_by_newer_frame"
				s.metrics.record(metric)
				_ = sendEvent("frame.stale", map[string]any{"revision": current.Revision})
				if nextPending != nil {
					current = *nextPending
					continue
				}
				return
			}
			if planErr != nil {
				metric.Outcome = "provider_error"
				metric.ErrorCategory = "planner_error"
				s.metrics.record(metric)
				_ = sendEvent("error", map[string]any{"revision": current.Revision, "message": planErr.Error()})
				return
			}

			cmd.Revision = current.Revision
			cmd.PID = current.Window.PID
			cmd.WindowID = current.Window.WindowID

			if blocked, cat, reason := CheckSafety(cfg.Safety, current.Goal, cmd, current.TreeSummary); blocked {
				metric.Outcome = "safety_blocked"
				metric.ErrorCategory = cat
				s.metrics.record(metric)
				_ = sendEvent("command.blocked", map[string]any{
					"revision": current.Revision,
					"category": cat,
					"reason":   reason,
				})
				return
			}

			if ok, rejectCode := gs.ValidateDispatch(cmd); !ok {
				metric.Outcome = rejectCode
				metric.ErrorCategory = rejectCode
				s.metrics.record(metric)
				_ = sendEvent("command.rejected", map[string]any{
					"commandId": cmd.ID,
					"revision":  current.Revision,
					"reason":    rejectCode,
				})
				return
			}

			if cfg.DryRun {
				metric.Outcome = "dry_run"
			} else {
				metric.Outcome = "ok"
			}
			s.metrics.record(metric)

			_ = sendEvent("command.dispatch", map[string]any{
				"commandId":     cmd.ID,
				"revision":      cmd.Revision,
				"window":        current.Window,
				"command":       cmd,
				"dryRun":        cfg.DryRun,
				"source":        cmd.Source,
				"localShortcut": metric.LocalShortcut,
				"timings": map[string]int64{
					"captureMs":      metric.CaptureMS,
					"firstTokenMs":   metric.FirstTokenMS,
					"firstCommandMs": metric.FirstCommandMS,
					"totalMs":        metric.TotalMS,
				},
			})
			return
		}
	}

	for {
		msgType, raw, readErr := conn.Read(ctx)
		if readErr != nil {
			return
		}
		if msgType != websocket.MessageText {
			continue
		}
		var msg wsMessage
		if json.Unmarshal(raw, &msg) != nil {
			_ = sendEvent("error", map[string]any{"message": "invalid JSON envelope"})
			continue
		}

		switch msg.Type {
		case "session.connect":
			var data wsConnectData
			if err := json.Unmarshal(msg.Data, &data); err != nil {
				_ = sendEvent("error", map[string]any{"message": "invalid session.connect payload"})
				continue
			}
			if !s.computerUseEnabled(ctx) {
				_ = sendEvent("error", map[string]any{"code": "COMPUTER_USE_DISABLED", "message": errDisabled.Message})
				return
			}
			sessionID := strings.TrimSpace(data.SessionID)
			if sessionID == "" {
				sessionID = newRunID()
			}
			if gs != nil {
				gs.Stop("reconnected")
				s.gateway.Remove(gs.sessionID)
			}
			gs = newGatewaySession(sessionID, data.AOSessionID, data.Goal, data.Window)
			s.gateway.Register(gs)
			_ = sendEvent("session.ready", map[string]any{
				"sessionId": sessionID,
				"revision":  0,
				"window":    data.Window,
			})

		case "observe.frame":
			if gs == nil {
				_ = sendEvent("error", map[string]any{"message": "send session.connect before observe.frame"})
				continue
			}
			var data wsObserveData
			if err := json.Unmarshal(msg.Data, &data); err != nil {
				_ = sendEvent("error", map[string]any{"message": "invalid observe.frame payload"})
				continue
			}
			var imgBytes []byte
			if data.ImageBase64 != "" {
				decoded, decErr := base64.StdEncoding.DecodeString(strings.TrimSpace(data.ImageBase64))
				if decErr != nil {
					_ = sendEvent("error", map[string]any{"message": "invalid base64 image"})
					continue
				}
				imgBytes = decoded
			}
			obs := FrameObservation{
				Revision:    data.Revision,
				Window:      data.Window,
				ImageBytes:  imgBytes,
				MimeType:    data.MimeType,
				TreeSummary: data.TreeSummary,
				Goal:        data.Goal,
				CursorOnly:  data.CursorOnly,
				Pointer:     data.Pointer,
				CapturedAt:  time.Now(),
				CaptureMS:   data.CaptureMS,
			}
			if obs.Goal == "" {
				obs.Goal = gs.Snapshot().Goal
			}
			startNow, accepted, skipReason := gs.SubmitObservation(obs)
			if !accepted {
				if skipReason == "stale_revision" {
					s.metrics.record(RequestMetric{
						RequestID:     newCommandID(),
						SessionID:     gs.aoSessionID,
						Outcome:       "stale_rejected",
						ErrorCategory: skipReason,
					})
				}
				_ = sendEvent("frame.skipped", map[string]any{"revision": obs.Revision, "reason": skipReason})
				continue
			}
			if startNow {
				wg.Add(1)
				go processFrame(gs, obs)
			} else {
				_ = sendEvent("frame.queued", map[string]any{"revision": obs.Revision})
			}

		case "command.ack":
			if gs == nil {
				continue
			}
			var data wsAckData
			if json.Unmarshal(msg.Data, &data) != nil {
				continue
			}
			accepted := gs.AckCommand(data.CommandID, data.Revision)
			if accepted {
				histMu.Lock()
				history = append(history, ActionHistoryItem{
					Step:    len(history) + 1,
					Summary: data.CommandID,
					OK:      data.OK,
					Error:   data.Error,
				})
				histMu.Unlock()
			}
			_ = sendEvent("command.ack.ok", map[string]any{
				"commandId": data.CommandID,
				"revision":  data.Revision,
				"accepted":  accepted,
			})

		case "session.stop":
			var data wsStopData
			_ = json.Unmarshal(msg.Data, &data)
			reason := strings.TrimSpace(data.Reason)
			if reason == "" {
				reason = "emergency_stop"
			}
			if gs != nil {
				gs.Stop(reason)
			}
			_ = sendEvent("session.stopped", map[string]any{"reason": reason})

		default:
			_ = sendEvent("error", map[string]any{"message": "unknown event type: " + msg.Type})
		}
	}
}
