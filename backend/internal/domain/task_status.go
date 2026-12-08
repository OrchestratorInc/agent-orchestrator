package domain

import "time"

// TaskAssignment records that an orchestrator's turn spawned a worker or sent
// it work.
type TaskAssignment struct {
	ParentTurnID string
	Worker       SessionID
	Parent       SessionID
	AssignedAt   time.Time
}

// TaskTurn is the part of a Chat turn that task status reads.
type TaskTurn struct {
	ID           string
	State        TurnState
	ErrorMessage string
	FailureCode  string
	RequestedAt  time.Time
	StartedAt    time.Time
	CompletedAt  time.Time
	RetryOf      string
	PromotedTo   string
}

// TaskTurnSender is one user message of a turn: who put it there.
type TaskTurnSender struct {
	TurnID          string
	Origin          MessageOrigin
	AuthoredByUser  bool
	SenderSessionID string
	ClientMessageID string
}
