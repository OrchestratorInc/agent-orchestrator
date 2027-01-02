package ports

import "context"

// NativeCheckpointVerifier resolves owned hook observations against provider
// ancestry after the source controller has conclusively stopped. An unresolved
// witness returns ErrChatHistoryUnsettled, never an inferred text-only boundary.
type NativeCheckpointVerifier interface {
	VerifyNativeCheckpoint(context.Context, NativeCheckpointRequest) (NativeCheckpointBoundary, error)
}

// NativeCheckpointRequest uses the same provider identity/config as resume.
type NativeCheckpointRequest struct {
	ProviderConversationID string
	Env                    map[string]string
	Evidence               string
}

// NativeCheckpointBoundary must match one completed replay turn, including its
// native user UUID. It does not replace AO's durable timeline high-water gate.
type NativeCheckpointBoundary struct {
	UserMessageID string
	UserText      string
	AssistantText string
	// Interrupted means the newest turn, the boundary's or a note after it, has
	// no settled answer: Esc, or a turn cut off. Replayed text is not
	// compared: what was cut short, and any filler the provider adds after it,
	// varies with timing.
	Interrupted bool
}

// UnansweredNativeTailError holds Boundary once the settle window passes with the turn unfinished.
type UnansweredNativeTailError struct{ Boundary NativeCheckpointBoundary }

func (e *UnansweredNativeTailError) Error() string {
	return "native tail never finished: " + e.Unwrap().Error()
}

func (e *UnansweredNativeTailError) Unwrap() error {
	return &ChatHistoryUnsettledError{Dimensions: []ChatHistoryMismatchDimension{ChatHistoryMismatchUnsettledBoundary}}
}
