package linkedproject

import (
	"context"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// ControlPlane is AO Cloud as this computer reaches it, with the computer's own
// credential.
type ControlPlane interface {
	// Account identifies the account link the credential belongs to, empty when
	// there is none. ready is false while the computer is not connected.
	Account() (link string, ready bool)
	// Connected says that the app connected this computer for its projects. It
	// does so only where AO Cloud links them.
	Connected() bool
	Sync(ctx context.Context, in SyncInput) (SyncAnswer, error)
	Send(ctx context.Context, in MessageInput) (MessageReceipt, error)
}

// ErrUnsupported is an AO Cloud that does not link projects to computers.
var ErrUnsupported = errors.New("AO Cloud does not link projects to computers")

// ErrNotListed means that no account in AO Cloud lists this computer under its
// sign-in: it was removed, or its sign-in is not listed yet.
var ErrNotListed = errors.New("AO Cloud does not list this computer")

// featureOnlyIfWalled says that this daemon obeys Message.OnlyIfWalled.
const featureOnlyIfWalled = "only-if-walled"

// SyncInput is the body of syncRemoteHostProjects.
type SyncInput struct {
	Projects []ProjectInput   `json:"projects"`
	Features []string         `json:"features"`
	Handled  []HandledMessage `json:"handled,omitempty"`
}

// ProjectInput is what this computer says about one linked project.
type ProjectInput struct {
	LocalProjectID domain.ProjectID `json:"localProjectId"`
	Revision       int64            `json:"revision"`
	// Sessions is nil when nothing changed since Revision.
	Sessions *[]domain.SessionCard `json:"sessions,omitempty"`
	Have     string                `json:"have,omitempty"`
	Missing  bool                  `json:"missing,omitempty"`
}

// HandledMessage tells AO Cloud how a message ended here.
type HandledMessage struct {
	ID     string                      `json:"id"`
	Result domain.ProjectMessageResult `json:"result"`
	Reason string                      `json:"reason,omitempty"`
}

// SyncAnswer is the answer of syncRemoteHostProjects.
type SyncAnswer struct {
	Projects         []ProjectAnswer `json:"projects"`
	SyncAfterSeconds int             `json:"syncAfterSeconds"`
}

func (a SyncAnswer) syncAfter() time.Duration {
	if a.SyncAfterSeconds <= 0 {
		return defaultSyncAfter
	}
	return time.Duration(a.SyncAfterSeconds) * time.Second
}

// ProjectAnswer is what the other places have for one linked project.
type ProjectAnswer struct {
	LocalProjectID domain.ProjectID         `json:"localProjectId"`
	Status         string                   `json:"status"`
	Reason         string                   `json:"reason"`
	OrgID          string                   `json:"orgId"`
	ProjectID      string                   `json:"projectId"`
	Revision       int64                    `json:"revision"`
	Version        string                   `json:"version"`
	Computers      []domain.ProjectComputer `json:"computers"`
	// Sessions is nil when the cards this computer has are current.
	Sessions []domain.SessionCard `json:"sessions"`
	Messages []Message            `json:"messages"`
}

const (
	linkOK = "ok"
	// linkGone is the only status that ends a link.
	linkGone = "not_linked"
)

// Message is a message waiting for a session on this computer.
type Message struct {
	ID        string        `json:"id"`
	To        string        `json:"to"`
	From      MessageSender `json:"from"`
	Text      string        `json:"text"`
	CreatedAt time.Time     `json:"createdAt"`
	// OnlyIfWalled refuses it unless To still runs walled for the Cloud session that sent it.
	OnlyIfWalled bool `json:"onlyIfWalled"`
}

// MessageSender is who sent a Message.
type MessageSender struct {
	Place     string `json:"place"`
	SessionID string `json:"sessionId"`
	Title     string `json:"title"`
}

// MessageInput is the body of sendRemoteHostProjectMessage.
type MessageInput struct {
	LocalProjectID domain.ProjectID  `json:"localProjectId"`
	From           domain.SessionID  `json:"from,omitempty"`
	To             domain.SessionRef `json:"to"`
	Text           string            `json:"text"`
	IdempotencyKey string            `json:"idempotencyKey"`
}

// MessageReceipt says where a sent message is now.
type MessageReceipt struct {
	ID     string `json:"id"`
	State  string `json:"state"`
	TurnID string `json:"turnId"`
}
