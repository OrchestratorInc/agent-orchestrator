package domain

import "time"

// SessionReadState is how far the person has read a session: when its agent
// last finished a reply, the reply position a client reported as read, and when a
// client last had the session on screen.
type SessionReadState struct {
	ReplyAt  time.Time
	ReadAt   time.Time
	ViewedAt time.Time
}

// Unread reports a reply that no client has read yet.
func (r SessionReadState) Unread() bool {
	return !r.ReplyAt.IsZero() && r.ReplyAt.After(r.ReadAt)
}
