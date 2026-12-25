package domain

import "time"

// CloudAccessState is the owner's answer to a Cloud session that asked to use this computer.
type CloudAccessState string

// The answers. Waiting means the owner has not answered.
const (
	CloudAccessWaiting CloudAccessState = "waiting"
	CloudAccessAllowed CloudAccessState = "allowed"
	CloudAccessDenied  CloudAccessState = "denied"
)

// CloudAccessRequest is a Cloud session's ask to use this computer.
type CloudAccessRequest struct {
	SessionID   string    `json:"sessionId"`
	Name        string    `json:"name"`
	ProjectName string    `json:"projectName"`
	Request     string    `json:"request"`
	AskedAt     time.Time `json:"askedAt"`
	// AskedAgain means the owner allowed this session before someone else's feedback reached it.
	AskedAgain bool `json:"askedAgain"`
	// OutsideFeedback is AO Cloud's mark for the newest of that feedback. An allowed session asks again when it changes.
	OutsideFeedback string `json:"-"`
}
