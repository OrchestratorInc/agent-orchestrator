// Package codexchat reads Codex app-server messages as chat events, for a host
// outside the daemon that runs its own Codex process. The desktop chat uses the
// same reader, so a row, a subagent or a question form reads the same on both.
package codexchat

import (
	"encoding/json"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/adapters/chatdriver/codexreader"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Event is one change to the chat.
type Event = ports.ChatEvent

// Kinds of Event a host draws. Others can be ignored.
const (
	MessageDelta       = ports.ChatEventMessageDelta
	MessageCompleted   = ports.ChatEventMessageCompleted
	ReasoningDelta     = ports.ChatEventReasoningDelta
	CommandOutputDelta = ports.ChatEventCommandOutputDelta
	ActivityStarted    = ports.ChatEventActivityStarted
	ActivityText       = ports.ChatEventActivityText
	ActivityCompleted  = ports.ChatEventActivityCompleted
	PlanUpdated        = ports.ChatEventPlanUpdated
	Usage              = ports.ChatEventUsage
)

// Reader turns one Codex thread's messages into events, in order. A subagent's
// events carry its own thread and the launch they belong to.
type Reader struct {
	root   string
	router *codexreader.Router
}

// NewReader reads the thread with this id.
func NewReader(threadID string) *Reader {
	router := codexreader.NewRouter(func(id string) string { return id })
	router.LinkAllEvents = true
	return &Reader{root: threadID, router: router}
}

// Read returns the events of one message. A subagent's events wait inside the
// reader until its launch is known.
func (r *Reader) Read(method string, params json.RawMessage) []Event {
	n := codexreader.Notification{DecodeObjectErrors: true, Method: method, Params: params}
	var scope struct {
		ThreadID string `json:"threadId"`
	}
	_ = json.Unmarshal(params, &scope)
	r.router.Observe(n, r.root)
	var out []Event
	for _, ev := range codexreader.Normalize(n) {
		if ev.ProviderConversationID == "" {
			ev.ProviderConversationID = scope.ThreadID
		}
		out = append(out, r.router.Route(r.root, ev.ProviderConversationID, ev)...)
	}
	return append(out, r.router.Release()...)
}

// Launch is the item that started a subagent's thread, or "" when none is known.
func (r *Reader) Launch(threadID string) string { return r.router.Launch(threadID) }

// Form is a question form with the rules for answering it.
type Form = codexreader.Form

// ParseForm reads the params of a request_user_input call.
func ParseForm(params json.RawMessage) (Form, error) { return codexreader.ParseAnyForm(params) }

// ParseAsyncForm reads the question in an agent message that does not wait.
func ParseAsyncForm(method string, params json.RawMessage) (Form, bool) {
	return codexreader.ParseAsyncForm(codexreader.Notification{Method: method, Params: params})
}

// Reply is a person's answer as Codex takes it. An answer the form does not
// allow is still in it, next to an error.
func Reply(form Form, action string, content map[string]any) (any, error) {
	return form.Reply(ports.ChatInputResponse{Action: ports.ChatInputAction(action), Content: content})
}
