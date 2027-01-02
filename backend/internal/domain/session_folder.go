package domain

import "time"

// SessionFolder groups sessions in their project's list. It changes nothing about the sessions.
type SessionFolder struct {
	ID        string
	ProjectID ProjectID
	Name      string
	// CreatedBy is the agent session that made the folder, or empty when the user did.
	CreatedBy  SessionID
	CreatedAt  time.Time
	SessionIDs []SessionID
}
