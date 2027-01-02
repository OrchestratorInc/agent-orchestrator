package acp

import (
	"encoding/json"
	"fmt"
	"slices"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Subagents an agent announces with ACP's subagent_update session updates,
// filed through the announced-subagent machinery (announced_subagents.go).
//
// Kimchi's `kimchi --mode acp` sends them only to a client that advertises
// clientCapabilities.subagents, which the pinned SDK cannot carry, so the
// transport adds it to the initialize request (legacy.go). With it, Kimchi:
//
//   - announces each child on the parent's session: subagent_update with the
//     child's session id, title, description and state {state: "running"},
//     but not the tool call that launched it;
//   - reports each change of the child's state the same way, with state
//     "running", "requires_action", or "idle" and a stopReason (end_turn,
//     cancelled, or error with error.message) once a run ends;
//   - streams the child's own work as session/update frames under the child's
//     session id, and the prompt it hands the child as session_message and
//     session_message_chunk on both sessions;
//   - links the launching tool call to the child with a {type: "session"}
//     content item.
//
// The pinned SDK rejects the update types it does not know, so these frames
// are read here off the raw frame, and decodes the session link into a content
// item it cannot encode again, which loses the launch's whole content. The
// prompt messages are dropped (the launch already shows the task), and so is
// the session link: the launch is matched to the announcement as Grok's is.

const (
	sessionSubagentUpdate       = "subagent_update"
	sessionMessage              = "session_message"
	sessionMessageChunk         = "session_message_chunk"
	sessionLinkContent          = "session"
	sessionSubagentCapabilityID = "subagents"
)

// sessionSubagentFrame handles a session/update frame of the subagents
// protocol. It reports whether the frame was consumed; otherwise the frame to
// decode, with any session link left out, is returned.
func (c *conversation) sessionSubagentFrame(raw json.RawMessage) (json.RawMessage, bool) {
	var notification struct {
		Update struct {
			Type string `json:"sessionUpdate"`
		} `json:"update"`
	}
	if json.Unmarshal(raw, &notification) != nil {
		return raw, false
	}
	switch notification.Update.Type {
	case sessionSubagentUpdate:
		c.sessionSubagentUpdate(raw)
		return nil, true
	case sessionMessage, sessionMessageChunk:
		return nil, true
	case "tool_call", "tool_call_update":
		// Only a tool call's content is read as a list: a message's content is
		// a single item.
		var toolCall struct {
			Update struct {
				Content []json.RawMessage `json:"content"`
			} `json:"update"`
		}
		if json.Unmarshal(raw, &toolCall) != nil {
			return raw, false
		}
		return withoutSessionLinks(raw, toolCall.Update.Content), false
	}
	return raw, false
}

// withoutSessionLinks drops the session link items from a tool call's
// content, and returns the frame unchanged when it has none.
func withoutSessionLinks(raw json.RawMessage, content []json.RawMessage) json.RawMessage {
	isLink := func(item json.RawMessage) bool {
		var typed struct {
			Type string `json:"type"`
		}
		return json.Unmarshal(item, &typed) == nil && typed.Type == sessionLinkContent
	}
	if !slices.ContainsFunc(content, isLink) {
		return raw
	}
	var frame map[string]json.RawMessage
	var update map[string]json.RawMessage
	if json.Unmarshal(raw, &frame) != nil || json.Unmarshal(frame["update"], &update) != nil {
		return raw
	}
	kept, err := json.Marshal(slices.DeleteFunc(slices.Clone(content), isLink))
	if err != nil {
		return raw
	}
	update["content"] = kept
	if frame["update"], err = json.Marshal(update); err != nil {
		return raw
	}
	rewritten, err := json.Marshal(frame)
	if err != nil {
		return raw
	}
	return rewritten
}

// sessionSubagentUpdate follows one child's state: an announcement opens its
// run, a running state after an ended run opens the next, and idle ends it.
func (c *conversation) sessionSubagentUpdate(raw json.RawMessage) {
	var notification struct {
		SessionID string `json:"sessionId"`
		Update    struct {
			Child       string  `json:"sessionId"`
			Description *string `json:"description"`
			State       struct {
				State      string `json:"state"`
				StopReason string `json:"stopReason"`
				Error      struct {
					Message string `json:"message"`
				} `json:"error"`
			} `json:"state"`
		} `json:"update"`
	}
	if json.Unmarshal(raw, &notification) != nil || notification.Update.Child == "" {
		return
	}
	update := notification.Update
	c.mu.Lock()
	parentChild := c.announced[notification.SessionID]
	if notification.SessionID != c.sessionID && parentChild == nil {
		c.mu.Unlock()
		return
	}
	child := c.announced[update.Child]
	var events []ports.ChatEvent
	switch update.State.State {
	case "running", "requires_action":
		switch {
		case child == nil && update.Description != nil:
			events = c.registerAnnouncedChildLocked(update.Child, notification.SessionID, parentChild, "", *update.Description, "")
		case child != nil && child.finished && child.turn != "":
			// Run again, as a resumed or prompted child is: its next run files
			// under the same launch. The agent names no run, so this one gets
			// its own.
			child.run = fmt.Sprintf("%s@%d", update.Child, time.Now().UnixNano())
			child.finished = false
			c.announcedChangedLocked()
			events = c.openAnnouncedRunLocked(child, update.Child, child.description)
		}
	case "idle":
		if child != nil && !child.finished {
			status, ended := sessionSubagentEndStatus(update.State.StopReason)
			report := update.State.Error.Message
			if status == domain.ActivityStatusCancelled {
				// What a cancelled child said last is unfinished, not its report.
				report = "The subagent " + ended + "."
			}
			events = c.finishAnnouncedChildLocked(child, update.Child, status, ended, report)
		}
	}
	c.mu.Unlock()
	for _, event := range events {
		c.emit(event)
	}
}

// sessionSubagentEndStatus maps why a run stopped onto its hand-back, with
// the words a report left empty says it in.
func sessionSubagentEndStatus(stopReason string) (domain.ActivityStatus, string) {
	switch stopReason {
	case "", "end_turn":
		return domain.ActivityStatusCompleted, "completed"
	case "cancelled":
		return domain.ActivityStatusCancelled, "was cancelled"
	}
	return domain.ActivityStatusFailed, "failed"
}
