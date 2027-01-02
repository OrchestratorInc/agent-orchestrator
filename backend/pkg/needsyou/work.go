package needsyou

import (
	"slices"
	"time"
)

// ChatWork is what a worker's chat says about who its work is for.
type ChatWork struct {
	// Turns are the turns that began, in order.
	Turns []ChatWorkTurn
	// UserWrote is when the user last wrote, or when that reached the worker if later. UserWaits is set while a message of theirs is queued.
	UserWrote time.Time
	UserWaits bool
	// LastWrote is the same for the user or an orchestrator.
	LastWrote time.Time
}

// ChatWorkTurn is who a turn's messages are from. A turn without any goes on with earlier work, as when a background command finishes.
type ChatWorkTurn struct {
	StartedAt    time.Time
	User         bool
	Orchestrator bool
	Automatic    bool
}

// ForOrchestrator reports whether what the worker did at a time was not for the user, who has not written to it since. It is
// false when nothing says so. A turn that goes on with earlier work is for whoever last asked for some.
func (w ChatWork) ForOrchestrator(at time.Time) bool {
	if w.UserWaits || w.UserWrote.After(at) {
		return false
	}
	current := true
	for _, turn := range slices.Backward(w.Turns) {
		if turn.StartedAt.After(at) {
			continue
		}
		if turn.User {
			return false
		}
		if turn.Orchestrator || (turn.Automatic && current) {
			return true
		}
		current = false
	}
	return false
}
