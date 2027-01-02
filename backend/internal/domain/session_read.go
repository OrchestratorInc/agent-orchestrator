package domain

import "time"

// SessionReadState is how far the person has read a session: when its agent
// last finished a reply, and the reply position a client reported as read.
type SessionReadState struct {
	ReplyAt time.Time
	ReadAt  time.Time
}

// Unread reports a reply that no client has read yet.
func (r SessionReadState) Unread() bool {
	return !r.ReplyAt.IsZero() && r.ReplyAt.After(r.ReadAt)
}
