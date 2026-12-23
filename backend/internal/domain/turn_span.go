package domain

import "time"

// TurnSpan is when one turn of a session ran. EndedAt is zero while no end was recorded.
type TurnSpan struct {
	SessionID SessionID
	StartedAt time.Time
	EndedAt   time.Time
}
