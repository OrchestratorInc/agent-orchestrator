package chat

import (
	"context"
	"encoding/json"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// SideArchive keeps side chats across daemon restarts.
type SideArchive interface {
	ListSideChats(context.Context, domain.SessionID) ([]domain.SideChatRecord, error)
	ListUnfinishedSideChats(context.Context) ([]domain.SideChatRecord, error)
	GetSideChat(context.Context, string) (domain.SideChatRecord, bool, error)
	ListSideChatItems(context.Context, string) ([]domain.SideChatItem, error)
	GetSideChatDraft(context.Context, string) ([]byte, error)
	SaveSideChat(context.Context, domain.SideChatRecord, []domain.SideChatItem) error
	SaveSideChatItems(context.Context, string, []domain.SideChatItem) error
	DeleteSideChat(context.Context, string) error
}

// The saved types add the fields that the domain types hide from the API.
type savedSide struct {
	domain.SideConversation
	PolicyVersion    int
	BoundaryTurnID   string          `json:",omitempty"`
	BoundaryState    string          `json:",omitempty"`
	SourceProviderID string          `json:",omitempty"`
	ForceNew         bool            `json:",omitempty"`
	LaunchConfig     json.RawMessage `json:",omitempty"`
	CreateKey        string
	ProviderHostID   string
	ProviderForkID   string `json:",omitempty"`
	NativeAnchorID   string `json:",omitempty"`
	SeedHistory      string `json:",omitempty"`
	Harness          domain.AgentHarness
	Generation       string
}

type savedSideTurn struct {
	domain.SideTurn
	Content           []domain.SideContent `json:",omitempty"`
	ReferenceContexts []string             `json:",omitempty"`
	DispatchAttempt   int                  `json:",omitempty"`
	Model             string               `json:",omitempty"`
	Effort            string               `json:",omitempty"`
	SettingsFrozen    bool                 `json:",omitempty"`
	ProviderTurnID    string               `json:",omitempty"`
}

type savedSideMessage struct {
	domain.SideMessage
	ProviderItemID string `json:",omitempty"`
}

type savedSideActivity struct {
	domain.SideActivity
	ProviderItemID string   `json:",omitempty"`
	DecisionData   [][]byte `json:",omitempty"`
}

func encodeSide(side domain.SideConversation) (domain.SideChatRecord, error) {
	body, err := json.Marshal(savedSide{SideConversation: side, PolicyVersion: side.PolicyVersion,
		BoundaryTurnID: side.BoundaryTurnID, BoundaryState: side.BoundaryState, SourceProviderID: side.SourceProviderID,
		ForceNew: side.ForceNew, LaunchConfig: side.LaunchConfig, CreateKey: side.CreateKey,
		ProviderHostID: side.ProviderHostID, ProviderForkID: side.ProviderForkID, NativeAnchorID: side.NativeAnchorID,
		SeedHistory: side.SeedHistory,
		Harness:     side.Harness, Generation: side.Generation})
	if err != nil {
		return domain.SideChatRecord{}, errors.Errorf("encode side chat %s: %w", side.ID, err)
	}
	return domain.SideChatRecord{ID: side.ID, SessionID: side.SessionID, Closed: side.ClosedAt != nil, Body: body}, nil
}

func decodeSide(rec domain.SideChatRecord) (domain.SideConversation, error) {
	var saved savedSide
	if err := json.Unmarshal(rec.Body, &saved); err != nil {
		return domain.SideConversation{}, errors.Errorf("decode side chat %s: %w", rec.ID, err)
	}
	side := saved.SideConversation
	side.PolicyVersion, side.BoundaryTurnID, side.BoundaryState = saved.PolicyVersion, saved.BoundaryTurnID, saved.BoundaryState
	side.SourceProviderID, side.ForceNew, side.LaunchConfig = saved.SourceProviderID, saved.ForceNew, saved.LaunchConfig
	side.CreateKey, side.ProviderHostID, side.ProviderForkID = saved.CreateKey, saved.ProviderHostID, saved.ProviderForkID
	side.NativeAnchorID, side.SeedHistory, side.Harness, side.Generation = saved.NativeAnchorID, saved.SeedHistory, saved.Harness, saved.Generation
	side.HasWork = rec.HasWork
	return side, nil
}

func encodeSideItem(kind domain.SideChatItemKind, id string, position int, state string, value any) (domain.SideChatItem, error) {
	body, err := json.Marshal(value)
	if err != nil {
		return domain.SideChatItem{}, errors.Errorf("encode side chat %s %s: %w", kind, id, err)
	}
	return domain.SideChatItem{Kind: kind, ID: id, Position: int64(position), State: state, Body: body}, nil
}

func encodeSideTurn(position int, turn domain.SideTurn) (domain.SideChatItem, error) {
	saved := savedSideTurn{SideTurn: turn, Content: turn.Content, DispatchAttempt: turn.DispatchAttempt,
		Model: turn.Model, Effort: turn.Effort, SettingsFrozen: turn.SettingsFrozen, ProviderTurnID: turn.ProviderTurnID}
	for _, ref := range turn.References {
		saved.ReferenceContexts = append(saved.ReferenceContexts, ref.Context)
	}
	return encodeSideItem(domain.SideChatItemTurn, turn.ID, position, turn.State, saved)
}

func encodeSideMessage(position int, message domain.SideMessage) (domain.SideChatItem, error) {
	return encodeSideItem(domain.SideChatItemMessage, message.ID, position, "",
		savedSideMessage{SideMessage: message, ProviderItemID: message.ProviderItemID})
}

func encodeSideActivity(position int, activity domain.SideActivity) (domain.SideChatItem, error) {
	saved := savedSideActivity{SideActivity: activity, ProviderItemID: activity.ProviderItemID}
	for _, decision := range activity.Decisions {
		saved.DecisionData = append(saved.DecisionData, decision.Raw)
	}
	return encodeSideItem(domain.SideChatItemActivity, activity.ID, position, "", saved)
}

func decodeSideTurn(body []byte) (domain.SideTurn, error) {
	var saved savedSideTurn
	err := json.Unmarshal(body, &saved)
	turn := saved.SideTurn
	turn.Content, turn.DispatchAttempt, turn.Model, turn.Effort = saved.Content, saved.DispatchAttempt, saved.Model, saved.Effort
	turn.SettingsFrozen, turn.ProviderTurnID = saved.SettingsFrozen, saved.ProviderTurnID
	for i := range min(len(turn.References), len(saved.ReferenceContexts)) {
		turn.References[i].Context = saved.ReferenceContexts[i]
	}
	return turn, err
}

func decodeSideMessage(body []byte) (domain.SideMessage, error) {
	var saved savedSideMessage
	err := json.Unmarshal(body, &saved)
	saved.SideMessage.ProviderItemID = saved.ProviderItemID
	return saved.SideMessage, err
}

func decodeSideActivity(body []byte) (domain.SideActivity, error) {
	var saved savedSideActivity
	err := json.Unmarshal(body, &saved)
	saved.SideActivity.ProviderItemID = saved.ProviderItemID
	for i := range min(len(saved.Decisions), len(saved.DecisionData)) {
		saved.Decisions[i].Raw = saved.DecisionData[i]
	}
	return saved.SideActivity, err
}

// frozenSideConfig is the part of the main chat's launch that a side keeps from
// its first question. It must hold no environment or tool server settings:
// those can carry credentials and are read from the main chat at each start.
type frozenSideConfig struct {
	DataDir               string
	WorkspacePath         string
	Permissions           domain.PermissionMode
	ReadOnly              bool
	NoFileEdits           bool `json:",omitempty"`
	SystemPrompt          string
	AdditionalDirectories []string
}
