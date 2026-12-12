package acp

import (
	"encoding/json"
	"fmt"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// A named reasoning or message item completes when the next item in its stream starts.
// Each subagent is its own stream, keyed by its tool call, so it never ends its parent's item.

type textItem struct {
	kind itemKind
	id   string
}

type textStream struct {
	current textItem
	// open: current is agent-named and has not ended yet.
	open        bool
	interleaves bool
}

type endedText struct {
	textItem
	text     string
	parentID string
}

// agentNamedItem must agree with segmentedMessageID; unnamed items are sealUnnamed's.
func agentNamedItem(id *string) bool {
	return id != nil && *id != ""
}

// followTextItem ends the stream's previous item and reports whether item reopens.
func (c *conversation) followTextItem(inTurn bool, stream string, item textItem, named bool) ([]endedText, bool) {
	if !inTurn {
		return nil, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.textStreams == nil {
		c.textStreams = make(map[string]*textStream)
	}
	s := c.textStreams[stream]
	if s == nil {
		s = &textStream{}
		c.textStreams[stream] = s
	}
	var ended []endedText
	if s.current != item {
		ended = c.endTextLocked(s)
	}
	reopened := c.settledText[item]
	if reopened {
		delete(c.settledText, item)
		// An interleaving agent would otherwise end and reopen an item on every chunk.
		s.interleaves = true
	}
	s.current, s.open = item, named
	return ended, reopened
}

func (c *conversation) endTextItem(inTurn bool, stream string) []endedText {
	if !inTurn {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	s := c.textStreams[stream]
	if s == nil {
		return nil
	}
	ended := c.endTextLocked(s)
	s.current = textItem{}
	return ended
}

func (c *conversation) endTextLocked(s *textStream) []endedText {
	if !s.open || s.interleaves {
		return nil
	}
	s.open = false
	ended := endedText{textItem: s.current}
	var ok bool
	switch s.current.kind {
	case itemMessage:
		ended.text, ok = c.messages[s.current.id]
	case itemThought:
		ended.text, ok = c.thoughts[s.current.id]
		ended.parentID = c.thoughtParents[s.current.id]
	case itemNested:
		var nested nestedMessageState
		nested, ok = c.nestedMessages[s.current.id]
		ended.text, ended.parentID = nested.text, nested.parentID
	}
	if !ok {
		return nil
	}
	if c.settledText == nil {
		c.settledText = make(map[textItem]bool)
	}
	c.settledText[s.current] = true
	return []endedText{ended}
}

func (c *conversation) completeEndedText(turnID, sourceID string, ended []endedText) {
	for _, item := range ended {
		var event ports.ChatEvent
		switch item.kind {
		case itemMessage:
			event = messageCompletedEvent(turnID, item.id, item.text)
		case itemThought:
			event = reasoningCompletedEvent(turnID, item.id, item.text, item.parentID, domain.ActivityStatusCompleted)
		case itemNested:
			event = nestedMessageCompletedEvent(turnID, item.id, item.text, item.parentID, domain.ActivityStatusCompleted)
		}
		c.emit(withTextEventID(event, sourceID, "end", item.textItem))
	}
}

// withTextEventID names an ended or reopened item's event in a journaled frame
// without taking one of the frame's indices. An item ends early at most once a
// turn, so the name is unique in its frame.
func withTextEventID(event ports.ChatEvent, sourceID, what string, item textItem) ports.ChatEvent {
	if sourceID != "" {
		event.ProviderEventID = fmt.Sprintf("%s:%s:%d:%s", sourceID, what, item.kind, item.id)
	}
	return event
}

// A child's reasoning keeps its launch in every event's detail: the latest detail replaces the row's.
func reasoningStartedEvent(turnID, id, parentID string) ports.ChatEvent {
	event := ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ProviderTurnID: turnID,
		ProviderItemID: id, ActivityKind: domain.ActivityKindReasoning,
		ActivityStatus: domain.ActivityStatusRunning, Summary: "Reasoning"}
	if parentID != "" {
		event.Detail = reasoningDetail(parentID)
	}
	return event
}

func nestedMessageStartedEvent(turnID, id, parentID string) ports.ChatEvent {
	detail, _ := json.Marshal(map[string]any{"parentProviderItemId": parentID, "nestedAgent": true})
	return ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ProviderTurnID: turnID,
		ProviderItemID: id, ActivityKind: domain.ActivityKindMCPTool,
		ActivityStatus: domain.ActivityStatusRunning, Summary: "Subagent response", Detail: detail}
}

func messageCompletedEvent(turnID, id, text string) ports.ChatEvent {
	return ports.ChatEvent{Kind: ports.ChatEventMessageCompleted, ProviderTurnID: turnID, ProviderItemID: id, Text: text}
}

func reasoningCompletedEvent(turnID, id, text, parentID string, status domain.ActivityStatus) ports.ChatEvent {
	event := ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ProviderTurnID: turnID,
		ProviderItemID: id, ActivityKind: domain.ActivityKindReasoning,
		ActivityStatus: status, Summary: "Reasoning", Text: text}
	if parentID != "" {
		event.Detail = reasoningDetail(parentID)
	}
	return event
}

func nestedMessageCompletedEvent(turnID, id, text, parentID string, status domain.ActivityStatus) ports.ChatEvent {
	detail, _ := json.Marshal(map[string]any{"parentProviderItemId": parentID, "nestedAgent": true})
	return ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ProviderTurnID: turnID,
		ProviderItemID: id, ActivityKind: domain.ActivityKindMCPTool,
		ActivityStatus: status, Summary: "Subagent response",
		Text: text, Detail: detail}
}
