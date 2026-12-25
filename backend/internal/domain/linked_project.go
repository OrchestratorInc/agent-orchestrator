package domain

import "time"

// PlaceCloud is the place of a session that runs in AO Cloud. Every other
// place is a computer's host id.
const PlaceCloud = "cloud"

// SessionRef names one session. A computer's session ids are unique on that
// computer only.
type SessionRef struct {
	Place     string `json:"place"`
	SessionID string `json:"sessionId"`
}

// SessionCard is what a place tells the other places about one of its
// sessions. It is the whole of what leaves this computer, so it is always
// filled field by field and never copied from a session row.
type SessionCard struct {
	ID           string                   `json:"id"`
	Kind         SessionKind              `json:"kind"`
	Title        string                   `json:"title"`
	Harness      string                   `json:"harness"`
	Status       string                   `json:"status"`
	Ended        bool                     `json:"ended,omitempty"`
	Branch       string                   `json:"branch,omitempty"`
	PullRequests []SessionCardPullRequest `json:"pullRequests,omitempty"`
	Parent       *SessionRef              `json:"parent,omitempty"`
	// StartedByUser marks a worker without a parent that the user started
	// themselves: the project's orchestrator is not woken by its reports.
	StartedByUser bool               `json:"startedByUser,omitempty"`
	Place         string             `json:"place"`
	LastReport    *SessionCardReport `json:"lastReport,omitempty"`
	CreatedAt     time.Time          `json:"createdAt"`
	UpdatedAt     time.Time          `json:"updatedAt"`
}

// SessionCardPullRequest is a pull request on a SessionCard.
type SessionCardPullRequest struct {
	URL    string `json:"url"`
	Number int    `json:"number"`
	State  string `json:"state"`
}

// SessionCardReport is the latest report of the session on a SessionCard.
type SessionCardReport struct {
	ID    string    `json:"id"`
	State string    `json:"state"`
	Text  string    `json:"text"`
	At    time.Time `json:"at"`
}

// HandledRemoteReport is the last report of a remote session that this computer
// dealt with.
type HandledRemoteReport struct {
	ID        string
	State     ReportState
	Text      string
	At        time.Time
	HandledAt time.Time
}

// RemoteSession is a session of a linked project in another place, as that
// place last described it.
type RemoteSession struct {
	SessionCard
	PlaceName string     `json:"placeName"`
	SyncedAt  *time.Time `json:"syncedAt,omitempty"`
	Reachable bool       `json:"reachable"`
	// ReportsHere is true for a worker whose reports go to the project's
	// orchestrator on this computer.
	ReportsHere bool                 `json:"reportsHere,omitempty"`
	Handled     *HandledRemoteReport `json:"-"`
}

// Where says where the session runs.
func (r RemoteSession) Where() string {
	if r.Place == PlaceCloud {
		return "in " + r.PlaceName
	}
	return "on " + r.PlaceName
}

// UsersOwn reports a worker the user started themselves in another place. One
// that this computer started on another looks the same there, but not in Cloud.
func (r RemoteSession) UsersOwn() bool {
	return r.Kind == KindWorker && r.StartedByUser && (!r.ReportsHere || r.Place == PlaceCloud)
}

// Working reports a session that is known to be at work now.
func (r RemoteSession) Working() bool {
	return r.Reachable && !r.Ended && r.Status == string(StatusWorking)
}

// NewReport returns the session's latest report when this computer has not
// dealt with it, or with a later one, yet.
func (r RemoteSession) NewReport() *SessionCardReport {
	if r.Handled != nil && r.LastReport != nil && (r.Handled.ID == r.LastReport.ID || r.LastReport.At.Before(r.Handled.At)) {
		return nil
	}
	return r.LastReport
}

// ProjectComputer is a computer linked to the same Cloud project.
type ProjectComputer struct {
	HostID         string     `json:"hostId"`
	Label          string     `json:"label"`
	LocalProjectID string     `json:"localProjectId"`
	LinkedAt       time.Time  `json:"linkedAt"`
	LastSyncedAt   *time.Time `json:"lastSyncedAt,omitempty"`
}

// ProjectLink says that a local project is a Cloud project, as AO Cloud last
// answered. AO Cloud holds the link; this record only follows it.
type ProjectLink struct {
	ProjectID      ProjectID
	OrgID          string
	CloudProjectID string
	// SentRevision numbers the last session list sent; SentHash is its
	// content, empty until AO Cloud confirmed that list.
	SentRevision int64
	SentHash     string
	// Version is AO Cloud's name for the cards stored here.
	Version   string
	Computers []ProjectComputer
	SyncAfter time.Duration
	LinkedAt  time.Time
	SyncedAt  time.Time
}

// ProjectMessageResult is how a message from another place ended here.
type ProjectMessageResult string

// The results; ProjectMessageDelivering is a message taken but not finished.
const (
	ProjectMessageDelivering ProjectMessageResult = ""
	ProjectMessageDelivered  ProjectMessageResult = "delivered"
	ProjectMessageRefused    ProjectMessageResult = "refused"
)
