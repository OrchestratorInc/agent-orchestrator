package domain

import "time"

// WorkerTurn is a worker's latest agent turn: when it started and, once over, when it ended.
type WorkerTurn struct {
	SessionID SessionID
	StartedAt time.Time
	EndedAt   time.Time
}
