package acp

import (
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// An agent writes a turn as a sequence of items: reasoning, a message, a tool
// call, more reasoning. Once the next item starts, the one before it is done,
// so it is completed then rather than left streaming until the turn ends. The
// chat shows the reasoning as finished as soon as the agent moves on, and a
// re-read of the chat can leave out the rows that can no longer change.
//
// Each stream is followed on its own: the agent's output, and each subagent's,
// keyed by the tool call the subagent runs under. A subagent's item ends when
// its next item starts or its tool call ends. It never ends its parent's item:
// a background subagent writes alongside its parent.
//
// Only an item the agent names with a message id is ended here. Items an
// agent leaves unnamed get their ids from resolveStreamItemID, and sealUnnamed
// completes them when a tool call or the other kind of text starts.
//
// A chunk for an item that has already ended opens it again, with all of its
// text, and its stream stops ending items early for the rest of the turn: an
// agent that interleaves two items would otherwise end and reopen one on every
// chunk.
//
// Only a running turn ends items early. A provider cycle settles its items
// when it ends, and a history replay settles each turn whole, so replayed
// events keep their identities.
//
// What an update adds here, the completions it causes and the start of an item
// it reopens, is emitted after its own events. A host-journaled update numbers
// its events in order (frame:index), and a host replays a prompt from its
// first frame, with these records empty as at the prompt's start, to a daemon
// that drops the identities it has already projected. The replay ends the
// same items at the same frames, and the update's own events, a late chunk's
// delta among them, keep the indices an earlier daemon version gave them, so
// one that projected part of a turn before an upgrade is neither repeated nor
// lost.

// textItem is one message, reasoning or subagent-message item.
type textItem struct {
	kind itemKind
	id   string
}

// textStream is the item one stream of the running turn is writing.
type textStream struct {
	current textItem
	// open is set while current can still end early: the agent named it and
	// it has not ended.
	open        bool
	interleaves bool
}

// endedText is an item that ended early, with its text so far.
type endedText struct {
	textItem
	text     string
	parentID string
}

// agentNamedItem reports whether the agent named a chunk's item, the same
// test segmentedMessageID makes.
func agentNamedItem(id *string) bool {
	return id != nil && *id != ""
}

// followTextItem runs before a chunk of item, in stream, is applied. In a
// running turn it returns the stream's item that this one follows, now ended,
// and reports whether item had ended and opens again with this chunk.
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
		s.interleaves = true
	}
	s.current, s.open = item, named
	return ended, reopened
}

// endTextItem ends, in a running turn, the item stream is writing: an item that
// carries no text (a tool call, a plan) has started in the stream, or the
// subagent writing the stream is done.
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

// endTextLocked ends the stream's open item and records it as settled, so the
// turn's settle does not complete it again. The caller holds mu.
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

func (c *conversation) completeEndedText(turnID string, ended []endedText, emit func(ports.ChatEvent)) {
	for _, item := range ended {
		switch item.kind {
		case itemMessage:
			emit(messageCompletedEvent(turnID, item.id, item.text))
		case itemThought:
			emit(reasoningCompletedEvent(turnID, item.id, item.text, domain.ActivityStatusCompleted))
		case itemNested:
			emit(nestedMessageCompletedEvent(turnID, item.id, item.text, item.parentID, domain.ActivityStatusCompleted))
		}
	}
}

// reasoningStartedEvent and nestedMessageStartedEvent report an item running
// again: a late chunk reopened it.
func reasoningStartedEvent(turnID, id string) ports.ChatEvent {
	return ports.ChatEvent{Kind: ports.ChatEventActivityStarted, ProviderTurnID: turnID,
		ProviderItemID: id, ActivityKind: domain.ActivityKindReasoning,
		ActivityStatus: domain.ActivityStatusRunning, Summary: "Reasoning"}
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

func reasoningCompletedEvent(turnID, id, text string, status domain.ActivityStatus) ports.ChatEvent {
	return ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ProviderTurnID: turnID,
		ProviderItemID: id, ActivityKind: domain.ActivityKindReasoning,
		ActivityStatus: status, Summary: "Reasoning", Text: text}
}

func nestedMessageCompletedEvent(turnID, id, text, parentID string, status domain.ActivityStatus) ports.ChatEvent {
	detail, _ := json.Marshal(map[string]any{"parentProviderItemId": parentID, "nestedAgent": true})
	return ports.ChatEvent{Kind: ports.ChatEventActivityCompleted, ProviderTurnID: turnID,
		ProviderItemID: id, ActivityKind: domain.ActivityKindMCPTool,
		ActivityStatus: status, Summary: "Subagent response",
		Text: text, Detail: detail}
}
