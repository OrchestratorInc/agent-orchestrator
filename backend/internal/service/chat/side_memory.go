package chat

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var (
	// ErrSideClosed indicates that a side is closed or has a stale generation.
	ErrSideClosed = errors.New("side chat is closed")
	// ErrSideLaunchUnclaimed indicates that no desktop launch owns the side state.
	ErrSideLaunchUnclaimed = errors.New("desktop launch has not claimed side chats")
	// ErrSideIdempotencyConflict indicates that a request key was reused for another question.
	ErrSideIdempotencyConflict = errors.New("side request key belongs to another question")
)

// memorySideStore is deliberately process-local. Electron owns recovery across
// supervised daemon restarts; AO never writes side transcripts or drafts to DB.
type memorySideStore struct {
	mu             sync.Mutex
	runID          string
	closed         map[string]bool
	sides          map[string]domain.SideConversation
	createKeys     map[sideCreateIdentity]string
	turns          map[string][]domain.SideTurn
	messages       map[string][]domain.SideMessage
	activities     map[string][]domain.SideActivity
	drafts         map[string]string
	hostCleanup    map[string]domain.SideConversation
	hostStopped    map[string]bool
	cleanup        map[string]domain.SideProviderCleanup
	cleanupEpoch   map[string]uint64
	completedForks map[string]string
}

type sideCreateIdentity struct {
	session domain.SessionID
	key     string
}

// SideRecoveryRecord travels only between the daemon and Electron main process.
// Electron holds it in RAM for this desktop launch and never writes it to disk.
type SideRecoveryRecord struct {
	CleanupOnly         bool                    `json:"cleanupOnly,omitempty"`
	HostStopped         bool                    `json:"hostStopped,omitempty"`
	PolicyVersion       int                     `json:"policyVersion"`
	BoundaryTurnID      string                  `json:"boundaryTurnId,omitempty"`
	BoundaryState       string                  `json:"boundaryState,omitempty"`
	MessageProviderIDs  map[string]string       `json:"messageProviderIds,omitempty"`
	ActivityProviderIDs map[string]string       `json:"activityProviderIds,omitempty"`
	DecisionData        map[string][][]byte     `json:"decisionData,omitempty"`
	SourceProviderID    string                  `json:"sourceProviderId"`
	LaunchConfig        json.RawMessage         `json:"launchConfig"`
	CreateKey           string                  `json:"createKey"`
	Side                domain.SideConversation `json:"side"`
	ProviderHostID      string                  `json:"providerHostId"`
	ProviderForkID      string                  `json:"providerForkId"`
	NativeAnchorID      string                  `json:"nativeAnchorId"`
	Harness             domain.AgentHarness     `json:"harness"`
	Generation          string                  `json:"generation"`
	ReferenceContext    string                  `json:"referenceContext"`
	ReferencePending    bool                    `json:"referencePending"`
	SeedHistory         string                  `json:"seedHistory"`
	Turns               []SideRecoveryTurn      `json:"turns"`
	Messages            []domain.SideMessage    `json:"messages"`
	Activities          []domain.SideActivity   `json:"activities"`
	Draft               string                  `json:"draft"`
}

// SideRecoveryTurn pairs a recoverable side turn with its structured content.
type SideRecoveryTurn struct {
	Model             string               `json:"model,omitempty"`
	Effort            string               `json:"effort,omitempty"`
	SettingsFrozen    bool                 `json:"settingsFrozen,omitempty"`
	DispatchAttempt   int                  `json:"dispatchAttempt,omitempty"`
	ProviderTurnID    string               `json:"providerTurnId,omitempty"`
	ReferenceContexts []string             `json:"referenceContexts"`
	Turn              domain.SideTurn      `json:"turn"`
	Content           []domain.SideContent `json:"content,omitempty"`
}

func (m *memorySideStore) export(runID string) []SideRecoveryRecord {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []SideRecoveryRecord{}
	for id, side := range m.sides {
		if side.AppRunID != runID || side.ClosedAt != nil {
			continue
		}
		turns := make([]SideRecoveryTurn, 0, len(m.turns[id]))
		for _, turn := range m.turns[id] {
			turns = append(turns, SideRecoveryTurn{Turn: turn, Model: turn.Model, Effort: turn.Effort, SettingsFrozen: turn.SettingsFrozen, DispatchAttempt: turn.DispatchAttempt, ProviderTurnID: turn.ProviderTurnID, Content: turn.Content, ReferenceContexts: sideReferenceContexts(turn.References)})
		}
		messageIDs, activityIDs, decisions := map[string]string{}, map[string]string{}, map[string][][]byte{}
		for _, message := range m.messages[id] {
			messageIDs[message.ID] = message.ProviderItemID
		}
		for _, activity := range m.activities[id] {
			activityIDs[activity.ID] = activity.ProviderItemID
			for _, decision := range activity.Decisions {
				decisions[activity.ID] = append(decisions[activity.ID], decision.Raw)
			}
		}
		out = append(out, SideRecoveryRecord{PolicyVersion: side.PolicyVersion, BoundaryTurnID: side.BoundaryTurnID, BoundaryState: side.BoundaryState, MessageProviderIDs: messageIDs, ActivityProviderIDs: activityIDs, DecisionData: decisions, Side: side, SourceProviderID: side.SourceProviderID, LaunchConfig: side.LaunchConfig, CreateKey: side.CreateKey, ProviderHostID: side.ProviderHostID,
			ProviderForkID: side.ProviderForkID, NativeAnchorID: side.NativeAnchorID,
			Harness: side.Harness, Generation: side.Generation,
			ReferenceContext: side.ReferenceContext, ReferencePending: side.ReferencePending, SeedHistory: side.SeedHistory,
			Turns:      turns,
			Messages:   append([]domain.SideMessage(nil), m.messages[id]...),
			Activities: append([]domain.SideActivity(nil), m.activities[id]...), Draft: m.drafts[id]})
	}
	for _, side := range m.hostCleanup {
		if _, open := m.sides[side.ID]; open {
			continue
		}
		if side.AppRunID == runID {
			out = append(out, SideRecoveryRecord{CleanupOnly: true, Harness: side.Harness, HostStopped: m.hostStopped[side.ID], Side: side, ProviderHostID: side.ProviderHostID, ProviderForkID: side.ProviderForkID})
		}
	}
	return out
}

func (m *memorySideStore) recover(runID string, records []SideRecoveryRecord, now time.Time) ([]domain.SideConversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if runID == "" || runID != m.runID {
		return nil, ErrSideLaunchUnclaimed
	}
	seenIDs := map[string]bool{}
	alreadyRestored := map[string]bool{}
	created := []domain.SideConversation{}
	for _, record := range records {
		side := record.Side
		if side.ID == "" || side.MainConversationID == "" || record.ProviderHostID != "btw-"+runID+"-"+side.ID || (record.ProviderForkID == "" && side.State == "ready") || seenIDs[side.ID] {
			return nil, ErrSideUnavailable
		}
		seenIDs[side.ID] = true
		if m.closed[side.ID] {
			if pending, exists := m.hostCleanup[side.ID]; exists && record.CleanupOnly && pending.ProviderForkID != "" && record.ProviderForkID != "" && pending.ProviderForkID != record.ProviderForkID {
				return nil, ErrSideUnavailable
			}
			continue
		}
		for _, existing := range m.sides {
			if existing.ID == side.ID && existing.ClosedAt == nil {
				if existing.ID != side.ID || existing.Generation != record.Generation ||
					existing.ProviderHostID != record.ProviderHostID || existing.ProviderForkID != record.ProviderForkID {
					return nil, ErrSideUnavailable
				}
				alreadyRestored[side.ID] = true
			}
		}
	}
	for _, record := range records {
		side := record.Side
		if record.CleanupOnly {
			if alreadyRestored[side.ID] {
				return nil, ErrSideUnavailable
			}
			previous, pending := m.hostCleanup[side.ID]
			if m.closed[side.ID] && !pending {
				continue // Cleanup already drained in this daemon; an old replay cannot recreate it.
			}
			side.AppRunID = runID
			side.Harness = record.Harness
			side.ProviderHostID, side.ProviderForkID = record.ProviderHostID, record.ProviderForkID
			if pending && previous.ProviderForkID != "" && side.ProviderForkID == "" {
				side.ProviderForkID = previous.ProviderForkID
			}
			if !pending || previous.ProviderForkID != side.ProviderForkID {
				m.cleanupEpoch[side.ID]++
			}
			m.hostCleanup[side.ID] = side
			m.hostStopped[side.ID] = m.hostStopped[side.ID] || record.HostStopped
			m.closed[side.ID] = true
			if side.ProviderForkID != "" {
				m.cleanup[side.ProviderForkID] = domain.SideProviderCleanup{ForkID: side.ProviderForkID, SessionID: side.SessionID, Harness: side.Harness}
			}
			continue
		}
		if m.closed[side.ID] || alreadyRestored[side.ID] {
			continue
		}
		side.SourceProviderID = record.SourceProviderID
		side.LaunchConfig = bytes.TrimSpace(record.LaunchConfig)
		if bytes.Equal(side.LaunchConfig, []byte("null")) {
			side.LaunchConfig = nil
		}
		side.CreateKey = record.CreateKey
		side.AppRunID = runID
		side.ProviderHostID = record.ProviderHostID
		side.ProviderForkID = record.ProviderForkID
		side.NativeAnchorID = record.NativeAnchorID
		side.Harness = record.Harness
		side.Generation = record.Generation
		side.ReferenceContext = record.ReferenceContext
		side.ReferencePending = record.ReferencePending
		side.SeedHistory = record.SeedHistory
		side.PolicyVersion = record.PolicyVersion
		side.BoundaryTurnID = record.BoundaryTurnID
		side.BoundaryState = record.BoundaryState
		unused := side.State == "draft" && side.OpeningTurnID == "" && len(record.Turns) == 0 && len(side.LaunchConfig) == 0
		// A pre-dispatch receipt in an older snapshot may already have reached the
		// lost daemon. Do not reinterpret it as a fresh Send with newer context.
		var draft struct {
			PendingDelivery json.RawMessage `json:"pendingDelivery"`
		}
		_ = json.Unmarshal([]byte(record.Draft), &draft)
		uncertainOpening := false
		if side.OpeningTurnID != "" {
			// Electron's last snapshot can predate dispatch. Knowing the child
			// identity alone does not prove its queued first question was unsent.
			uncertainOpening = true
			for _, item := range record.Turns {
				if item.Turn.ID == side.OpeningTurnID {
					uncertainOpening = item.Turn.State == "queued" || item.Turn.State == "running" && item.ProviderTurnID == ""
					break
				}
			}
		}
		pendingDelivery := bytes.TrimSpace(draft.PendingDelivery)
		if unused && (len(pendingDelivery) == 0 || bytes.Equal(pendingDelivery, []byte("null"))) {
			side.State = "draft"
		} else if side.ProviderForkID == "" {
			side.State = "failed"
			side.ErrorMessage = "Side opening was interrupted; close and reopen it."
			if unused || side.OpeningTurnID != "" {
				side.ErrorMessage = ErrSidePolicyRecreate.Error()
				side.RecreateRequired = true
			}
		} else {
			side.State = "recovering"
		}
		if uncertainOpening || side.RecreateRequired || side.PolicyVersion != sidePolicyVersion || side.BoundaryState == "uncertain" || side.BoundaryState == "pending" {
			side.State = "failed"
			side.ErrorMessage = ErrSidePolicyRecreate.Error()
			side.RecreateRequired = true
		}
		side.UpdatedAt = now
		m.sides[side.ID] = side
		m.turns[side.ID] = make([]domain.SideTurn, 0, len(record.Turns))
		for _, item := range record.Turns {
			item.Turn.Model, item.Turn.Effort, item.Turn.SettingsFrozen = item.Model, item.Effort, item.SettingsFrozen
			item.Turn.DispatchAttempt = item.DispatchAttempt
			item.Turn.Content = item.Content
			item.Turn.ProviderTurnID = item.ProviderTurnID
			for i := range item.Turn.References {
				if i < len(item.ReferenceContexts) {
					item.Turn.References[i].Context = item.ReferenceContexts[i]
				}
			}
			m.turns[side.ID] = append(m.turns[side.ID], item.Turn)
		}
		for i := range m.turns[side.ID] {
			if m.turns[side.ID][i].State == "running" && m.turns[side.ID][i].ProviderTurnID == "" {
				m.turns[side.ID][i].State = "failed"
				m.turns[side.ID][i].ErrorMessage = "Daemon restarted; retry this turn."
				m.turns[side.ID][i].CompletedAt = &now
			}
		}
		m.messages[side.ID] = append([]domain.SideMessage(nil), record.Messages...)
		m.activities[side.ID] = append([]domain.SideActivity(nil), record.Activities...)
		for i := range m.messages[side.ID] {
			message := &m.messages[side.ID][i]
			message.ProviderItemID = record.MessageProviderIDs[message.ID]
		}
		for i := range m.activities[side.ID] {
			activity := &m.activities[side.ID][i]
			activity.ProviderItemID = record.ActivityProviderIDs[activity.ID]
			for j := range activity.Decisions {
				if j < len(record.DecisionData[activity.ID]) {
					activity.Decisions[j].Raw = record.DecisionData[activity.ID][j]
				}
			}
		}
		m.drafts[side.ID] = record.Draft
		if side.ProviderForkID != "" {
			m.cleanup[side.ProviderForkID] = domain.SideProviderCleanup{ForkID: side.ProviderForkID, SessionID: side.SessionID, Harness: side.Harness}
		}
		if side.RecreateRequired && side.ProviderForkID != "" {
			m.hostCleanup[side.ID] = side
		}
		created = append(created, side)
	}
	return created, nil
}

func newMemorySideStore() *memorySideStore {
	return &memorySideStore{hostCleanup: map[string]domain.SideConversation{}, hostStopped: map[string]bool{}, closed: map[string]bool{}, sides: map[string]domain.SideConversation{}, createKeys: map[sideCreateIdentity]string{}, turns: map[string][]domain.SideTurn{}, messages: map[string][]domain.SideMessage{}, activities: map[string][]domain.SideActivity{}, drafts: map[string]string{}, cleanup: map[string]domain.SideProviderCleanup{}, cleanupEpoch: map[string]uint64{}, completedForks: map[string]string{}}
}

func (m *memorySideStore) ClaimSideLaunch(_ context.Context, runID string, _ time.Time) ([]domain.SideConversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if runID == "" {
		return nil, ErrSideLaunchUnclaimed
	}
	if m.runID == runID {
		return nil, nil
	}
	retired := make([]domain.SideConversation, 0, len(m.sides))
	for _, side := range m.sides {
		retired = append(retired, side)
	}
	m.runID = runID
	m.closed = map[string]bool{}
	m.sides = map[string]domain.SideConversation{}
	m.createKeys = map[sideCreateIdentity]string{}
	m.turns = map[string][]domain.SideTurn{}
	m.messages = map[string][]domain.SideMessage{}
	m.activities = map[string][]domain.SideActivity{}
	m.drafts = map[string]string{}
	return retired, nil
}
func (m *memorySideStore) RecoverInterruptedSideTurns(_ context.Context, runID string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.runID != runID {
		return nil
	}
	for id, turns := range m.turns {
		for i := range turns {
			if turns[i].State == "running" {
				turns[i].State = "failed"
				turns[i].ErrorMessage = "Daemon restarted; retry this turn."
				turns[i].CompletedAt = &now
			}
		}
		m.turns[id] = turns
	}
	return nil
}
func (m *memorySideStore) CreateSideConversation(_ context.Context, side domain.SideConversation) (domain.SideConversation, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if side.AppRunID == "" || side.AppRunID != m.runID {
		return domain.SideConversation{}, false, ErrSideLaunchUnclaimed
	}
	if id, ok := m.createKeys[sideCreateIdentity{side.SessionID, side.CreateKey}]; ok {
		current, exists := m.sides[id]
		if !exists || current.ClosedAt != nil {
			return domain.SideConversation{}, false, ErrSideClosed
		}
		return current, false, nil
	}
	for _, current := range m.sides {
		if current.MainConversationID == side.MainConversationID && current.ClosedAt == nil && ((side.CreateKey != "" && current.CreateKey == side.CreateKey) || (side.State != "draft" && !side.ForceNew && current.AnchorTurnID == side.AnchorTurnID)) {
			if side.CreateKey != "" && side.CreateKey != current.CreateKey {
				m.createKeys[sideCreateIdentity{side.SessionID, side.CreateKey}] = current.ID
			}
			return current, false, nil
		}
	}
	if !side.ManualLabel {
		largest, open := 1, false
		for _, current := range m.sides {
			if current.SessionID == side.SessionID && current.ClosedAt == nil {
				open = true
				largest = max(largest, sideChatNumber(current.Label))
			}
		}
		side.Label = "Side Chat"
		if open {
			side.Label = fmt.Sprintf("Side Chat %d", largest+1)
		}
	}
	m.sides[side.ID] = side
	return side, true, nil
}

// Remember request aliases when anchor reuse returns a side created by another
// request. A retry must find that same destination even after the main advances.
func (m *memorySideStore) SideConversationByCreateKey(_ context.Context, session domain.SessionID, runID, key string) (domain.SideConversation, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if runID != m.runID {
		return domain.SideConversation{}, false, ErrSideLaunchUnclaimed
	}
	if id, ok := m.createKeys[sideCreateIdentity{session, key}]; ok {
		side, exists := m.sides[id]
		if !exists || side.ClosedAt != nil {
			return domain.SideConversation{}, false, ErrSideClosed
		}
		return side, true, nil
	}
	// Primary keys are restored by the existing desktop recovery contract.
	for _, side := range m.sides {
		if side.SessionID == session && side.AppRunID == runID && side.ClosedAt == nil && side.CreateKey == key {
			return side, true, nil
		}
	}
	return domain.SideConversation{}, false, nil
}

// maxSideChatNumber keeps a renamed tab's huge number from overflowing the next one.
const maxSideChatNumber = 1_000_000

func sideChatNumber(label string) int {
	if label == "Side Chat" {
		return 1
	}
	if !strings.HasPrefix(label, "Side Chat ") {
		return 0
	}
	number, err := strconv.Atoi(strings.TrimPrefix(label, "Side Chat "))
	if err != nil || number < 1 || number > maxSideChatNumber {
		return 0
	}
	return number
}
func (m *memorySideStore) SideConversation(_ context.Context, id string) (domain.SideConversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, ok := m.sides[id]
	if !ok || side.ClosedAt != nil {
		return side, ErrSideClosed
	}
	return side, nil
}
func (m *memorySideStore) sideByHostID(hostID string) (domain.SideConversation, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, side := range m.sides {
		if side.ProviderHostID == hostID && side.ClosedAt == nil {
			return side, true
		}
	}
	return domain.SideConversation{}, false
}
func (m *memorySideStore) ListSideConversations(_ context.Context, session domain.SessionID, runID string) ([]domain.SideConversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []domain.SideConversation{}
	for _, side := range m.sides {
		if side.SessionID == session && side.AppRunID == runID && side.ClosedAt == nil {
			out = append(out, side)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].ID < out[j].ID
		}
		return out[i].CreatedAt.Before(out[j].CreatedAt)
	})
	return out, nil
}
func (m *memorySideStore) ListOpenSidesForRun(_ context.Context, runID string) ([]domain.SideConversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []domain.SideConversation{}
	for _, side := range m.sides {
		if side.AppRunID == runID && side.ClosedAt == nil {
			out = append(out, side)
		}
	}
	return out, nil
}
func (m *memorySideStore) updateSide(id, generation string, fn func(*domain.SideConversation)) error {
	side, ok := m.sides[id]
	if !ok || side.ClosedAt != nil || (generation != "" && side.Generation != generation) {
		return ErrSideClosed
	}
	fn(&side)
	m.sides[id] = side
	return nil
}
func (m *memorySideStore) SetSideRecovering(_ context.Context, id, generation string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(id, generation, func(side *domain.SideConversation) {
		side.State = "recovering"
		side.ErrorMessage = ""
		side.RecreateRequired = false
		side.UpdatedAt = now
	})
}
func (m *memorySideStore) SetSideReady(_ context.Context, id, generation, providerID string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(id, generation, func(s *domain.SideConversation) {
		s.State = "ready"
		s.ErrorMessage = ""
		s.RecreateRequired = false
		s.ProviderForkID = providerID
		s.UpdatedAt = now
	})
}
func (m *memorySideStore) SetSideReconstructed(_ context.Context, id, generation string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(id, generation, func(side *domain.SideConversation) {
		side.ContextMode = "reconstructed"
		side.UpdatedAt = now
	})
}
func (m *memorySideStore) RegisterSideFork(_ context.Context, id, generation, providerID string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(id, generation, func(s *domain.SideConversation) {
		s.ProviderForkID = providerID
		s.UpdatedAt = now
		m.cleanup[providerID] = domain.SideProviderCleanup{ForkID: providerID, SessionID: s.SessionID, Harness: s.Harness}
	})
}
func (m *memorySideStore) SetSideFailed(_ context.Context, id, generation, message string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(id, generation, func(s *domain.SideConversation) {
		if s.BoundaryState == "pending" {
			s.BoundaryState = "uncertain"
		}
		s.State = "failed"
		s.ErrorMessage = message
		s.RecreateRequired = strings.HasPrefix(message, ErrSidePolicyRecreate.Error())
		s.UpdatedAt = now
		if s.RecreateRequired && s.ProviderForkID != "" {
			m.hostCleanup[id] = *s
		}
	})
}
func (m *memorySideStore) CloseSideConversation(_ context.Context, id string, now time.Time) (domain.SideConversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, ok := m.sides[id]
	if !ok || side.ClosedAt != nil {
		return side, ErrSideClosed
	}
	m.closed[id] = true
	if side.State != "draft" || side.OpeningTurnID != "" {
		m.hostCleanup[id] = side
		m.cleanupEpoch[id]++
	}
	side.ClosedAt = &now
	side.Generation = ""
	delete(m.sides, id)
	delete(m.turns, id)
	delete(m.messages, id)
	delete(m.activities, id)
	delete(m.drafts, id)
	return side, nil
}
func (m *memorySideStore) SideHostCleanupPending(context.Context) []domain.SideConversation {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]domain.SideConversation, 0, len(m.hostCleanup))
	for _, side := range m.hostCleanup {
		if !m.hostStopped[side.ID] {
			out = append(out, side)
		}
	}
	return out
}
func (m *memorySideStore) CompleteSideHostCleanup(_ context.Context, id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.hostStopped[id] = true
	if side, ok := m.hostCleanup[id]; ok && side.ProviderForkID == "" {
		delete(m.hostCleanup, id)
		delete(m.hostStopped, id)
	}
}
func (m *memorySideStore) CompleteSideProviderCleanup(_ context.Context, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for sideID, side := range m.hostCleanup {
		if side.ProviderForkID == id {
			m.completedForks[sideID] = id
			delete(m.hostCleanup, sideID)
			delete(m.hostStopped, sideID)
		}
	}
	for sideID, side := range m.sides {
		if side.ProviderForkID == id && side.State == "failed" && side.RecreateRequired {
			side.ProviderForkID = ""
			m.sides[sideID] = side
		}
	}
	delete(m.cleanup, id)
	return nil
}
func (m *memorySideStore) SideProviderCleanupPending(_ context.Context) ([]domain.SideProviderCleanup, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	openForks := make(map[string]bool, len(m.sides))
	for _, side := range m.sides {
		if side.ClosedAt == nil && side.ProviderForkID != "" && (side.State != "failed" || !side.RecreateRequired) {
			openForks[side.ProviderForkID] = true
		}
	}
	out := make([]domain.SideProviderCleanup, 0, len(m.cleanup))
	for _, item := range m.cleanup {
		hostPending := false
		for _, side := range m.hostCleanup {
			if side.ProviderForkID == item.ForkID && !m.hostStopped[side.ID] {
				hostPending = true
			}
		}
		if !openForks[item.ForkID] && !hostPending {
			out = append(out, item)
		}
	}
	return out, nil
}
func (m *memorySideStore) ReserveSideTurn(_ context.Context, turn domain.SideTurn, runID string) (domain.SideTurn, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.reserveSideTurn(turn, runID)
}

// Freeze the startup and accept its first turn under the same lock. Closing or
// a competing submission cannot leave a partially prepared side behind.
func (m *memorySideStore) ReserveSideStart(ctx context.Context, prepared domain.SideConversation, turn domain.SideTurn, runID string) (domain.SideTurn, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return domain.SideTurn{}, err
	}
	current, ok := m.sides[prepared.ID]
	if !ok || current.Generation != prepared.Generation || current.AppRunID != runID || current.ClosedAt != nil {
		return domain.SideTurn{}, ErrSideClosed
	}
	if current.State != "draft" || len(m.turns[current.ID]) != 0 {
		return domain.SideTurn{}, ErrSideNotReady
	}
	prepared.Label, prepared.ManualLabel = current.Label, current.ManualLabel
	prepared.OpeningTurnID, prepared.OpeningStartedAt = turn.ID, &turn.CreatedAt
	m.sides[current.ID] = prepared
	accepted, _, err := m.reserveSideTurn(turn, runID)
	if err != nil {
		m.sides[current.ID] = current
	}
	return accepted, err
}

// Caller holds m.mu.
func (m *memorySideStore) reserveSideTurn(turn domain.SideTurn, runID string) (domain.SideTurn, bool, error) {
	side, ok := m.sides[turn.SideID]
	if !ok || side.ClosedAt != nil || side.AppRunID != runID {
		return domain.SideTurn{}, false, ErrSideClosed
	}
	for _, existing := range m.turns[turn.SideID] {
		if existing.ClientMessageID == turn.ClientMessageID {
			if existing.Text != turn.Text || !reflect.DeepEqual(existing.Content, turn.Content) || !reflect.DeepEqual(existing.References, turn.References) {
				return domain.SideTurn{}, false, ErrSideIdempotencyConflict
			}
			return existing, false, nil
		}
	}
	if side.State != "ready" && side.State != "opening" {
		return domain.SideTurn{}, false, ErrSideNotReady
	}
	if len(m.turns[side.ID]) == 0 && !side.ManualLabel {
		if label := NormalizeTitle(strings.TrimSpace(turn.Text)); label != "" {
			side.Label = label
			side.UpdatedAt = turn.CreatedAt
		}
	}
	side.ReferencePending = false
	m.sides[side.ID] = side
	turn.Model, turn.Effort, turn.SettingsFrozen = side.Model, side.Effort, true
	turn.State = "queued"
	m.turns[turn.SideID] = append(m.turns[turn.SideID], turn)
	m.messages[turn.SideID] = append(m.messages[turn.SideID], domain.SideMessage{
		ID: turn.ID + "-user", SideID: turn.SideID, TurnID: turn.ID, Role: "user", Text: turn.Text,
		Sequence: int64(len(m.messages[turn.SideID]) + 1), CreatedAt: turn.CreatedAt, UpdatedAt: turn.CreatedAt,
	})
	return turn, true, nil
}
func (m *memorySideStore) ClaimNextSideTurn(_ context.Context, runID string, excluded map[string]bool, now time.Time) (domain.SideTurn, domain.SideConversation, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var chosen domain.SideTurn
	var side domain.SideConversation
	found := false
	for id, turns := range m.turns {
		current, ok := m.sides[id]
		if !ok || current.AppRunID != runID || current.State != "ready" || excluded[id] {
			continue
		}
		busy := false
		for _, turn := range turns {
			if turn.State == "running" {
				busy = true
				break
			}
		}
		if busy {
			continue
		}
		for _, turn := range turns {
			if turn.State == "queued" && (!found || turn.CreatedAt.Before(chosen.CreatedAt)) {
				chosen, side, found = turn, current, true
			}
		}
	}
	if !found {
		return chosen, side, false, nil
	}
	for i := range m.turns[side.ID] {
		if m.turns[side.ID][i].ID == chosen.ID {
			m.turns[side.ID][i].State = "running"
			m.turns[side.ID][i].StartedAt = &now
			chosen = m.turns[side.ID][i]
			break
		}
	}
	return chosen, side, true, nil
}
func (m *memorySideStore) SettleSideTurn(_ context.Context, sideID, turnID, generation, state, providerID, message string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, ok := m.sides[sideID]
	if !ok || side.Generation != generation {
		return ErrSideClosed
	}
	for i := range m.turns[sideID] {
		if m.turns[sideID][i].ID != turnID {
			continue
		}
		turn := &m.turns[sideID][i]
		turn.State = state
		turn.ProviderTurnID = providerID
		turn.ErrorMessage = message
		turn.CompletedAt = &now
		return nil
	}
	return ErrSideClosed
}
func (m *memorySideStore) SetSideTurnArtifacts(_ context.Context, sideID, turnID, generation string, files []domain.ConversationTurnArtifact) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if side, ok := m.sides[sideID]; !ok || side.Generation != generation {
		return ErrSideClosed
	}
	for i := range m.turns[sideID] {
		turn := &m.turns[sideID][i]
		if turn.ID != turnID {
			continue
		}
		// A retry reuses the turn, so files from its earlier attempt stay on it.
		merged := slices.Clone(turn.Artifacts)
		for _, file := range files {
			if !slices.ContainsFunc(merged, func(kept domain.ConversationTurnArtifact) bool { return kept.Path == file.Path }) {
				merged = append(merged, file)
			}
		}
		turn.Artifacts = merged
		return nil
	}
	return ErrSideClosed
}
func (m *memorySideStore) RequeueSideTurn(_ context.Context, sideID, turnID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.turns[sideID] {
		if m.turns[sideID][i].ID == turnID {
			m.turns[sideID][i].State = "queued"
			return nil
		}
	}
	return ErrSideClosed
}
func (m *memorySideStore) RetrySideTurn(_ context.Context, sideID, turnID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.turns[sideID] {
		turn := &m.turns[sideID][i]
		if turn.ID != turnID || turn.State != "failed" {
			continue
		}
		if turn.ProviderTurnID != "" {
			turn.RetryOfTurnID = turn.ID
		}
		turn.DispatchAttempt++
		turn.ProviderTurnID = ""
		turn.State = "queued"
		turn.ErrorMessage = ""
		turn.StartedAt, turn.CompletedAt = nil, nil
		return nil
	}
	return ErrSideClosed
}
func (m *memorySideStore) UpdateSideSettings(_ context.Context, id, model, effort string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(id, "", func(s *domain.SideConversation) { s.Model = model; s.Effort = effort; s.UpdatedAt = now })
}
func (m *memorySideStore) EditQueuedSideTurn(_ context.Context, sideID, turnID, text string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.turns[sideID] {
		if m.turns[sideID][i].ID == turnID && m.turns[sideID][i].State == "queued" {
			m.turns[sideID][i].Text = text
			for j := range m.messages[sideID] {
				if m.messages[sideID][j].TurnID == turnID && m.messages[sideID][j].Role == "user" {
					m.messages[sideID][j].Text = text
				}
			}
			return nil
		}
	}
	return ErrSideClosed
}
func (m *memorySideStore) SideTurn(_ context.Context, sideID, turnID string) (domain.SideTurn, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, turn := range m.turns[sideID] {
		if turn.ID == turnID {
			return turn, nil
		}
	}
	return domain.SideTurn{}, ErrSideClosed
}
func (m *memorySideStore) SideTurns(_ context.Context, sideID string, before time.Time, limit int) ([]domain.SideTurn, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	turns := append([]domain.SideTurn{}, m.turns[sideID]...)
	sort.SliceStable(turns, func(i, j int) bool { return turns[i].CreatedAt.Before(turns[j].CreatedAt) })
	if !before.IsZero() {
		filtered := turns[:0]
		for _, turn := range turns {
			if turn.CreatedAt.Before(before) {
				filtered = append(filtered, turn)
			}
		}
		turns = filtered
	}
	if limit <= 0 || limit > len(turns) {
		limit = len(turns)
	}
	more := len(turns) > limit
	return append([]domain.SideTurn{}, turns[len(turns)-limit:]...), more, nil
}
func (m *memorySideStore) UpsertSideMessage(_ context.Context, msg domain.SideMessage, generation string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, ok := m.sides[msg.SideID]
	if !ok || side.Generation != generation {
		return ErrSideClosed
	}
	for i := range m.messages[msg.SideID] {
		if m.messages[msg.SideID][i].ID != msg.ID {
			continue
		}
		previous := m.messages[msg.SideID][i]
		msg.Revision = previous.Revision
		if previous.Text != msg.Text || previous.Streaming != msg.Streaming {
			msg.Revision++
		}
		msg.Sequence = m.messages[msg.SideID][i].Sequence
		msg.CreatedAt = m.messages[msg.SideID][i].CreatedAt
		m.messages[msg.SideID][i] = msg
		return nil
	}
	msg.Sequence = int64(len(m.messages[msg.SideID]) + 1)
	msg.Revision = 1
	m.messages[msg.SideID] = append(m.messages[msg.SideID], msg)
	return nil
}
func (m *memorySideStore) SideMessages(_ context.Context, sideID string, turnIDs []string) ([]domain.SideMessage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	set := map[string]bool{}
	for _, id := range turnIDs {
		set[id] = true
	}
	out := []domain.SideMessage{}
	for _, msg := range m.messages[sideID] {
		if turnIDs == nil || set[msg.TurnID] {
			out = append(out, msg)
		}
	}
	return out, nil
}
func (m *memorySideStore) UpsertSideActivity(sideID, generation string, activity domain.SideActivity) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, ok := m.sides[sideID]
	if !ok || side.Generation != generation {
		return ErrSideClosed
	}
	for i := range m.activities[sideID] {
		if m.activities[sideID][i].ID != activity.ID {
			continue
		}
		old := m.activities[sideID][i]
		if activity.Status == "running" && old.Status != "running" && old.Status != "pending" {
			activity.Status = old.Status
		}
		if activity.Kind == "system" && old.Kind != "" {
			activity.Kind = old.Kind
		}
		if len(activity.Detail) == 0 {
			activity.Detail = old.Detail
		}
		if activity.Summary == "" {
			activity.Summary = old.Summary
		}
		if activity.RequestID == "" {
			activity.RequestID = old.RequestID
		}
		if len(activity.Decisions) == 0 {
			activity.Decisions = old.Decisions
		}
		if activity.Input == nil {
			activity.Input = old.Input
		}
		activity.CreatedAt = old.CreatedAt
		m.activities[sideID][i] = activity
		return nil
	}
	m.activities[sideID] = append(m.activities[sideID], activity)
	return nil
}
func (m *memorySideStore) SideActivities(sideID string, turnIDs []string) []domain.SideActivity {
	m.mu.Lock()
	defer m.mu.Unlock()
	set := map[string]bool{}
	for _, id := range turnIDs {
		set[id] = true
	}
	out := []domain.SideActivity{}
	for _, item := range m.activities[sideID] {
		if set[item.TurnID] {
			out = append(out, item)
		}
	}
	return out
}
func (m *memorySideStore) SideApproval(sideID, requestID string) (domain.SideActivity, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, item := range m.activities[sideID] {
		if item.RequestID == requestID && item.Kind == "approval" && item.Status == "pending" {
			return item, nil
		}
	}
	return domain.SideActivity{}, ports.ErrChatRequestNotPending
}
func (m *memorySideStore) SideInput(sideID, requestID string) (domain.SideActivity, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, item := range m.activities[sideID] {
		if item.RequestID == requestID && item.Kind == "user_input" && item.Status == "pending" {
			return item, nil
		}
	}
	return domain.SideActivity{}, ports.ErrChatRequestNotPending
}
func (m *memorySideStore) SetSideDraft(_ context.Context, sideID, runID, content string, _ time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, ok := m.sides[sideID]
	if !ok || side.AppRunID != runID {
		return ErrSideClosed
	}
	m.drafts[sideID] = content
	return nil
}
func (m *memorySideStore) SideDraft(_ context.Context, sideID string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.drafts[sideID], nil
}
func (m *memorySideStore) SetSideReference(_ context.Context, sideID string, ref ports.ChatExcerptReference, selection, contextText string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(sideID, "", func(s *domain.SideConversation) {
		s.SelectedText = selection
		s.ReferenceContext = contextText
		s.ReferencePending = true
		s.SourceMessageID = ref.MessageID
		s.SourceRevision = ref.Revision
		s.UpdatedAt = now
	})
}

func (m *memorySideStore) RenameSide(_ context.Context, id, label string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, ok := m.sides[id]
	if !ok || side.ClosedAt != nil {
		return ErrSideClosed
	}
	side.Label, side.ManualLabel, side.UpdatedAt = label, true, now
	m.sides[id] = side
	return nil
}
func (m *memorySideStore) CancelSideTurn(_ context.Context, sideID, turnID string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.turns[sideID] {
		turn := &m.turns[sideID][i]
		if turn.ID == turnID {
			if turn.State != "queued" {
				return ErrSideQuestionInvalid
			}
			turn.State = "cancelled"
			turn.CompletedAt = &now
			return nil
		}
	}
	return ErrSideClosed
}

func sideReferenceContexts(refs []domain.SideReference) []string {
	out := make([]string, len(refs))
	for i, ref := range refs {
		out[i] = ref.Context
	}
	return out
}

// SetSideTurnProviderID records acceptance before streaming or deferred execution starts.
func (m *memorySideStore) SetSideTurnProviderID(_ context.Context, sideID, turnID, generation, providerID string) error {
	if providerID == "" {
		return ErrSidePolicyRecreate
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	side, ok := m.sides[sideID]
	if !ok || side.Generation != generation {
		return ErrSideClosed
	}
	for i := range m.turns[sideID] {
		turn := &m.turns[sideID][i]
		if turn.ID == turnID && turn.State == "running" {
			turn.ProviderTurnID = providerID
			if side.BoundaryTurnID == turnID {
				side.BoundaryState = "delivered"
				m.sides[sideID] = side
			}
			return nil
		}
	}
	return ErrSideClosed
}

// PrepareSideBoundary records the first delivery before provider I/O. An
// unacknowledged boundary is never replayed into a possibly accepted history.
func (m *memorySideStore) PrepareSideBoundary(_ context.Context, sideID, turnID, generation string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, ok := m.sides[sideID]
	if !ok || side.ClosedAt != nil || side.Generation != generation {
		return false, ErrSideClosed
	}
	if side.PolicyVersion != sidePolicyVersion {
		return false, ErrSidePolicyRecreate
	}
	switch side.BoundaryState {
	case "delivered":
		return false, nil
	case "":
		side.BoundaryTurnID, side.BoundaryState = turnID, "pending"
		m.sides[sideID] = side
		return true, nil
	default:
		return false, ErrSidePolicyRecreate
	}
}
