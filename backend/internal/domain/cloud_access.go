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
	OrgID       string    `json:"orgId"`
	Name        string    `json:"name"`
	ProjectName string    `json:"projectName"`
	Request     string    `json:"request"`
	AskedAt     time.Time `json:"askedAt"`
	// OutsideFeedback is AO Cloud's mark for the newest feedback someone else gave this session, or "". An allowed session asks again when it changes.
	OutsideFeedback string `json:"outsideFeedback"`
}
