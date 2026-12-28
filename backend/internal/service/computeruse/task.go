package computeruse

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

type TaskRequest struct {
	Goal        string `json:"goal" description:"Natural-language goal for AO's local computer-use layer to perform on the bound window."`
	PID         int    `json:"pid,omitempty" description:"Process ID of the target window."`
	WindowID    int64  `json:"windowId,omitempty" description:"Window ID of the target window."`
	App         string `json:"app,omitempty" description:"Application name to match or launch when pid/windowId are omitted."`
	WindowTitle string `json:"windowTitle,omitempty" description:"Optional window title substring to pick the right window."`
	MaxSteps    int    `json:"maxSteps,omitempty" description:"Override the maximum Observe-Decide-Execute-Verify steps (1..50)."`
	DryRun      *bool  `json:"dryRun,omitempty" description:"Plan and validate commands without sending input."`
	SessionID   string `json:"sessionId,omitempty" description:"AO session ID owning this task."`
	Target      string `json:"target,omitempty" description:"Computer target bound to the calling session (local or remote host ID)."`
}

type TaskStepReport struct {
	Step           int         `json:"step"`
	Revision       int64       `json:"revision"`
	CommandID      string      `json:"commandId"`
	Action         string      `json:"action"`
	Summary        string      `json:"summary"`
	Source         string      `json:"source"`
	Variant        PlannerMode `json:"variant"`
	LocalShortcut  bool        `json:"localShortcut"`
	OK             bool        `json:"ok"`
	Error          string      `json:"error,omitempty"`
	CaptureMS      int64       `json:"captureMs"`
	FirstTokenMS   int64       `json:"firstTokenMs"`
	FirstCommandMS int64       `json:"firstCommandMs"`
	DispatchMS     int64       `json:"dispatchMs"`
	TotalMS        int64       `json:"totalMs"`
	InputTokens    int         `json:"inputTokens"`
	OutputTokens   int         `json:"outputTokens"`
}

type TaskResult struct {
	RunID        string           `json:"runId"`
	Status       string           `json:"status" enum:"completed,refused,stopped,safety_blocked,dry_run,max_steps,failed"`
	Summary      string           `json:"summary"`
	Window       WindowBinding    `json:"window"`
	PlannerMode  PlannerMode      `json:"plannerMode"`
	Provider     string           `json:"provider,omitempty"`
	Model        string           `json:"model,omitempty"`
	Steps        []TaskStepReport `json:"steps"`
	Images       []Image          `json:"images"`
	TotalMS      int64            `json:"totalMs"`
	InputTokens  int              `json:"inputTokens"`
	OutputTokens int              `json:"outputTokens"`
	Notice       string           `json:"notice,omitempty"`
}

type StopSessionResponse struct {
	SessionID    string `json:"sessionId"`
	StoppedCount int    `json:"stoppedCount"`
}

func newRunID() string {
	buf := make([]byte, 6)
	_, _ = rand.Read(buf)
	return "cu_" + hex.EncodeToString(buf)
}

func (s *Service) deviceExecutor() DeviceExecutor {
	s.mu.Lock()
	override := s.executorOverride
	s.mu.Unlock()
	if override != nil {
		return override
	}
	return &cuaDeviceExecutor{svc: s}
}

func (s *Service) ActiveSessions(_ context.Context) ([]SessionSnapshot, error) {
	return s.gateway.List(), nil
}

func (s *Service) StopSession(_ context.Context, sessionID, reason string) (StopSessionResponse, error) {
	id := strings.TrimSpace(sessionID)
	if id == "" {
		return StopSessionResponse{}, apierr.Invalid("COMPUTER_USE_INVALID_SESSION", "sessionId is required", nil)
	}
	if reason == "" {
		reason = "emergency_stop"
	}
	stopped := s.gateway.StopSession(id, reason)
	return StopSessionResponse{SessionID: id, StoppedCount: stopped}, nil
}

// RunTask executes a goal-driven computer-use task through AO's local-first
// Observe -> Decide -> Parse -> Execute -> Verify loop.
func (s *Service) RunTask(ctx context.Context, req TaskRequest) (TaskResult, error) {
	goal := strings.TrimSpace(req.Goal)
	if goal == "" {
		return TaskResult{}, apierr.Invalid("COMPUTER_USE_GOAL_REQUIRED", "goal is required", nil)
	}
	if !s.computerUseEnabled(ctx) {
		return TaskResult{}, errDisabled
	}

	s.mu.Lock()
	cfg := s.engineCfg
	s.mu.Unlock()

	dryRun := cfg.DryRun || (req.DryRun != nil && *req.DryRun)
	maxSteps := cfg.MaxSteps
	if req.MaxSteps > 0 {
		maxSteps = min(req.MaxSteps, maxAllowedSteps)
	}

	exec := s.deviceExecutor()
	runID := newRunID()
	taskStart := time.Now()

	// Fast path: an "open <app>" local shortcut needs no existing window first.
	if cfg.LocalShortcuts {
		if cmd, ok := MatchLocalShortcut(goal, WindowGeometry{}, nil, nil, time.Now(), s.goos); ok && cmd.Action == "open" {
			return s.runSingleShortcutTask(ctx, runID, req, cfg, exec, WindowBinding{App: cmd.App}, cmd, dryRun, taskStart)
		}
	}

	win, err := resolveTargetWindow(ctx, exec, req, dryRun)
	if err != nil {
		return TaskResult{}, err
	}

	gs := newGatewaySession(runID, req.SessionID, goal, win)
	s.gateway.Register(gs)
	defer s.gateway.Remove(runID)

	result := TaskResult{
		RunID:       runID,
		Window:      win,
		PlannerMode: cfg.PlannerMode,
		Provider:    string(cfg.Provider),
		Model:       cfg.Model,
		Steps:       []TaskStepReport{},
		Images:      []Image{},
	}

	// Fast path: non-open local instant shortcut bound to the resolved window.
	if cfg.LocalShortcuts {
		if cmd, ok := MatchLocalShortcut(goal, win.Geometry, nil, gs.LastScroll(), time.Now(), s.goos); ok {
			cmd.Revision = 1
			cmd.PID = win.PID
			cmd.WindowID = win.WindowID
			if err := ValidateCommand(&cmd, win.Geometry); err == nil {
				if blocked, cat, reason := CheckSafety(cfg.Safety, goal, cmd, ""); blocked {
					s.metrics.record(RequestMetric{
						RequestID:     newCommandID(),
						SessionID:     req.SessionID,
						Variant:       cfg.PlannerMode,
						LocalShortcut: true,
						Action:        cmd.Action,
						TotalMS:       time.Since(taskStart).Milliseconds(),
						Outcome:       "safety_blocked",
						ErrorCategory: cat,
					})
					result.Status = "safety_blocked"
					result.Summary = reason
					result.TotalMS = time.Since(taskStart).Milliseconds()
					return result, nil
				}
				return s.runSingleShortcutTask(ctx, runID, req, cfg, exec, win, cmd, dryRun, taskStart)
			}
		}
	}

	history := make([]ActionHistoryItem, 0, maxSteps)
	var latestImages []Image

	for step := 1; step <= maxSteps; step++ {
		if gs.IsStopped() {
			result.Status = "stopped"
			result.Summary = "Stopped by emergency stop."
			break
		}
		if ctx.Err() != nil {
			gs.Stop("cancelled")
			result.Status = "stopped"
			result.Summary = "Cancelled before next step."
			break
		}

		// Stage 2: Observe bound window.
		captured, capErr := exec.CaptureWindow(ctx, req.SessionID, req.Target, win)
		if capErr != nil {
			result.Status = "failed"
			result.Summary = fmt.Sprintf("Failed to observe bound window: %v", capErr)
			result.TotalMS = time.Since(taskStart).Milliseconds()
			return result, capErr
		}
		win = captured.Window
		result.Window = win
		if captured.ScreenshotPath != "" {
			latestImages = []Image{{Path: captured.ScreenshotPath, MimeType: captured.MimeType}}
		}
		if captured.RenderWarning != "" && len(captured.ImageBytes) == 0 {
			result.Status = "refused"
			result.Summary = captured.RenderWarning
			break
		}

		rev := int64(step)
		obs := FrameObservation{
			Revision:    rev,
			Window:      win,
			ImageBytes:  captured.ImageBytes,
			MimeType:    captured.MimeType,
			TreeSummary: captured.TreeSummary,
			Goal:        goal,
			CapturedAt:  time.Now(),
			CaptureMS:   captured.CaptureMS,
		}
		gs.mu.Lock()
		gs.latestRevision = rev
		gs.window = win
		gs.mu.Unlock()

		// Stage 3 & 4: Decide + Parse via configured planner.
		stepCtx, stepCancel := context.WithCancel(ctx)
		gs.SetActiveCancel(stepCancel)
		cmd, metric, planErr := s.planObservation(stepCtx, cfg, obs, history, req.SessionID, gs.LastScroll())
		stepCancel()
		gs.SetActiveCancel(nil)

		if gs.IsStopped() {
			metric.Outcome = "stopped"
			s.metrics.record(metric)
			result.Status = "stopped"
			result.Summary = "Stopped by emergency stop."
			break
		}
		if planErr != nil {
			metric.Outcome = "provider_error"
			metric.ErrorCategory = "planner_error"
			s.metrics.record(metric)
			result.Status = "failed"
			result.Summary = planErr.Error()
			result.TotalMS = time.Since(taskStart).Milliseconds()
			return result, apierr.Unavailable("COMPUTER_USE_PLANNER_FAILED", planErr.Error())
		}

		cmd.Revision = rev
		cmd.PID = win.PID
		cmd.WindowID = win.WindowID

		result.InputTokens += metric.InputTokens
		result.OutputTokens += metric.OutputTokens
		if metric.Model != "" {
			result.Model = metric.Model
		}

		if cmd.Action == "done" {
			metric.Outcome = "ok"
			s.metrics.record(metric)
			result.Steps = append(result.Steps, TaskStepReport{
				Step:           step,
				Revision:       rev,
				CommandID:      cmd.ID,
				Action:         cmd.Action,
				Summary:        cmd.RedactedSummary(),
				Source:         cmd.Source,
				Variant:        cfg.PlannerMode,
				OK:             true,
				CaptureMS:      metric.CaptureMS,
				FirstTokenMS:   metric.FirstTokenMS,
				FirstCommandMS: metric.FirstCommandMS,
				TotalMS:        metric.TotalMS,
				InputTokens:    metric.InputTokens,
				OutputTokens:   metric.OutputTokens,
			})
			result.Status = "completed"
			result.Summary = cmd.Message
			if result.Summary == "" {
				result.Summary = "Goal completed."
			}
			break
		}

		if cmd.Action == "refuse" {
			metric.Outcome = "safety_blocked"
			metric.ErrorCategory = "model_refusal"
			s.metrics.record(metric)
			result.Steps = append(result.Steps, TaskStepReport{
				Step:      step,
				Revision:  rev,
				CommandID: cmd.ID,
				Action:    cmd.Action,
				Summary:   cmd.RedactedSummary(),
				Source:    cmd.Source,
				Variant:   cfg.PlannerMode,
				OK:        false,
				Error:     cmd.Message,
				TotalMS:   metric.TotalMS,
			})
			result.Status = "refused"
			result.Summary = cmd.Message
			if result.Summary == "" {
				result.Summary = "Planner refused action."
			}
			break
		}

		// Stage 5: Safety stop-condition + revision/duplicate/window gate + Execute.
		if blocked, cat, reason := CheckSafety(cfg.Safety, goal, cmd, captured.TreeSummary); blocked {
			metric.Outcome = "safety_blocked"
			metric.ErrorCategory = cat
			s.metrics.record(metric)
			result.Steps = append(result.Steps, TaskStepReport{
				Step:      step,
				Revision:  rev,
				CommandID: cmd.ID,
				Action:    cmd.Action,
				Summary:   cmd.RedactedSummary(),
				Source:    cmd.Source,
				Variant:   cfg.PlannerMode,
				OK:        false,
				Error:     reason,
				TotalMS:   metric.TotalMS,
			})
			result.Status = "safety_blocked"
			result.Summary = reason
			break
		}

		if ok, rejectCode := gs.ValidateDispatch(cmd); !ok {
			metric.Outcome = rejectCode
			metric.ErrorCategory = rejectCode
			s.metrics.record(metric)
			if rejectCode == "stopped" {
				result.Status = "stopped"
				result.Summary = "Stopped by emergency stop."
				break
			}
			continue
		}

		outcome, execErr := exec.ExecuteCommand(ctx, req.SessionID, req.Target, win, cmd, dryRun)
		gs.AckCommand(cmd.ID, rev)

		metric.DispatchMS = outcome.DispatchMS
		metric.VerifyMS = outcome.VerifyMS
		metric.TotalMS = metric.CaptureMS + metric.FirstCommandMS + outcome.DispatchMS + outcome.VerifyMS
		if dryRun {
			metric.Outcome = "dry_run"
		} else if execErr != nil {
			metric.Outcome = "exec_error"
			metric.ErrorCategory = "execution_failed"
		} else {
			metric.Outcome = "ok"
		}
		s.metrics.record(metric)

		if len(outcome.Images) > 0 {
			latestImages = outcome.Images
		}
		stepReport := TaskStepReport{
			Step:           step,
			Revision:       rev,
			CommandID:      cmd.ID,
			Action:         cmd.Action,
			Summary:        cmd.RedactedSummary(),
			Source:         cmd.Source,
			Variant:        cfg.PlannerMode,
			LocalShortcut:  metric.LocalShortcut,
			OK:             execErr == nil,
			Error:          outcome.Error,
			CaptureMS:      metric.CaptureMS,
			FirstTokenMS:   metric.FirstTokenMS,
			FirstCommandMS: metric.FirstCommandMS,
			DispatchMS:     outcome.DispatchMS,
			TotalMS:        metric.TotalMS,
			InputTokens:    metric.InputTokens,
			OutputTokens:   metric.OutputTokens,
		}
		result.Steps = append(result.Steps, stepReport)
		history = append(history, ActionHistoryItem{
			Step:    step,
			Summary: cmd.RedactedSummary(),
			OK:      execErr == nil,
			Error:   outcome.Error,
		})

		if dryRun {
			result.Status = "dry_run"
			result.Summary = "Dry-run planned: " + cmd.RedactedSummary()
			break
		}
	}

	if result.Status == "" {
		result.Status = "max_steps"
		result.Summary = fmt.Sprintf("Reached maximum step budget (%d steps).", maxSteps)
	}
	result.Images = latestImages
	result.TotalMS = time.Since(taskStart).Milliseconds()

	if scope, err := s.images.scope(req.SessionID); err == nil {
		var taskErr error
		if result.Status == "failed" || result.Status == "safety_blocked" || result.Status == "refused" {
			taskErr = fmt.Errorf("%s", result.Summary)
		}
		s.recordCall(scope, "computer_use_task", map[string]any{
			"app":       win.App,
			"pid":       win.PID,
			"window_id": win.WindowID,
			"name":      result.Summary,
		}, latestImages, taskErr)
	}
	return result, nil
}

func (s *Service) runSingleShortcutTask(
	ctx context.Context,
	runID string,
	req TaskRequest,
	cfg EngineConfig,
	exec DeviceExecutor,
	win WindowBinding,
	cmd Command,
	dryRun bool,
	taskStart time.Time,
) (TaskResult, error) {
	if cmd.ID == "" {
		cmd.ID = newCommandID()
	}
	outcome, execErr := exec.ExecuteCommand(ctx, req.SessionID, req.Target, win, cmd, dryRun)
	totalMS := time.Since(taskStart).Milliseconds()
	metric := RequestMetric{
		RequestID:     cmd.ID,
		SessionID:     req.SessionID,
		Variant:       cfg.PlannerMode,
		LocalShortcut: true,
		Action:        cmd.Action,
		DispatchMS:    outcome.DispatchMS,
		TotalMS:       totalMS,
		Outcome:       "ok",
	}
	if dryRun {
		metric.Outcome = "dry_run"
	} else if execErr != nil {
		metric.Outcome = "exec_error"
		metric.ErrorCategory = "execution_failed"
	}
	s.metrics.record(metric)

	status := "completed"
	summary := "Executed local shortcut: " + cmd.RedactedSummary()
	if dryRun {
		status = "dry_run"
		summary = "Dry-run local shortcut: " + cmd.RedactedSummary()
	} else if execErr != nil {
		status = "failed"
		summary = execErr.Error()
	}

	res := TaskResult{
		RunID:       runID,
		Status:      status,
		Summary:     summary,
		Window:      win,
		PlannerMode: cfg.PlannerMode,
		Steps: []TaskStepReport{{
			Step:          1,
			Revision:      cmd.Revision,
			CommandID:     cmd.ID,
			Action:        cmd.Action,
			Summary:       cmd.RedactedSummary(),
			Source:        "local_shortcut",
			Variant:       cfg.PlannerMode,
			LocalShortcut: true,
			OK:            execErr == nil,
			Error:         outcome.Error,
			DispatchMS:    outcome.DispatchMS,
			TotalMS:       totalMS,
		}},
		Images:  outcome.Images,
		TotalMS: totalMS,
	}
	if res.Images == nil {
		res.Images = []Image{}
	}
	if scope, err := s.images.scope(req.SessionID); err == nil {
		s.recordCall(scope, "computer_use_task", map[string]any{
			"app":       win.App,
			"pid":       win.PID,
			"window_id": win.WindowID,
			"name":      summary,
		}, res.Images, execErr)
	}
	return res, execErr
}

// planObservation runs Stage 3 (local shortcut or vision planner) and Stage 4
// (baseline JSON or streaming SSE command parsing) and returns redacted metrics.
func (s *Service) planObservation(
	ctx context.Context,
	cfg EngineConfig,
	obs FrameObservation,
	history []ActionHistoryItem,
	sessionID string,
	lastScroll *ScrollMemory,
) (Command, RequestMetric, error) {
	reqID := newCommandID()
	planStart := time.Now()
	metric := RequestMetric{
		RequestID: reqID,
		SessionID: sessionID,
		Variant:   cfg.PlannerMode,
		Provider:  string(cfg.Provider),
		Model:     cfg.Model,
		CaptureMS: obs.CaptureMS,
	}

	if cfg.LocalShortcuts && len(history) == 0 {
		if cmd, ok := MatchLocalShortcut(obs.Goal, obs.Window.Geometry, obs.Pointer, lastScroll, time.Now(), s.goos); ok {
			if err := ValidateCommand(&cmd, obs.Window.Geometry); err == nil {
				cmd.Revision = obs.Revision
				cmd.PID = obs.Window.PID
				cmd.WindowID = obs.Window.WindowID
				metric.LocalShortcut = true
				metric.Action = cmd.Action
				metric.FirstCommandMS = time.Since(planStart).Milliseconds()
				metric.TotalMS = obs.CaptureMS + metric.FirstCommandMS
				return cmd, metric, nil
			}
		}
	}

	vReq := VisionRequest{
		Goal:        obs.Goal,
		Window:      obs.Window,
		ImageBytes:  obs.ImageBytes,
		MimeType:    obs.MimeType,
		TreeSummary: obs.TreeSummary,
		History:     history,
		MaxTokens:   cfg.MaxTokens,
		Streaming:   cfg.PlannerMode == PlannerStreaming,
		Platform:    s.goos,
	}

	if cfg.PlannerMode == PlannerFreefall {
		cmd, resp, err := planWithFreefall(ctx, cfg.FreefallURL, vReq)
		if err != nil {
			return Command{}, metric, err
		}
		if !resp.FirstTokenAt.IsZero() {
			metric.FirstTokenMS = resp.FirstTokenAt.Sub(planStart).Milliseconds()
		}
		metric.Model = resp.Model
		metric.Action = cmd.Action
		metric.FirstCommandMS = time.Since(planStart).Milliseconds()
		metric.TotalMS = obs.CaptureMS + metric.FirstCommandMS
		return cmd, metric, nil
	}

	provider, err := s.newVisionProvider(cfg)
	if err != nil {
		return Command{}, metric, err
	}
	metric.Provider = provider.Name()

	if cfg.PlannerMode == PlannerStreaming {
		parser := NewStreamingCommandParser(obs.Window.Geometry)
		var parsed Command
		var found bool
		var firstCommandAt time.Time
		resp, err := provider.Plan(ctx, vReq, func(delta string) bool {
			cmd, ok, _ := parser.Push(delta)
			if ok && !found {
				parsed = cmd
				found = true
				firstCommandAt = time.Now()
				return false
			}
			return true
		})
		if err != nil && !found {
			return Command{}, metric, err
		}
		if !found {
			cmd, parseErr := parser.Finalize()
			if parseErr != nil {
				metric.Outcome = "parse_error"
				metric.ErrorCategory = "parse_error"
				return Command{}, metric, parseErr
			}
			parsed = cmd
			firstCommandAt = time.Now()
		}
		parsed.Source = string(PlannerStreaming)
		if !resp.FirstTokenAt.IsZero() {
			metric.FirstTokenMS = resp.FirstTokenAt.Sub(planStart).Milliseconds()
		}
		metric.FirstCommandMS = firstCommandAt.Sub(planStart).Milliseconds()
		metric.TotalMS = obs.CaptureMS + metric.FirstCommandMS
		metric.InputTokens = resp.InputTokens
		metric.OutputTokens = resp.OutputTokens
		if resp.Model != "" {
			metric.Model = resp.Model
		}
		metric.Action = parsed.Action
		return parsed, metric, nil
	}

	// Variant A: Baseline full-response JSON gateway.
	resp, err := provider.Plan(ctx, vReq, nil)
	if err != nil {
		return Command{}, metric, err
	}
	cmd, parseErr := ParseCommandJSON(resp.Text)
	if parseErr != nil {
		metric.Outcome = "parse_error"
		metric.ErrorCategory = "parse_error"
		return Command{}, metric, parseErr
	}
	if err := ValidateCommand(&cmd, obs.Window.Geometry); err != nil {
		metric.Outcome = "parse_error"
		metric.ErrorCategory = "validation_error"
		return Command{}, metric, err
	}
	cmd.Source = string(PlannerBaseline)
	if !resp.FirstTokenAt.IsZero() {
		metric.FirstTokenMS = resp.FirstTokenAt.Sub(planStart).Milliseconds()
	}
	metric.FirstCommandMS = time.Since(planStart).Milliseconds()
	metric.TotalMS = obs.CaptureMS + metric.FirstCommandMS
	metric.InputTokens = resp.InputTokens
	metric.OutputTokens = resp.OutputTokens
	if resp.Model != "" {
		metric.Model = resp.Model
	}
	metric.Action = cmd.Action
	return cmd, metric, nil
}

func resolveTargetWindow(ctx context.Context, exec DeviceExecutor, req TaskRequest, dryRun bool) (WindowBinding, error) {
	if req.PID > 0 && req.WindowID > 0 {
		return WindowBinding{
			PID:      req.PID,
			WindowID: req.WindowID,
			App:      strings.TrimSpace(req.App),
			Title:    strings.TrimSpace(req.WindowTitle),
		}, nil
	}
	windows, err := exec.ListWindows(ctx, req.SessionID, req.Target)
	if err != nil {
		return WindowBinding{}, err
	}
	appWant := strings.ToLower(strings.TrimSpace(req.App))
	titleWant := strings.ToLower(strings.TrimSpace(req.WindowTitle))
	if appWant == "" && titleWant == "" {
		return WindowBinding{}, apierr.Invalid("COMPUTER_USE_WINDOW_REQUIRED", "Specify pid and windowId, or app/windowTitle to bind the computer-use task to a window.", nil)
	}
	if match, ok := matchWindow(windows, appWant, titleWant); ok {
		return WindowBinding{
			PID:      match.PID,
			WindowID: match.WindowID,
			App:      match.App,
			Title:    match.Title,
			Geometry: match.Geometry,
		}, nil
	}
	if req.App != "" && !dryRun {
		if err := exec.LaunchApp(ctx, req.SessionID, req.Target, req.App); err != nil {
			return WindowBinding{}, err
		}
		time.Sleep(400 * time.Millisecond)
		if windows, err = exec.ListWindows(ctx, req.SessionID, req.Target); err == nil {
			if match, ok := matchWindow(windows, appWant, titleWant); ok {
				return WindowBinding{
					PID:      match.PID,
					WindowID: match.WindowID,
					App:      match.App,
					Title:    match.Title,
					Geometry: match.Geometry,
				}, nil
			}
		}
	}
	return WindowBinding{}, apierr.Conflict("COMPUTER_USE_WINDOW_NOT_FOUND", fmt.Sprintf("No open window matched app=%q title=%q. Call list_windows to inspect available windows.", req.App, req.WindowTitle), nil)
}

func matchWindow(windows []WindowInfo, appWant, titleWant string) (WindowInfo, bool) {
	for _, w := range windows {
		appOK := appWant == "" || strings.Contains(strings.ToLower(w.App), appWant)
		titleOK := titleWant == "" || strings.Contains(strings.ToLower(w.Title), titleWant)
		if appOK && titleOK {
			return w, true
		}
	}
	return WindowInfo{}, false
}
