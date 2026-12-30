package acp

import (
	"context"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/chatdriver"
	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/tasktext"
)

// WorkState is a snapshot of native work and activity.
type WorkState struct {
	Running      bool
	LastActivity time.Time
	Idles        uint64
	IdleAt       time.Time
	Results      uint64
	Refusal      string
	Tasks        []chatdriver.BackgroundTask
	TaskKinds    map[string]string
	Finished     []WorkTaskEnd
}

// WorkResult identifies a native result boundary.
type WorkResult struct {
	Sequence uint64 `json:"sequence"`
	Origin   string `json:"origin"`
}

// WorkReporter exposes native work state and lifecycle controls.
type WorkReporter interface {
	OffersWorkModel(string) bool
	CancelWork(context.Context, string) error
	AbandonIdlePrompt(context.Context, string) error
	ApplyWorkSettings(context.Context, chatdriver.TurnSettings) error
	WorkState() WorkState
}

// WorkTaskEnd identifies a completed native task.
type WorkTaskEnd struct{ ID, Kind, Summary string }

func (c *conversation) WorkState() WorkState {
	c.mu.Lock()
	state := c.workState
	state.TaskKinds = make(map[string]string, len(c.workTaskKinds))
	for id, kind := range c.workTaskKinds {
		state.TaskKinds[id] = kind
	}
	c.mu.Unlock()
	state.Tasks = c.backgroundObserved.Snapshot(time.Now())

	return state
}

type nativeWorkTask struct {
	task                       ports.ChatBackgroundTask
	kind                       string
	ambient, background, ended bool
}

func (c *conversation) nativeWorkTaskLocked(id, runID, kind, description string) *nativeWorkTask {
	if c.workNativeTasks == nil {
		c.workNativeTasks = map[string]*nativeWorkTask{}
	}
	task := c.workNativeTasks[id]
	if task == nil || (runID != "" && task.task.RunID != "" && runID != task.task.RunID) {
		task = &nativeWorkTask{task: ports.ChatBackgroundTask{ID: id, RunID: runID, State: "running"}}
		c.workNativeTasks[id] = task
	}
	if runID != "" {
		task.task.RunID = runID
	}
	if kind != "" {
		task.kind = kind
		task.task.Kind = backgroundSDKKind(kind)
	}
	if description != "" {
		task.task.Description = tasktext.SanitizeDescriptionStrict(description)
	}
	for key := range c.workNativeTasks {
		if len(c.workNativeTasks) <= 512 {
			break
		}
		if _, active := c.workTaskKinds[key]; !active && key != id {
			delete(c.workNativeTasks, key)
		}
	}
	return task
}
func (c *conversation) observeNativeWorkTask(task *nativeWorkTask) {
	if task.ambient || task.kind == "local_agent" {
		c.backgroundObserved.Remove(task.task.ID)
	} else if task.background {
		c.backgroundObserved.Update(task.task, time.Now())
	}
}
func (c *conversation) finishWorkLocked(id, runID, kind, summary, state string) {
	task := c.workNativeTasks[id]
	if task == nil || (runID != "" && task.task.RunID != "" && runID != task.task.RunID) || task.ended {
		return
	}
	if summary == "" {
		summary = task.task.Description
	}
	_, active := c.workTaskKinds[id]
	delete(c.workTaskKinds, id)
	if active {
		c.finishedWork = append(c.finishedWork, WorkTaskEnd{ID: id, Kind: kind, Summary: summary})
		if len(c.finishedWork) > 128 {
			c.finishedWork = c.finishedWork[len(c.finishedWork)-128:]
		}
	}
	if state == "" {
		c.backgroundObserved.Remove(id)
	} else {
		c.observeNativeWorkTask(task)
		task.ended = true
		c.backgroundObserved.Finish(id, state, time.Now())
	}
}

func (c *conversation) reportWorkState() {
	if c.host == nil || c.host.WorkChanged == nil {
		return
	}
	state := c.WorkState()
	c.mu.Lock()
	state.Finished = c.finishedWork
	c.finishedWork = nil
	c.mu.Unlock()
	c.host.WorkChanged(state)
}

func backgroundSDKState(status string) string {
	switch status {
	case "failed":
		return "failed"
	case "killed", "stopped":
		return "stopped"
	}
	return "completed"
}

func (c *conversation) CancelWork(ctx context.Context, turnID string) error {
	c.mu.Lock()
	active, sessionID, settling, attempt := c.activeTurn, c.sessionID, c.settlingTurn, c.interrupt
	if turnID != "" && (active != turnID || settling == active) {
		c.mu.Unlock()
		return nil
	}
	resend := false
	if active != "" && settling != active && attempt != nil && attempt.turnID == active {
		select {
		case <-attempt.done:
			resend = attempt.err == nil
		default:
		}
	}
	c.mu.Unlock()
	if active != "" && !resend {
		return c.Interrupt(ctx, active)
	}
	return c.conn.Cancel(ctx, acpsdk.CancelNotification{SessionId: acpsdk.SessionId(sessionID)})
}

func (c *conversation) ApplyWorkSettings(ctx context.Context, settings chatdriver.TurnSettings) error {
	return c.applyTurnSettings(ctx, settings)
}

func (c *conversation) AbandonIdlePrompt(ctx context.Context, turnID string) error {
	c.mu.Lock()
	if c.activeTurn != turnID || c.workState.Running || c.workState.Idles <= c.workTurnIdles || c.turnCancel == nil {
		c.mu.Unlock()
		return nil
	}
	c.mu.Unlock()
	if err := c.Interrupt(ctx, turnID); err != nil {
		return err
	}
	c.mu.Lock()
	if c.activeTurn == turnID && c.turnCancel != nil {
		c.turnCancel()
	}
	c.mu.Unlock()
	return nil
}

func backgroundSDKKind(kind string) string {
	switch kind {
	case "local_bash":
		return "shell"
	case "local_agent":
		return "agent"
	}
	return "other"
}

func (c *conversation) OffersWorkModel(model string) bool {
	if model == "" {
		return true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, option := range c.configOptions {
		if option.ID == "model" {
			_, ok := c.resolveModelChoice(option.Choices, model)
			if !ok && c.splitModelVariant != nil {
				if base, _, split := c.splitModelVariant(model); split {
					_, ok = c.resolveModelChoice(option.Choices, base)
				}
			}
			return ok
		}
	}
	return false
}
