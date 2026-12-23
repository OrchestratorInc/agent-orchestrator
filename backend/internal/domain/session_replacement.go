package domain

import "time"

// SessionReplacement links a session to the older session whose worktree and
// branch it took over after the older session could not resume.
type SessionReplacement struct {
	NewSessionID SessionID
	OldSessionID SessionID
	CreatedAt    time.Time
}
