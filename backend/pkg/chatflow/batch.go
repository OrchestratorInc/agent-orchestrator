package chatflow

import (
	"slices"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorv2"
)

// QueuedBatchIDs returns the durable turn identities of a batch.
func QueuedBatchIDs(batch []domain.QueuedTurn) []string {
	ids := make([]string, 0, len(batch))
	for _, queued := range batch {
		ids = append(ids, queued.TurnID)
	}
	return ids
}

// DrainRun retains the desktop chat contract.
//
// drainRun is how many queued messages, from the front, the next turn takes:
// everything waiting goes as one input, the user's typed messages included
// (the claim puts those first, see domain.TypedFirst). It stops before a message sent to
// another agent, which waits for its switch.
func DrainRun(queue []domain.QueuedTurn) int {
	if len(queue) == 0 {
		return 0
	}
	n := 1
	for n < len(queue) && queue[n].ProviderSwitchJSON == "" {
		n++
	}
	return n
}

// TypedByUser reports a queued message authored by the user.
func TypedByUser(q domain.QueuedTurn) bool {
	return domain.UserSentMessage(q.Origin, q.SenderSessionID, q.AuthoredByUser)
}

// ResumesUser retains the desktop chat contract.
//
// resumesUser reports the user's earlier request, sent again after a newer message stopped it.
func ResumesUser(q domain.QueuedTurn) bool {
	return !TypedByUser(q) && strings.HasSuffix(q.Text, Resumed)
}

// UserRun retains the desktop chat contract.
//
// userRun is how many leading messages a turn takes: the user's own go without what waits behind them, and an earlier
// request of theirs goes alone, since the user sees that turn's reply.
func UserRun(queue []domain.QueuedTurn) int {
	if len(queue) > 0 && ResumesUser(queue[0]) {
		return 1
	}
	if i := slices.IndexFunc(queue, func(q domain.QueuedTurn) bool { return !TypedByUser(q) }); i > 0 {
		return i
	}
	return len(queue)
}

// Resumed marks a user request resumed after an internal interruption.
const Resumed = "\n\n" + orchestratorv2.ResumeNote

// Redelivered marks background input redelivered after an internal interruption.
const Redelivered = "\n\n" + orchestratorv2.RedeliveredNote
