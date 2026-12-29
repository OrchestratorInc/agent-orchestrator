package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"time"
)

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

// CloudTaskAction is what an approved Cloud task does on this computer.
type CloudTaskAction string

// The actions the owner approves one at a time.
const (
	CloudTaskStart   CloudTaskAction = "start"
	CloudTaskMessage CloudTaskAction = "message"
)

// CloudTask is everything that decides what a Cloud session's task does on one computer.
type CloudTask struct {
	Action         CloudTaskAction
	HostID         string
	CloudSessionID string
	// Target is the project of a start and the session of a message.
	Target      string
	Kind        string
	Harness     string
	Mode        string
	Model       string
	Effort      string
	Branch      string
	DisplayName string
	Text        string
}

// Digest names the task. AO Cloud computes the same one for the task its owner allowed.
func (t CloudTask) Digest() string {
	fields, _ := json.Marshal([]string{"ao-cloud-task/v1", string(t.Action), t.HostID, t.CloudSessionID, t.Target,
		t.Kind, t.Harness, t.Mode, t.Model, t.Effort, t.Branch, t.DisplayName, t.Text})
	sum := sha256.Sum256(fields)
	return hex.EncodeToString(sum[:])
}

// CloudTaskApproval is the owner's answer to one exact task, as AO Cloud sends it with the task.
type CloudTaskApproval struct {
	ID        string    `json:"id" minLength:"1" maxLength:"128"`
	HostID    string    `json:"hostId" maxLength:"128"`
	Digest    string    `json:"digest" minLength:"64" maxLength:"64"`
	RequestID string    `json:"requestId" minLength:"1" maxLength:"128"`
	ExpiresAt time.Time `json:"expiresAt"`
}

// CloudSignInState is whether this machine is signed in to the account it is linked to.
type CloudSignInState string

// The sign-in states. Unknown means the machine was linked before it kept its owner.
const (
	CloudSignInSignedIn     CloudSignInState = "signed_in"
	CloudSignInSignedOut    CloudSignInState = "signed_out"
	CloudSignInOtherAccount CloudSignInState = "other_account"
	CloudSignInUnknown      CloudSignInState = "unknown"
)

// CloudSignInOutcome is how the newest sign-in asked for from another device went, or "" for none.
type CloudSignInOutcome string

// The outcomes of a sign-in.
const (
	CloudSignInPending      CloudSignInOutcome = "pending"
	CloudSignInDone         CloudSignInOutcome = "done"
	CloudSignInWrongAccount CloudSignInOutcome = "wrong_account"
	CloudSignInExpired      CloudSignInOutcome = "expired"
	CloudSignInFailed       CloudSignInOutcome = "failed"
)

// CloudSignInLink is the sign-in provider's link and the code its page must show.
type CloudSignInLink struct {
	URL       string    `json:"url"`
	Code      string    `json:"code"`
	ExpiresAt time.Time `json:"expiresAt"`
}
