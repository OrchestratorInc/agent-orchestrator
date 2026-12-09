package acp

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// Subagents an agent announces over ACP, filed in the shape AO's chat already
// reads for Claude's.
//
// Grok's `grok agent stdio` (as of 1.0.92) announces each child on the
// parent's session, on its own notification method (_x.ai/session_notification):
//
//   - `subagent_spawned` names the child's session (child_session_id), its run
//     (attempt_id), the subagent id and its description, but not the tool call
//     that launched it;
//   - `subagent_finished` says how that run ended (status) and what the child
//     reported (output).
//
// The child's own work streams as ordinary session/update frames under the
// child's session id. A background launch, Grok's default, completes as soon as
// the child starts, and the parent's prompt returns before the child works.
//
// This file files the child's tool calls and messages under its launch, as
// steps with detail.parentProviderItemId, and each run's end as a
// SubagentHandback step carrying the report. Everything files on the turn that
// launched the child, whether or not that turn has ended, so a background
// child's work lands with its launch. The launch is matched to
// the announcement by claimAnnouncedLaunchLocked.
//
// Each run of a child is also a SubagentRun row under its launch, from
// subagent_spawned to subagent_finished. It is how the chat knows the child is
// working while none of its tool calls runs, and the open run counts as a
// background task, so the conversation does not hibernate under it. The row
// carries no turn: settling the turn that launched the child, which a
// background launch's turn does before the child works, must not end it.
//
// A daemon restart that reattaches to the live persistent host starts a new
// conversation while Grok and its children keep running. The persistent host
// keeps the children for it (rememberAnnouncedSubagents), so their later frames
// still file under their launches, and a run still open reads as running again.

// AnnouncedSubagents is a binding's knowledge of subagents its agent announces
// over ACP. Launch is required.
type AnnouncedSubagents struct {
	// Launch reports whether a tool call starts a subagent, and how it shows.
	Launch func(AnnouncedCall) (AnnouncedLaunch, bool)
	// Notifications are the agent's notification methods that carry the
	// announcements.
	Notifications []string
	// SessionUpdates is set for an agent that announces its children with
	// ACP's subagent_update session updates, sent only to a client that
	// advertises clientCapabilities.subagents (see session_subagents.go).
	SessionUpdates bool
	// Started names the child a completed launch started in the background,
	// for an agent that announces a child only in its launch's result. Ended,
	// required with it, reads the agent's record of that child's run: ok once
	// it has one, with how the run ended and the child's report as
	// subagent_finished's status and output say them, or no status while the
	// record says the child still runs. launch is the launching tool call's id.
	Started func(AnnouncedCall) (child string, ok bool)
	Ended   func(env map[string]string, child, launch string) (status, report string, ok bool)
}

// AnnouncedCall is what a binding reads of a tool call to tell a launch.
type AnnouncedCall struct {
	Title     string
	RawInput  any
	RawOutput any
	// Meta is the tool call's _meta, merged across its updates.
	Meta map[string]any
}

// AnnouncedLaunch is how a launch shows: the tool name the renderer lists as a
// launch, a short title, the task, and the agent type (empty for the default).
// Foreground is set for a launch that completes only when its child does; any
// other completes when the child starts and is marked background.
type AnnouncedLaunch struct {
	ToolName, Title, Prompt, AgentType string
	Foreground                         bool
}

// announcedChild is one announced child session, guarded by conversation.mu.
type announcedChild struct {
	// launch is the launching tool call's id on the conversation's session.
	launch string
	// parent is the session of the child that started this one, empty for a
	// child of the conversation's own session. A grandchild files under its
	// parent's launch, so every row it files is marked nestedChild: a step of
	// that child's, never its report or a sign it is working again.
	parent string
	// finished is set once the child's current run has ended; a finished child
	// may be dropped to make room for a new one.
	finished bool
	// turn is the turn the child was announced in, where its work files; empty
	// for one announced outside a turn (a history replay), whose work is
	// dropped.
	turn string
	// run names the child's current run: the agent's attempt id, else the
	// child's session. The run is open until finished is set.
	run string
	// description is the child's task, as its background task shows it.
	description string
	// started is when the current run opened.
	started time.Time
	// tools are the child's open tool calls.
	tools map[string]*toolState
	// message names the child's current message for an agent that sends no
	// message ids, and messages counts them; said is its text so far.
	message  string
	messages int
	said     string
}

// announcedEnd is a run whose end Ended reported. Only this conversation
// knows that end, so the persistent host keeps it for announcedResendFor, and a
// reattached controller sends it again in case the daemon stopped before it
// saved it. It is kept apart from its child, so the child's next run or its
// reclaim does not drop it.
type announcedEnd struct {
	Session string    `json:"session"`
	Launch  string    `json:"launch"`
	Turn    string    `json:"turn"`
	Run     string    `json:"run"`
	At      time.Time `json:"at"`
}

// announcedLaunch is one launch seen on the conversation's session, guarded
// by conversation.mu.
type announcedLaunch struct {
	id, turn string
	// tool is the launch's latest snapshot. It is kept here because the
	// conversation's tools are reset each turn, and a background launch's
	// child may be announced after its turn ended.
	tool    *toolState
	claimed bool
}

const (
	announcedSpawned  = "subagent_spawned"
	announcedFinished = "subagent_finished"
	// maxAnnouncedChildren and maxAnnouncedLaunches cap what one conversation
	// keeps.
	maxAnnouncedChildren = 256
	maxAnnouncedLaunches = 256
	// announcedEndEvery is how often a child named by Started is checked for
	// its end.
	announcedEndEvery = time.Second
	// announcedRecordedRunFor bounds how long a child's run that the agent's
	// record says still runs keeps the conversation awake. A record no end
	// ever reaches, as when the agent dies with the child, must not keep it
	// awake forever.
	announcedRecordedRunFor = 6 * time.Hour
	// announcedResendFor is how long after a run's end Ended reported a
	// reattached controller still sends it again.
	announcedResendFor = 6 * time.Hour

	// announcedHandbackTool, announcedRunTool and announcedResponseSummary are
	// the names the chat reads as a child's report, as one run of it, and as what
	// it said.
	announcedHandbackTool    = "SubagentHandback"
	announcedRunTool         = "SubagentRun"
	announcedResponseSummary = "Subagent response"
)

func (c *conversation) announcedSubagentMethod(method string) bool {
	return c.announcedSubagents != nil && slices.Contains(c.announcedSubagents.Notifications, method)
}

func announcedCallView(tool *toolState) AnnouncedCall {
	return AnnouncedCall{Title: tool.title, RawInput: tool.rawInput, RawOutput: tool.rawOutput, Meta: tool.meta}
}

func (c *conversation) announcedLaunchOf(tool *toolState) (AnnouncedLaunch, bool) {
	if c.announcedSubagents == nil {
		return AnnouncedLaunch{}, false
	}
	return c.announcedSubagents.Launch(announcedCallView(tool))
}

// decorateAnnouncedLaunch marks a launch in its activity detail: the
// renderer's launch name, the child's task as input, its type, and background
// for a launch that completes when the child starts.
func (c *conversation) decorateAnnouncedLaunch(tool *toolState, detail map[string]any) {
	launch, ok := c.announcedLaunchOf(tool)
	if !ok {
		return
	}
	detail["providerToolName"] = launch.ToolName
	if !launch.Foreground {
		detail["background"] = true
	}
	input := map[string]any{"prompt": launch.Prompt}
	if launch.Title != "" {
		input["description"] = launch.Title
	}
	detail["input"] = cappedPayload(input)
	if launch.AgentType != "" {
		detail["subagentType"] = launch.AgentType
	}
}

// noteAnnouncedLaunch keeps a launch, in the order the agent made them, for
// the announcement that will follow it. turn is the one its activity filed on.
func (c *conversation) noteAnnouncedLaunch(tool *toolState, turn string) {
	if _, ok := c.announcedLaunchOf(tool); !ok {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	snapshot := *tool
	for _, seen := range c.announcedLaunches {
		if seen.id == tool.id {
			// Its result, which names the subagent, comes in a later update.
			seen.tool = &snapshot
			return
		}
	}
	if len(c.announcedLaunches) >= maxAnnouncedLaunches {
		c.announcedLaunches = slices.Delete(c.announcedLaunches, 0, 1)
	}
	c.announcedLaunches = append(c.announcedLaunches, &announcedLaunch{id: tool.id, turn: turn, tool: &snapshot})
}

// startNamedChild follows the child a completed background launch names in
// its result, for an agent that announces it nowhere else. The launch is
// noted first (noteAnnouncedLaunch), and the child claims that launch only:
// an earlier one whose result names the same child is another run's. A launch
// whose run already ended, as the host replays one after a reattach, starts
// nothing.
func (c *conversation) startNamedChild(tool *toolState) {
	if c.announcedSubagents == nil || c.announcedSubagents.Started == nil || tool.status != acpsdk.ToolCallStatusCompleted {
		return
	}
	child, ok := c.announcedSubagents.Started(announcedCallView(tool))
	if !ok {
		return
	}
	launch, _ := c.announcedLaunchOf(tool)
	c.mu.Lock()
	var events []ports.ChatEvent
	if existing := c.announced[child]; (existing == nil || existing.run != tool.id) && !c.announcedEndKeptLocked(child, tool.id) {
		events = c.registerAnnouncedChildLocked(child, c.sessionID, nil, tool.id, child, launch.Title, tool.id)
		c.watchNamedChildrenLocked()
	}
	c.mu.Unlock()
	for _, event := range events {
		c.emit(event)
	}
}

// watchNamedChildrenLocked checks the children Started named for their ends
// until none of them is running and no end is left to send again. The caller
// holds mu.
func (c *conversation) watchNamedChildrenLocked() {
	if c.announcedWatching || (len(c.namedRunsLocked()) == 0 && len(c.resends) == 0) {
		return
	}
	c.announcedWatching = true
	go func() {
		tick := time.NewTicker(announcedEndEvery)
		defer tick.Stop()
		for {
			select {
			case <-c.closing:
				return
			case <-tick.C:
			}
			if !c.finishEndedNamedChildren() {
				return
			}
		}
	}()
}

// namedRunsLocked are the launches of the children Started named that are
// running, by child. The caller holds mu.
func (c *conversation) namedRunsLocked() map[string]string {
	launches := map[string]string{}
	for session, child := range c.announced {
		if !child.finished && child.turn != "" && child.parent == "" {
			launches[session] = child.launch
		}
	}
	return launches
}

// finishEndedNamedChildren ends the run of each child the agent has recorded
// as ended, sends again the ends a reattached controller restored, and reports
// whether one is still to come. A run the record says still runs stays fresh
// among the background tasks, up to announcedRecordedRunFor; one with no record
// read says nothing either way.
func (c *conversation) finishEndedNamedChildren() bool {
	c.resendRestoredEnds()
	c.mu.Lock()
	launches := c.namedRunsLocked()
	c.mu.Unlock()
	for session, launch := range launches {
		status, report, ok := c.announcedSubagents.Ended(c.announcedEnv, session, launch)
		if !ok {
			continue
		}
		c.mu.Lock()
		child := c.announced[session]
		if child == nil || child.finished || child.launch != launch {
			c.mu.Unlock()
			continue
		}
		if status == "" {
			if now := time.Now(); now.Sub(child.started) < announcedRecordedRunFor {
				c.backgroundObserved.Update(ports.ChatBackgroundTask{ID: announcedTaskID(session), RunID: child.run, State: "running"}, now)
			}
			c.mu.Unlock()
			continue
		}
		// Kept before finishing, so the snapshot its end asks for has it.
		c.keepAnnouncedEndLocked(announcedEnd{Session: session, Launch: launch, Turn: child.turn, Run: child.run, At: time.Now()})
		events := c.finishAnnouncedChildLocked(child, session, announcedEndStatus(status), status, report)
		c.mu.Unlock()
		for _, event := range events {
			c.emit(event)
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.announcedWatching = len(c.namedRunsLocked()) > 0 || len(c.resends) > 0
	return c.announcedWatching
}

// keepAnnouncedEndLocked keeps a run's end for announcedResendFor, the
// oldest dropped past maxAnnouncedChildren. The caller holds mu.
func (c *conversation) keepAnnouncedEndLocked(end announcedEnd) {
	c.pruneAnnouncedEndsLocked(end.At)
	c.announcedEnds = append(c.announcedEnds, end)
	if extra := len(c.announcedEnds) - maxAnnouncedChildren; extra > 0 {
		c.announcedEnds = slices.Delete(c.announcedEnds, 0, extra)
	}
}

// announcedEndKeptLocked reports whether the run launch started of child has
// an end kept. The caller holds mu.
func (c *conversation) announcedEndKeptLocked(child, launch string) bool {
	return slices.ContainsFunc(c.announcedEnds, func(end announcedEnd) bool { return end.Session == child && end.Launch == launch })
}

// pruneAnnouncedEndsLocked drops the kept ends announcedResendFor has
// passed for. The caller holds mu.
func (c *conversation) pruneAnnouncedEndsLocked(now time.Time) {
	c.announcedEnds = slices.DeleteFunc(c.announcedEnds, func(end announcedEnd) bool { return now.Sub(end.At) >= announcedResendFor })
}

// resendPending reports whether a reattached controller has an end still to
// send again: the conversation does not hibernate before it is out, as the
// persistent host that keeps it stops then.
func (c *conversation) resendPending(now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.ContainsFunc(c.resends, func(end announcedEnd) bool { return now.Sub(end.At) < announcedResendFor })
}

// resendRestoredEnds sends again each end a reattached controller restored, as
// the agent's record still says it: the run's end and its hand-back, under the
// items they had, so one the daemon saved before it stopped is only written
// again. One whose record cannot be read is tried again until
// announcedResendFor has passed since its end. Each end stays among the
// resends, which keep the conversation awake (resendPending), until it is sent
// or that time has passed.
func (c *conversation) resendRestoredEnds() {
	c.mu.Lock()
	resends := slices.Clone(c.resends)
	c.mu.Unlock()
	for _, end := range resends {
		if time.Since(end.At) < announcedResendFor {
			status, report, ok := c.announcedSubagents.Ended(c.announcedEnv, end.Session, end.Launch)
			if !ok || status == "" {
				continue
			}
			ended := announcedEndStatus(status)
			run := &announcedChild{launch: end.Launch, turn: end.Turn, run: end.Run}
			c.mu.Lock()
			events := []ports.ChatEvent{
				c.announcedRunEvent(run, end.Session, ended),
				c.announcedHandback(run, end.Session, ended, handbackReport(ended, status, report, "")),
			}
			c.mu.Unlock()
			for _, event := range events {
				c.emit(event)
			}
		}
		c.mu.Lock()
		c.resends = slices.DeleteFunc(c.resends, func(queued announcedEnd) bool { return queued == end })
		c.mu.Unlock()
	}
}

// announcedSubagentNotification handles an announcement. It reports whether
// the frame was one; one for a session this conversation does not hold is
// dropped.
func (c *conversation) announcedSubagentNotification(raw json.RawMessage) bool {
	var notification struct {
		SessionID string `json:"sessionId"`
		Update    struct {
			Type        string `json:"sessionUpdate"`
			Child       string `json:"child_session_id"`
			Attempt     string `json:"attempt_id"`
			SubagentID  string `json:"subagent_id"`
			Description string `json:"description"`
			Status      string `json:"status"`
			Output      string `json:"output"`
		} `json:"update"`
	}
	if json.Unmarshal(raw, &notification) != nil {
		return false
	}
	update := notification.Update
	if update.Type != announcedSpawned && update.Type != announcedFinished {
		return false
	}
	if update.Child == "" {
		return true
	}
	c.mu.Lock()
	parentChild := c.announced[notification.SessionID]
	if notification.SessionID != c.sessionID && parentChild == nil {
		c.mu.Unlock()
		return true
	}
	if update.Type == announcedSpawned {
		events := c.registerAnnouncedChildLocked(update.Child, notification.SessionID, parentChild, "", update.SubagentID, update.Description, update.Attempt)
		c.mu.Unlock()
		for _, event := range events {
			c.emit(event)
		}
		return true
	}
	child := c.announced[update.Child]
	if child == nil || update.Status == "" || (update.Attempt != "" && update.Attempt != child.run) {
		// A finish names its run: one for a run a resume already replaced
		// reports nothing about the run in progress.
		c.mu.Unlock()
		return true
	}
	events := c.finishAnnouncedChildLocked(child, update.Child, announcedEndStatus(update.Status), update.Status, update.Output)
	c.mu.Unlock()
	for _, event := range events {
		c.emit(event)
	}
	return true
}

// finishAnnouncedChildLocked ends a child's run with its report, else what it
// said last, else how it ended in the agent's words, and returns the events to
// emit once the caller lets go of mu: none for a child announced outside a
// turn. The caller holds mu.
func (c *conversation) finishAnnouncedChildLocked(child *announcedChild, session string, status domain.ActivityStatus, ended, report string) []ports.ChatEvent {
	report = handbackReport(status, ended, report, child.said)
	events := c.settleAnnouncedToolsLocked(child, session, status)
	if !child.finished {
		events = append(events, c.closeAnnouncedRunLocked(child, session, status)...)
	}
	events = append(events, c.announcedHandback(child, session, status, report))
	child.tools, child.message, child.said = nil, "", ""
	child.finished = true
	c.announcedChangedLocked()
	if child.turn == "" {
		return nil
	}
	return events
}

// handbackReport is a run's report, else what the child said last, else how
// it ended in the agent's words.
func handbackReport(status domain.ActivityStatus, ended, report, said string) string {
	report = cmp.Or(strings.TrimSpace(report), strings.TrimSpace(said))
	if status != domain.ActivityStatusCompleted && report == "" {
		report = "The subagent " + ended + "."
	}
	return report
}

// settleAnnouncedToolsLocked ends the tools a child left open when its run
// ends: with the run's outcome, or cancelled for one a completed run never
// finished. The caller holds mu.
func (c *conversation) settleAnnouncedToolsLocked(child *announcedChild, session string, status domain.ActivityStatus) []ports.ChatEvent {
	if status == domain.ActivityStatusCompleted {
		status = domain.ActivityStatusCancelled
	}
	events := make([]ports.ChatEvent, 0, len(child.tools)+2)
	for _, id := range slices.Sorted(maps.Keys(child.tools)) {
		snapshot := *child.tools[id]
		snapshot.status = acpsdk.ToolCallStatusFailed
		event := c.announcedToolEventLocked(child, session, &snapshot, true)
		event.ActivityStatus = status
		events = append(events, event)
	}
	return events
}

// registerAnnouncedChildLocked follows a child by the launch that started it,
// and returns the events that open its run. The caller holds mu and emits them
// once it lets go.
func (c *conversation) registerAnnouncedChildLocked(childID, parentSession string, parentChild *announcedChild, launchID, subagentID, description, attempt string) []ports.ChatEvent {
	run := cmp.Or(attempt, childID)
	if child := c.announced[childID]; child != nil && attempt != "" && child.run == run && !child.finished {
		// The run in progress, announced again.
		return nil
	}
	existing := c.announced[childID]
	if existing == nil && len(c.announced) >= maxAnnouncedChildren {
		// Make room before claiming a launch, so a launch stays free for a
		// later announcement when there is none.
		c.reclaimFinishedChildrenLocked(parentSession)
		if len(c.announced) >= maxAnnouncedChildren {
			return nil
		}
	}
	var launch, turn, parent string
	if parentChild != nil {
		// A grandchild files under the launch of the child that started it, where
		// the chat shows a nested child anyway.
		launch, turn, parent = parentChild.launch, parentChild.turn, parentSession
	} else if claimed := c.claimAnnouncedLaunchLocked(launchID, subagentID, description); claimed != nil {
		// The child's work files on the turn that launched it, even when the
		// announcement comes after that turn ended.
		launch, turn = claimed.id, claimed.turn
	}
	if launch == "" {
		return nil
	}
	if child := existing; child != nil {
		// Resumed: its next run reports under its new launch. A run the agent
		// never said finished ends here, with the tools it left open, so its
		// launch stops reading as working.
		var events []ports.ChatEvent
		if !child.finished && child.turn != "" {
			events = c.settleAnnouncedToolsLocked(child, childID, domain.ActivityStatusCancelled)
			events = append(events, c.closeAnnouncedRunLocked(child, childID, domain.ActivityStatusCancelled)...)
		}
		child.launch, child.turn, child.run, child.parent = launch, turn, run, parent
		child.tools, child.message, child.said, child.finished = nil, "", "", false
		child.description, child.started = description, time.Now()
		c.announcedChangedLocked()
		return append(events, c.openAnnouncedRunLocked(child, childID, description)...)
	}
	if c.announced == nil {
		c.announced = map[string]*announcedChild{}
	}
	child := &announcedChild{launch: launch, parent: parent, turn: turn, run: run, description: description, started: time.Now()}
	c.announced[childID] = child
	c.announcedChangedLocked()
	return c.openAnnouncedRunLocked(child, childID, description)
}

// openAnnouncedRunLocked opens a child's run: a SubagentRun row under its
// launch and a background task. A grandchild gets the task only: its run is
// part of its parent child's, whose launch it files under. Nothing opens for a
// child announced outside a turn (a history replay), whose work is dropped. The
// caller holds mu.
func (c *conversation) openAnnouncedRunLocked(child *announcedChild, session, description string) []ports.ChatEvent {
	if child.turn == "" {
		return nil
	}
	now := time.Now()
	c.backgroundObserved.Update(ports.ChatBackgroundTask{
		ID: announcedTaskID(session), RunID: child.run, Kind: "agent",
		Description: description, State: "running", StartedAt: &now,
	}, now)
	if child.parent != "" {
		return nil
	}
	return []ports.ChatEvent{c.announcedRunEvent(child, session, domain.ActivityStatusRunning)}
}

// closeAnnouncedRunLocked ends a child's run with the status its hand-back
// carries. The caller holds mu.
func (c *conversation) closeAnnouncedRunLocked(child *announcedChild, session string, status domain.ActivityStatus) []ports.ChatEvent {
	if child.turn == "" {
		return nil
	}
	state := "completed"
	switch status {
	case domain.ActivityStatusFailed:
		state = "failed"
	case domain.ActivityStatusCancelled:
		state = "stopped"
	}
	c.backgroundObserved.Finish(announcedTaskID(session), state, time.Now())
	if child.parent != "" {
		return nil
	}
	return []ports.ChatEvent{c.announcedRunEvent(child, session, status)}
}

// announcedRunEvent opens or ends one run of a child under its launch. It
// carries no turn: the child runs on its own clock. The caller holds mu.
func (c *conversation) announcedRunEvent(child *announcedChild, session string, status domain.ActivityStatus) ports.ChatEvent {
	detail, _ := json.Marshal(map[string]any{
		"parentProviderItemId": c.providerItemID(child.launch),
		"providerToolName":     announcedRunTool,
	})
	event := ports.ChatEvent{
		Kind:           ports.ChatEventActivityCompleted,
		ProviderItemID: c.providerItemID("subagent-run:" + lengthPrefixedTuple(session, child.run)),
		ActivityKind:   domain.ActivityKindMCPTool, ActivityStatus: status,
		Summary: announcedRunTool, Detail: detail,
	}
	if status == domain.ActivityStatusRunning {
		event.Kind = ports.ChatEventActivityStarted
	}
	return event
}

// announcedTaskID names a child's run among the conversation's background tasks.
func announcedTaskID(session string) string { return "announced-subagent:" + session }

// announcedBackgroundTasks are the children's runs among the observed
// background tasks.
func (c *conversation) announcedBackgroundTasks(now time.Time) []ports.ChatBackgroundTask {
	return slices.DeleteFunc(c.backgroundObserved.Snapshot(now), func(task ports.ChatBackgroundTask) bool {
		return !strings.HasPrefix(task.ID, announcedTaskID(""))
	})
}

// reclaimFinishedChildrenLocked drops the children whose runs have ended,
// except one that started a child still running, or the one announcing a
// child now, whose announcements arrive on its session. The caller holds mu.
func (c *conversation) reclaimFinishedChildrenLocked(announcing string) {
	parents := map[string]bool{announcing: true}
	for _, child := range c.announced {
		if !child.finished && child.parent != "" {
			parents[child.parent] = true
		}
	}
	maps.DeleteFunc(c.announced, func(session string, child *announcedChild) bool {
		return child.finished && !parents[session]
	})
}

// claimAnnouncedLaunchLocked picks the launch an announcement belongs to, or
// nil when none fits: the launch launchID names when the announcement says
// which, else the launch whose result names the subagent (a background launch
// has said so by then), else the turn's oldest unclaimed launch with the
// child's description, else its oldest unclaimed launch. The caller holds mu.
func (c *conversation) claimAnnouncedLaunchLocked(launchID, subagentID, description string) *announcedLaunch {
	pick := func(fits func(*announcedLaunch, *toolState) bool) *announcedLaunch {
		for _, launch := range c.announcedLaunches {
			if !launch.claimed && fits(launch, launch.tool) {
				launch.claimed = true
				return launch
			}
		}
		return nil
	}
	if launchID != "" {
		return pick(func(launch *announcedLaunch, _ *toolState) bool { return launch.id == launchID })
	}
	if subagentID != "" {
		if launch := pick(func(_ *announcedLaunch, tool *toolState) bool {
			return tool != nil && launchResultNames(tool, subagentID)
		}); launch != nil {
			return launch
		}
	}
	thisTurn := func(launch *announcedLaunch) bool { return launch.turn != "" && launch.turn == c.activeTurn }
	if description = strings.TrimSpace(description); description != "" {
		if launch := pick(func(launch *announcedLaunch, tool *toolState) bool {
			if !thisTurn(launch) || tool == nil {
				return false
			}
			shown, _ := c.announcedLaunchOf(tool)
			return shown.Title == description
		}); launch != nil {
			return launch
		}
	}
	return pick(func(launch *announcedLaunch, _ *toolState) bool { return thisTurn(launch) })
}

// launchResultNames reports whether a launch's result names the subagent: the
// id whole, not as part of a longer one (child-1 in child-10).
func launchResultNames(tool *toolState, subagentID string) bool {
	named := regexp.MustCompile(`(^|[^\w.-])` + regexp.QuoteMeta(subagentID) + `($|[^\w.-])`)
	for _, part := range []any{tool.rawOutput, tool.content} {
		if part == nil {
			continue
		}
		if encoded, err := json.Marshal(part); err == nil && named.Match(encoded) {
			return true
		}
	}
	return false
}

// announcedEndStatus maps how a run ended onto its hand-back. A finish always
// ends the run, so a way it does not know is a failure.
func announcedEndStatus(status string) domain.ActivityStatus {
	switch status {
	case "completed":
		return domain.ActivityStatusCompleted
	case "cancelled", "canceled", "killed", "interrupted":
		return domain.ActivityStatusCancelled
	}
	return domain.ActivityStatusFailed
}

// routeAnnouncedChild files a frame from an announced child's session under
// its launch, and reports whether it was one. Only the child's tool calls and
// messages show; its prompt, reasoning and the rest stay out of the parent's
// timeline.
func (c *conversation) routeAnnouncedChild(params acpsdk.SessionNotification) bool {
	session := string(params.SessionId)
	c.mu.Lock()
	child := c.announced[session]
	if child == nil {
		c.mu.Unlock()
		return false
	}
	if child.turn != "" && !child.finished {
		// Each thing the child does keeps its run from reading as stale.
		c.backgroundObserved.Update(ports.ChatBackgroundTask{ID: announcedTaskID(session), RunID: child.run, State: "running"}, time.Now())
	}
	var event *ports.ChatEvent
	update := params.Update
	switch {
	case update.ToolCall != nil, update.ToolCallUpdate != nil:
		// A tool call ends what the child was saying; its next text is a new
		// message.
		child.message = ""
		var tool *toolState
		if update.ToolCall != nil {
			tool = newToolStateFromCall(update.ToolCall)
		} else {
			id := string(update.ToolCallUpdate.ToolCallId)
			tool = child.tools[id]
			if tool == nil {
				tool = &toolState{id: id}
			}
			applyToolUpdate(tool, update.ToolCallUpdate)
		}
		terminal := toolTerminal(tool.status)
		if terminal {
			delete(child.tools, tool.id)
		} else {
			if child.tools == nil {
				child.tools = map[string]*toolState{}
			}
			child.tools[tool.id] = tool
		}
		snapshot := *tool
		toolEvent := c.announcedToolEventLocked(child, session, &snapshot, terminal)
		event = &toolEvent
	case update.AgentMessageChunk != nil:
		chunk := update.AgentMessageChunk
		id := ""
		if chunk.MessageId != nil {
			id = *chunk.MessageId
		}
		if id == "" {
			// No id from the agent: the message runs until the child's next tool
			// call.
			id = child.message
			if id == "" {
				child.messages++
				id = fmt.Sprintf("message-%d", child.messages)
				// A reattached controller numbers the next message after it.
				c.announcedChangedLocked()
			}
		}
		if id != child.message {
			child.said = ""
		}
		child.message = id
		child.said += contentText(chunk.Content)
		if strings.TrimSpace(child.said) != "" {
			fields := map[string]any{"parentProviderItemId": c.providerItemID(child.launch), "nestedAgent": true}
			if child.parent != "" {
				fields["nestedChild"] = true
			}
			detail, _ := json.Marshal(fields)
			event = &ports.ChatEvent{
				Kind: ports.ChatEventActivityCompleted, ProviderTurnID: child.turn,
				ProviderItemID: c.providerItemID("subagent-message:" + lengthPrefixedTuple(session, child.run, id)),
				ActivityKind:   domain.ActivityKindMCPTool, ActivityStatus: domain.ActivityStatusCompleted,
				Summary: announcedResponseSummary, Detail: detail, Text: strings.TrimSpace(child.said),
			}
		}
	}
	turn := child.turn
	c.mu.Unlock()
	if event != nil && turn != "" {
		c.emit(*event)
	}
	return true
}

// announcedToolEventLocked files one of a child's tool calls under its launch.
// The caller holds mu.
func (c *conversation) announcedToolEventLocked(child *announcedChild, session string, tool *toolState, terminal bool) ports.ChatEvent {
	event := c.toolEvent(child.turn, tool, terminal)
	event.ProviderItemID = c.providerItemID("subagent-tool:" + lengthPrefixedTuple(session, tool.id))
	event.Detail = withParentItem(event.Detail, c.providerItemID(child.launch), child.parent != "")
	return event
}

// announcedHandback is a child's report on one run, to the launch that started
// it. Each run reports under its own item. A grandchild's report is marked
// nestedChild: it files under its parent's launch as a step, and is not that
// launch's report. The caller holds mu.
func (c *conversation) announcedHandback(child *announcedChild, session string, status domain.ActivityStatus, report string) ports.ChatEvent {
	detail := map[string]any{
		"parentProviderItemId": c.providerItemID(child.launch),
		"providerToolName":     announcedHandbackTool,
	}
	if child.parent != "" {
		detail["nestedChild"] = true
	}
	if report != "" {
		detail["input"] = map[string]any{"message": report}
	}
	encoded, _ := json.Marshal(detail)
	return ports.ChatEvent{
		Kind: ports.ChatEventActivityCompleted, ProviderTurnID: child.turn,
		ProviderItemID: c.providerItemID("subagent-handback:" + lengthPrefixedTuple(session, child.run)),
		ActivityKind:   domain.ActivityKindMCPTool, ActivityStatus: status,
		Summary: announcedHandbackTool, Detail: encoded,
	}
}

// withParentItem files a step's detail under the launch whose item id is
// parent, marked nestedChild for a grandchild's step.
func withParentItem(raw json.RawMessage, parent string, nested bool) json.RawMessage {
	detail := map[string]any{}
	if len(raw) > 0 && json.Unmarshal(raw, &detail) != nil {
		return raw
	}
	detail["parentProviderItemId"] = parent
	if nested {
		detail["nestedChild"] = true
	}
	encoded, err := json.Marshal(detail)
	if err != nil {
		return raw
	}
	return encoded
}

func newToolStateFromCall(call *acpsdk.SessionUpdateToolCall) *toolState {
	return &toolState{
		id: string(call.ToolCallId), title: call.Title,
		kind: call.Kind, status: call.Status,
		locations: call.Locations, content: call.Content,
		rawInput: call.RawInput, rawOutput: call.RawOutput,
		meta: cloneMeta(call.Meta),
	}
}

// rememberedClientState is what the persistent host keeps for the controller
// that reattaches after a daemon restart.
type rememberedClientState struct {
	AnnouncedSubagents []rememberedChild `json:"announcedSubagents,omitempty"`
	AnnouncedEnds      []announcedEnd    `json:"announcedEnds,omitempty"`
}

// rememberedChild is one announced child as a reattached controller needs it
// to keep filing its frames, its report and its run's end under its launch.
type rememberedChild struct {
	Session     string    `json:"session"`
	Launch      string    `json:"launch"`
	Parent      string    `json:"parent,omitempty"`
	Turn        string    `json:"turn,omitempty"`
	Run         string    `json:"run,omitempty"`
	Description string    `json:"description,omitempty"`
	Started     time.Time `json:"started,omitzero"`
	Finished    bool      `json:"finished,omitempty"`
	Messages    int       `json:"messages,omitempty"`
}

// rememberAnnouncedSubagents has the persistent host keep the announced
// children, through send, each time they change. Changes that come while a
// send is in flight go out together in the next one. It stops when the
// conversation closes.
func (c *conversation) rememberAnnouncedSubagents(send func(ctx context.Context, params any) error) {
	changed := make(chan struct{}, 1)
	c.mu.Lock()
	c.announcedChanged = changed
	c.mu.Unlock()
	go func() {
		for {
			select {
			case <-c.closing:
				return
			case <-changed:
			}
			c.mu.Lock()
			params := map[string]any{"sessionId": c.sessionID, "state": c.rememberedAnnouncedLocked()}
			c.mu.Unlock()
			ctx, cancel := context.WithTimeout(context.Background(), handshakeTimeout)
			err := send(ctx, params)
			cancel()
			if err != nil && c.log != nil {
				c.log.Debug("chat: ACP host did not keep announced subagents", "error", err)
			}
		}
	}()
}

// announcedChangedLocked asks for the children to be kept again. The caller
// holds mu.
func (c *conversation) announcedChangedLocked() {
	if c.announcedChanged == nil {
		return
	}
	select {
	case c.announcedChanged <- struct{}{}:
	default:
	}
}

// rememberedAnnouncedLocked is what a reattached controller needs of the
// children: each one still running, a finished one that started one still
// running, whose announcements come on its session, and the ends Ended
// reported within announcedResendFor, which it sends again. The caller holds
// mu.
func (c *conversation) rememberedAnnouncedLocked() rememberedClientState {
	parents := map[string]bool{}
	for _, child := range c.announced {
		if !child.finished && child.parent != "" {
			parents[child.parent] = true
		}
	}
	c.pruneAnnouncedEndsLocked(time.Now())
	state := rememberedClientState{AnnouncedEnds: slices.Clone(c.announcedEnds)}
	for _, session := range slices.Sorted(maps.Keys(c.announced)) {
		child := c.announced[session]
		if child.finished && !parents[session] {
			continue
		}
		state.AnnouncedSubagents = append(state.AnnouncedSubagents, rememberedChild{
			Session: session, Launch: child.launch, Parent: child.parent, Turn: child.turn, Run: child.run,
			Description: child.description, Started: child.started, Finished: child.finished, Messages: child.messages,
		})
	}
	return state
}

// restoreAnnouncedSubagents takes back the children the persistent host kept
// for a live reconnect. Each open run counts as a background task again, and
// reads as running again once the controller activates the reconnect. Nothing
// kept, as from a host from before it kept anything, changes nothing.
func (c *conversation) restoreAnnouncedSubagents(raw json.RawMessage) {
	if c.announcedSubagents == nil || len(raw) == 0 {
		return
	}
	var state rememberedClientState
	if json.Unmarshal(raw, &state) != nil {
		return
	}
	now := time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, kept := range state.AnnouncedSubagents {
		if kept.Session == "" || kept.Launch == "" || len(c.announced) >= maxAnnouncedChildren {
			continue
		}
		if c.announced == nil {
			c.announced = map[string]*announcedChild{}
		}
		child := &announcedChild{
			launch: kept.Launch, parent: kept.Parent, turn: kept.Turn, run: cmp.Or(kept.Run, kept.Session),
			description: kept.Description, started: cmp.Or(kept.Started, now), finished: kept.Finished, messages: kept.Messages,
		}
		c.announced[kept.Session] = child
		if child.finished || child.turn == "" {
			continue
		}
		c.backgroundObserved.Update(ports.ChatBackgroundTask{
			ID: announcedTaskID(kept.Session), RunID: child.run, Kind: "agent",
			Description: child.description, State: "running", StartedAt: &now,
		}, now)
		if child.parent == "" {
			c.restoredRuns = append(c.restoredRuns, kept.Session)
		}
	}
	for _, end := range state.AnnouncedEnds {
		if end.Session != "" && end.Launch != "" && end.Turn != "" && end.Run != "" && now.Sub(end.At) < announcedResendFor {
			c.keepAnnouncedEndLocked(end)
			c.resends = append(c.resends, end)
		}
	}
}

// reopenRestoredRuns reads the runs a live reconnect restored open as running
// again. The controller's start failed them, as it fails any run no controller
// holds, before this one could say the host still runs the child.
func (c *conversation) reopenRestoredRuns() []ports.ChatEvent {
	c.mu.Lock()
	defer c.mu.Unlock()
	var events []ports.ChatEvent
	for _, session := range c.restoredRuns {
		if child := c.announced[session]; child != nil && !child.finished {
			events = append(events, c.announcedRunEvent(child, session, domain.ActivityStatusRunning))
		}
	}
	c.restoredRuns = nil
	if c.announcedSubagents != nil && c.announcedSubagents.Started != nil {
		c.watchNamedChildrenLocked()
	}
	return events
}
