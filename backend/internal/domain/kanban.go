package domain

import "github.com/aoagents/agent-orchestrator/backend/pkg/contract"

// KanbanColumn is the derived delivery-lifecycle placement of a session:
// building, validating, needs_attention, ready (to merge), finished, or
// archive. needs_review is no longer emitted.
type KanbanColumn = contract.KanbanColumn

// Kanban columns.
const (
	KanbanBuilding       = contract.KanbanBuilding
	KanbanValidating     = contract.KanbanValidating
	KanbanNeedsAttention = contract.KanbanNeedsAttention
	KanbanNeedsReview    = contract.KanbanNeedsReview
	KanbanReady          = contract.KanbanReady
	KanbanFinished       = contract.KanbanFinished
	KanbanArchive        = contract.KanbanArchive
)

// DisplayStatus is the phrase shown inside a session's Kanban column: what is
// happening right now at the stage the column already placed it in.
type DisplayStatus = contract.DisplayStatus

// KanbanPresentation is a session's derived board presentation: its column plus
// the display status derived inside that column.
type KanbanPresentation = contract.KanbanPresentation
