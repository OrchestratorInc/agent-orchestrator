package chat

import (
	"context"
	"fmt"
	"log/slog"
	"maps"
	"reflect"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

var (
	// ErrSideClosed indicates that a side is closed or has a stale generation.
	ErrSideClosed = errors.New("side chat is closed")
	// ErrSideIdempotencyConflict indicates that a request key was reused for another question.
	ErrSideIdempotencyConflict = errors.New("side request key belongs to another question")
)

const (
	sideOpeningInterrupted = "Side opening was interrupted; retry the connection."
	sideAnswerInterrupted  = "The answer was interrupted; retry the question."
	sideAnswerStopped      = "Stopped."
)

// sideFlushInterval groups the writes of a streaming answer.
const sideFlushInterval = 250 * time.Millisecond

// sideSaveRetry is the wait after a failed write.
const sideSaveRetry = time.Second

// sideStore holds the side chats in use and writes each change to the archive
// before showing it. Transcripts are read from the archive on first use.
type sideStore struct {
	mu             sync.Mutex
	archive        SideArchive
	sides          map[string]domain.SideConversation
	listed         map[domain.SessionID]bool
	loaded         map[string]bool
	createKeys     map[sideCreateIdentity]string
	turns          map[string][]domain.SideTurn
	messages       map[string][]domain.SideMessage
	activities     map[string][]domain.SideActivity
	unsaved        map[string]map[sideItemKey]bool
	flushTimer     *time.Timer
	drafts         map[string]string
	cleanup        map[string]domain.SideConversation
	hostStopped    map[string]bool
	completedForks map[string]string
}

type sideItemKey struct {
	kind domain.SideChatItemKind
	id   string
}

type sideCreateIdentity struct {
	session domain.SessionID
	key     string
}

func newSideStore(archive SideArchive) *sideStore {
	return &sideStore{archive: archive, sides: map[string]domain.SideConversation{}, listed: map[domain.SessionID]bool{}, loaded: map[string]bool{},
		createKeys: map[sideCreateIdentity]string{}, turns: map[string][]domain.SideTurn{}, messages: map[string][]domain.SideMessage{},
		activities: map[string][]domain.SideActivity{}, unsaved: map[string]map[sideItemKey]bool{}, drafts: map[string]string{},
		cleanup: map[string]domain.SideConversation{}, hostStopped: map[string]bool{}, completedForks: map[string]string{}}
}

// adopt brings a saved side into memory. No provider is connected to it, so a
// connection state left by the previous daemon no longer holds.
func (m *sideStore) adopt(rec domain.SideChatRecord) (domain.SideConversation, error) {
	side, err := decodeSide(rec)
	if err != nil {
		return side, err
	}
	if rec.Closed {
		side.ClosedAt = &side.UpdatedAt
		m.cleanup[side.ID] = side
		return side, nil
	}
	disconnectSide(&side, sideOpeningInterrupted)
	m.sides[side.ID] = side
	if side.RecreateRequired && side.ProviderForkID != "" {
		m.cleanup[side.ID] = side
	}
	return side, nil
}

func disconnectSide(side *domain.SideConversation, openingMessage string) {
	switch side.State {
	case "recovering":
		side.State = "ready"
	case "opening":
		side.State, side.ErrorMessage = "failed", openingMessage
	}
	if side.BoundaryState == "pending" {
		side.BoundaryState = "uncertain"
	}
	if side.BoundaryState == "uncertain" || side.PolicyVersion != sidePolicyVersion {
		side.State, side.ErrorMessage, side.RecreateRequired = "failed", ErrSidePolicyRecreate.Error(), true
	}
}

// find returns an open side without its transcript. Caller holds m.mu.
func (m *sideStore) find(ctx context.Context, id string) (domain.SideConversation, error) {
	if side, ok := m.sides[id]; ok {
		return side, nil
	}
	if side, ok := m.cleanup[id]; ok || m.archive == nil {
		return side, ErrSideClosed
	}
	rec, found, err := m.archive.GetSideChat(ctx, id)
	if err != nil {
		return domain.SideConversation{}, err
	}
	if !found {
		return domain.SideConversation{}, ErrSideClosed
	}
	side, err := m.adopt(rec)
	if err == nil && rec.Closed {
		err = ErrSideClosed
	}
	return side, err
}

// load returns an open side with its transcript in memory. Caller holds m.mu.
func (m *sideStore) load(ctx context.Context, id string) (domain.SideConversation, error) {
	side, err := m.find(ctx, id)
	if err != nil || m.archive == nil || m.loaded[id] {
		return side, err
	}
	items, err := m.archive.ListSideChatItems(ctx, id)
	if err != nil {
		return side, err
	}
	var turns []domain.SideTurn
	var messages []domain.SideMessage
	var activities []domain.SideActivity
	for _, item := range items {
		switch item.Kind {
		case domain.SideChatItemTurn:
			var turn domain.SideTurn
			turn, err = decodeSideTurn(item.Body)
			turns = append(turns, turn)
		case domain.SideChatItemMessage:
			var message domain.SideMessage
			message, err = decodeSideMessage(item.Body)
			messages = append(messages, message)
		case domain.SideChatItemActivity:
			var activity domain.SideActivity
			activity, err = decodeSideActivity(item.Body)
			activities = append(activities, activity)
		}
		if err != nil {
			return side, errors.Errorf("decode side chat %s %s %s: %w", id, item.Kind, item.ID, err)
		}
	}
	m.turns[id], m.messages[id], m.activities[id], m.loaded[id] = turns, messages, activities, true
	for i := range turns {
		if turns[i].State == "running" && turns[i].ProviderTurnID == "" {
			turns[i] = m.settled(id, turns[i], "failed", "", sideAnswerInterrupted, time.Now().UTC())
			m.markUnsaved(id, domain.SideChatItemTurn, turns[i].ID)
		}
	}
	m.closeOrphanedRequests(id)
	return side, nil
}

// closeOrphanedRequests ends the open requests of finished answers. Only the
// provider process that asked could take the reply.
func (m *sideStore) closeOrphanedRequests(id string) {
	for i := range m.activities[id] {
		item := &m.activities[id][i]
		if item.Status != "pending" || slices.ContainsFunc(m.turns[id], func(turn domain.SideTurn) bool { return turn.ID == item.TurnID && turn.State == "running" }) {
			continue
		}
		item.Status = "failed"
		m.markUnsaved(id, domain.SideChatItemActivity, item.ID)
	}
}

func (m *sideStore) loadSession(ctx context.Context, session domain.SessionID) error {
	if m.archive == nil || m.listed[session] {
		return nil
	}
	records, err := m.archive.ListSideChats(ctx, session)
	if err != nil {
		return err
	}
	for _, rec := range records {
		if _, known := m.sides[rec.ID]; known {
			continue
		}
		if _, closing := m.cleanup[rec.ID]; closing {
			continue
		}
		if _, err := m.adopt(rec); err != nil {
			return err
		}
	}
	m.listed[session] = true
	return nil
}

// Unfinished returns the open sides with queued or running questions and takes
// over the cleanup of closed ones.
func (m *sideStore) Unfinished(ctx context.Context) ([]domain.SideConversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.archive == nil {
		return nil, nil
	}
	records, err := m.archive.ListUnfinishedSideChats(ctx)
	if err != nil {
		return nil, err
	}
	var out []domain.SideConversation
	var failures []error
	for _, rec := range records {
		if _, pending := m.cleanup[rec.ID]; rec.Closed && pending {
			continue
		}
		side, err := m.load(ctx, rec.ID)
		if err == nil {
			out = append(out, side)
		} else if !errors.Is(err, ErrSideClosed) {
			failures = append(failures, err)
		}
	}
	return out, errors.Join(failures...)
}

// saveSide writes a side with its changed turns, then shows them. Caller holds m.mu.
func (m *sideStore) saveSide(ctx context.Context, side domain.SideConversation, turns ...domain.SideTurn) error {
	if m.archive != nil {
		rec, err := encodeSide(side)
		if err != nil {
			return err
		}
		items, err := m.items(side.ID, turns)
		if err != nil {
			return err
		}
		if err := m.archive.SaveSideChat(ctx, rec, items); err != nil {
			return err
		}
		delete(m.unsaved, side.ID)
	}
	m.sides[side.ID] = side
	m.showTurns(side.ID, turns)
	return nil
}

func (m *sideStore) saveTurn(ctx context.Context, id string, turn domain.SideTurn) error {
	if m.archive != nil {
		items, err := m.items(id, []domain.SideTurn{turn})
		if err != nil {
			return err
		}
		if err := m.archive.SaveSideChatItems(ctx, id, items); err != nil {
			return err
		}
		delete(m.unsaved, id)
	}
	m.showTurns(id, []domain.SideTurn{turn})
	return nil
}

func (m *sideStore) showTurns(id string, turns []domain.SideTurn) {
	for _, turn := range turns {
		if i := m.turnIndex(id, turn.ID); i >= 0 {
			m.turns[id][i] = turn
		} else {
			m.turns[id] = append(m.turns[id], turn)
		}
	}
}

func (m *sideStore) turnIndex(id, turnID string) int {
	return slices.IndexFunc(m.turns[id], func(turn domain.SideTurn) bool { return turn.ID == turnID })
}

// items encodes the given turns together with everything still unsaved.
func (m *sideStore) items(id string, turns []domain.SideTurn) ([]domain.SideChatItem, error) {
	unsaved := m.unsaved[id]
	out := make([]domain.SideChatItem, 0, len(turns)+len(unsaved))
	add := func(item domain.SideChatItem, err error) error {
		out = append(out, item)
		return err
	}
	changed := make(map[string]bool, len(turns))
	added := len(m.turns[id])
	for _, turn := range turns {
		changed[turn.ID] = true
		position := m.turnIndex(id, turn.ID)
		if position < 0 {
			position = added
			added++
		}
		if err := add(encodeSideTurn(position, turn)); err != nil {
			return nil, err
		}
	}
	if len(unsaved) == 0 {
		return out, nil
	}
	for i, turn := range m.turns[id] {
		if unsaved[sideItemKey{domain.SideChatItemTurn, turn.ID}] && !changed[turn.ID] {
			if err := add(encodeSideTurn(i, turn)); err != nil {
				return nil, err
			}
		}
	}
	for i, message := range m.messages[id] {
		if unsaved[sideItemKey{domain.SideChatItemMessage, message.ID}] {
			if err := add(encodeSideMessage(i, message)); err != nil {
				return nil, err
			}
		}
	}
	for i, activity := range m.activities[id] {
		if unsaved[sideItemKey{domain.SideChatItemActivity, activity.ID}] {
			if err := add(encodeSideActivity(i, activity)); err != nil {
				return nil, err
			}
		}
	}
	return out, nil
}

func (m *sideStore) markUnsaved(id string, kind domain.SideChatItemKind, itemID string) {
	if m.archive == nil {
		return
	}
	if m.unsaved[id] == nil {
		m.unsaved[id] = map[sideItemKey]bool{}
	}
	m.unsaved[id][sideItemKey{kind, itemID}] = true
	m.scheduleFlush(sideFlushInterval)
}

// scheduleFlush saves in the background until it succeeds. Caller holds m.mu.
func (m *sideStore) scheduleFlush(after time.Duration) {
	if m.flushTimer != nil {
		return
	}
	m.flushTimer = time.AfterFunc(after, func() {
		if err := m.flush(context.Background()); err != nil {
			slog.Default().Warn("streamed side chat text could not be saved", "error", err)
			m.mu.Lock()
			defer m.mu.Unlock()
			m.scheduleFlush(sideSaveRetry)
		}
	})
}

// flush writes the streamed parts that are not saved yet. What fails stays unsaved.
func (m *sideStore) flush(ctx context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.flushTimer != nil {
		m.flushTimer.Stop()
		m.flushTimer = nil
	}
	var failures []error
	for id := range m.unsaved {
		items, err := m.items(id, nil)
		if err == nil {
			err = m.archive.SaveSideChatItems(ctx, id, items)
		}
		if err != nil {
			failures = append(failures, err)
			continue
		}
		delete(m.unsaved, id)
	}
	return errors.Join(failures...)
}

func (m *sideStore) CreateSideConversation(ctx context.Context, side domain.SideConversation) (domain.SideConversation, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadSession(ctx, side.SessionID); err != nil {
		return domain.SideConversation{}, false, err
	}
	if id, ok := m.createKeys[sideCreateIdentity{side.SessionID, side.CreateKey}]; ok {
		current, exists := m.sides[id]
		if !exists {
			return domain.SideConversation{}, false, ErrSideClosed
		}
		return current, false, nil
	}
	for _, current := range m.sides {
		if current.MainConversationID == side.MainConversationID && ((side.CreateKey != "" && current.CreateKey == side.CreateKey) || (side.State != "draft" && !side.ForceNew && current.AnchorTurnID == side.AnchorTurnID)) {
			if side.CreateKey != "" && side.CreateKey != current.CreateKey {
				m.createKeys[sideCreateIdentity{side.SessionID, side.CreateKey}] = current.ID
			}
			return current, false, nil
		}
	}
	if !side.ManualLabel {
		largest, open := 1, false
		for _, current := range m.sides {
			if current.SessionID == side.SessionID {
				open = true
				largest = max(largest, sideChatNumber(current.Label))
			}
		}
		side.Label = "Side Chat"
		if open {
			side.Label = fmt.Sprintf("Side Chat %d", largest+1)
		}
	}
	if err := m.saveSide(ctx, side); err != nil {
		return domain.SideConversation{}, false, err
	}
	m.loaded[side.ID] = true
	return side, true, nil
}

// Remember request aliases when anchor reuse returns a side created by another
// request. A retry must find that same destination even after the main advances.
func (m *sideStore) SideConversationByCreateKey(ctx context.Context, session domain.SessionID, key string) (domain.SideConversation, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadSession(ctx, session); err != nil {
		return domain.SideConversation{}, false, err
	}
	if id, ok := m.createKeys[sideCreateIdentity{session, key}]; ok {
		side, exists := m.sides[id]
		if !exists {
			return domain.SideConversation{}, false, ErrSideClosed
		}
		return side, true, nil
	}
	for _, side := range m.sides {
		if side.SessionID == session && side.CreateKey == key {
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
func (m *sideStore) SideConversation(ctx context.Context, id string) (domain.SideConversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.find(ctx, id)
}
func (m *sideStore) sideByHostID(ctx context.Context, hostID string) (domain.SideConversation, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	id, ok := strings.CutPrefix(hostID, SideHostPrefix)
	if !ok {
		return domain.SideConversation{}, false
	}
	side, err := m.find(ctx, id)
	return side, err == nil
}
func (m *sideStore) ListSideConversations(ctx context.Context, session domain.SessionID) ([]domain.SideConversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.loadSession(ctx, session); err != nil {
		return nil, err
	}
	out := []domain.SideConversation{}
	for _, side := range m.sides {
		if side.SessionID != session {
			continue
		}
		if m.archive == nil || m.loaded[side.ID] {
			side.HasWork = slices.ContainsFunc(m.turns[side.ID], func(turn domain.SideTurn) bool { return turn.State == "running" || turn.State == "queued" })
		}
		out = append(out, side)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAt.Equal(out[j].CreatedAt) {
			return out[i].ID < out[j].ID
		}
		return out[i].CreatedAt.Before(out[j].CreatedAt)
	})
	return out, nil
}
func (m *sideStore) updateSide(ctx context.Context, id, generation string, fn func(*domain.SideConversation)) error {
	side, err := m.load(ctx, id)
	if err != nil {
		return err
	}
	if generation != "" && side.Generation != generation {
		return ErrSideClosed
	}
	fn(&side)
	return m.saveSide(ctx, side)
}
func (m *sideStore) SetSideRecovering(ctx context.Context, id, generation string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(ctx, id, generation, func(side *domain.SideConversation) {
		side.State = "recovering"
		side.ErrorMessage = ""
		side.RecreateRequired = false
		side.UpdatedAt = now
	})
}
func (m *sideStore) SetSideReady(ctx context.Context, id, generation, providerID string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(ctx, id, generation, func(s *domain.SideConversation) {
		s.State = "ready"
		s.ErrorMessage = ""
		s.RecreateRequired = false
		s.ProviderForkID = providerID
		s.UpdatedAt = now
	})
}
func (m *sideStore) SetSideReconstructed(ctx context.Context, id, generation string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(ctx, id, generation, func(side *domain.SideConversation) {
		side.ContextMode = "reconstructed"
		side.UpdatedAt = now
	})
}

// RegisterSideFork records the provider conversation of a side before it is
// used. A side closed meanwhile keeps it only for cleanup.
func (m *sideStore) RegisterSideFork(ctx context.Context, side domain.SideConversation, providerID string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.completedForks[side.ID] == providerID {
		return ErrSideClosed
	}
	current, err := m.load(ctx, side.ID)
	if err == nil {
		if current.Generation != side.Generation || current.ProviderForkID != "" && current.ProviderForkID != providerID {
			return ErrSideUnavailable
		}
		current.ProviderForkID, current.UpdatedAt = providerID, now
		return m.saveSide(ctx, current)
	}
	if !errors.Is(err, ErrSideClosed) {
		return err
	}
	if known := m.cleanup[side.ID].ProviderForkID; known != "" {
		if known != providerID {
			return ErrSideUnavailable
		}
		return ErrSideClosed
	}
	side.ProviderForkID = providerID
	if err := m.saveClosed(ctx, side, now); err != nil {
		return err
	}
	m.hostStopped[side.ID] = false
	return ErrSideClosed
}

func (m *sideStore) saveClosed(ctx context.Context, side domain.SideConversation, now time.Time) error {
	side.ClosedAt, side.Generation, side.UpdatedAt = &now, "", now
	side.LaunchConfig, side.SeedHistory = nil, ""
	if m.archive != nil {
		rec, err := encodeSide(side)
		if err != nil {
			return err
		}
		if err := m.archive.SaveSideChat(ctx, rec, nil); err != nil {
			return err
		}
	}
	m.cleanup[side.ID] = side
	return nil
}
func (m *sideStore) SetSideFailed(ctx context.Context, id, generation, message string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	err := m.updateSide(ctx, id, generation, func(s *domain.SideConversation) {
		if s.BoundaryState == "pending" {
			s.BoundaryState = "uncertain"
		}
		s.State = "failed"
		s.ErrorMessage = message
		s.RecreateRequired = strings.HasPrefix(message, ErrSidePolicyRecreate.Error())
		s.UpdatedAt = now
	})
	if side := m.sides[id]; err == nil && side.RecreateRequired && side.ProviderForkID != "" {
		m.cleanup[id] = side
	}
	return err
}
func (m *sideStore) CloseSideConversation(ctx context.Context, id string, now time.Time) (domain.SideConversation, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, err := m.find(ctx, id)
	if err != nil {
		return side, err
	}
	if side.State == "draft" && side.OpeningTurnID == "" {
		if m.archive != nil {
			err = m.archive.DeleteSideChat(ctx, id)
		}
	} else {
		err = m.saveClosed(ctx, side, now)
	}
	if err != nil {
		return side, err
	}
	delete(m.sides, id)
	delete(m.loaded, id)
	delete(m.turns, id)
	delete(m.messages, id)
	delete(m.activities, id)
	delete(m.unsaved, id)
	delete(m.drafts, id)
	return side, nil
}
func (m *sideStore) CleanupPending() []domain.SideConversation {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Collect(maps.Values(m.cleanup))
}

// HostCleanup reports whether a side's provider still has to be stopped.
func (m *sideStore) HostCleanup(id string) (forkID string, stopped bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cleanup[id].ProviderForkID, m.hostStopped[id]
}

// CompleteSideHostCleanup reports false when a fork appeared after the caller
// looked, so the provider must be stopped again.
func (m *sideStore) CompleteSideHostCleanup(ctx context.Context, id, forkID string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, ok := m.cleanup[id]
	if !ok {
		return true, nil
	}
	if side.ProviderForkID != forkID {
		return false, nil
	}
	m.hostStopped[id] = true
	if forkID != "" {
		return true, nil
	}
	return true, m.finishCleanup(ctx, side)
}
func (m *sideStore) CompleteSideProviderCleanup(ctx context.Context, forkID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, side := range m.cleanup {
		if side.ProviderForkID == forkID {
			if err := m.finishCleanup(ctx, side); err != nil {
				return err
			}
			m.completedForks[side.ID] = forkID
		}
	}
	return nil
}

func (m *sideStore) finishCleanup(ctx context.Context, side domain.SideConversation) error {
	var err error
	if open, ok := m.sides[side.ID]; ok {
		open.ProviderForkID = ""
		err = m.saveSide(ctx, open)
	} else if m.archive != nil {
		err = m.archive.DeleteSideChat(ctx, side.ID)
	}
	if err != nil {
		return err
	}
	delete(m.cleanup, side.ID)
	delete(m.hostStopped, side.ID)
	return nil
}
func (m *sideStore) ReserveSideTurn(ctx context.Context, turn domain.SideTurn) (domain.SideTurn, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, err := m.load(ctx, turn.SideID)
	if err != nil {
		return domain.SideTurn{}, false, err
	}
	return m.reserveSideTurn(ctx, side, turn)
}

// ReserveSideStart freezes the startup and accepts its first turn together.
// Closing or a competing submission cannot leave a half-prepared side behind.
func (m *sideStore) ReserveSideStart(ctx context.Context, prepared domain.SideConversation, turn domain.SideTurn) (domain.SideTurn, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return domain.SideTurn{}, err
	}
	current, err := m.load(ctx, prepared.ID)
	if err != nil {
		return domain.SideTurn{}, err
	}
	if current.Generation != prepared.Generation {
		return domain.SideTurn{}, ErrSideClosed
	}
	if current.State != "draft" || len(m.turns[current.ID]) != 0 {
		return domain.SideTurn{}, ErrSideNotReady
	}
	prepared.Label, prepared.ManualLabel = current.Label, current.ManualLabel
	prepared.OpeningTurnID, prepared.OpeningStartedAt = turn.ID, &turn.CreatedAt
	accepted, _, err := m.reserveSideTurn(ctx, prepared, turn)
	return accepted, err
}

// Caller holds m.mu.
func (m *sideStore) reserveSideTurn(ctx context.Context, side domain.SideConversation, turn domain.SideTurn) (domain.SideTurn, bool, error) {
	for _, existing := range m.turns[turn.SideID] {
		if existing.ClientMessageID == turn.ClientMessageID {
			if existing.Text != turn.Text || !reflect.DeepEqual(existing.Content, turn.Content) || !reflect.DeepEqual(existing.References, turn.References) {
				return domain.SideTurn{}, false, ErrSideIdempotencyConflict
			}
			return existing, false, nil
		}
	}
	if side.State != "ready" && side.State != "opening" && side.State != "recovering" {
		return domain.SideTurn{}, false, ErrSideNotReady
	}
	if len(m.turns[side.ID]) == 0 && !side.ManualLabel {
		if label := NormalizeTitle(strings.TrimSpace(turn.Text)); label != "" {
			side.Label = label
			side.UpdatedAt = turn.CreatedAt
		}
	}
	turn.Model, turn.Effort, turn.SettingsFrozen = side.Model, side.Effort, true
	turn.State = "queued"
	m.addMessage(domain.SideMessage{
		ID: turn.ID + "-user", SideID: turn.SideID, TurnID: turn.ID, Role: "user", Text: turn.Text,
		CreatedAt: turn.CreatedAt, UpdatedAt: turn.CreatedAt,
	})
	if err := m.saveSide(ctx, side, turn); err != nil {
		messages := m.messages[side.ID]
		m.messages[side.ID] = messages[:len(messages)-1]
		delete(m.unsaved[side.ID], sideItemKey{domain.SideChatItemMessage, turn.ID + "-user"})
		return domain.SideTurn{}, false, err
	}
	return turn, true, nil
}

func (m *sideStore) addMessage(message domain.SideMessage) {
	message.Sequence = int64(len(m.messages[message.SideID]) + 1)
	m.messages[message.SideID] = append(m.messages[message.SideID], message)
	m.markUnsaved(message.SideID, domain.SideChatItemMessage, message.ID)
}

// ClaimNextSideTurn starts the oldest queued question among the given sides.
func (m *sideStore) ClaimNextSideTurn(ctx context.Context, free map[string]bool, now time.Time) (domain.SideTurn, domain.SideConversation, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var chosen domain.SideTurn
	found := false
	for id := range free {
		if m.sides[id].State != "ready" || slices.ContainsFunc(m.turns[id], func(turn domain.SideTurn) bool { return turn.State == "running" }) {
			continue
		}
		for _, turn := range m.turns[id] {
			if turn.State == "queued" && (!found || turn.CreatedAt.Before(chosen.CreatedAt)) {
				chosen, found = turn, true
			}
		}
	}
	if !found {
		return domain.SideTurn{}, domain.SideConversation{}, false, nil
	}
	chosen.State, chosen.StartedAt = "running", &now
	if err := m.saveTurn(ctx, chosen.SideID, chosen); err != nil {
		return domain.SideTurn{}, domain.SideConversation{}, false, err
	}
	return chosen, m.sides[chosen.SideID], true, nil
}

// settled returns the turn in its final state. An answer that ended early has
// nothing streaming or waiting for the user any more.
func (m *sideStore) settled(id string, turn domain.SideTurn, state, providerID, message string, now time.Time) domain.SideTurn {
	turn.State, turn.ProviderTurnID, turn.ErrorMessage, turn.CompletedAt = state, providerID, message, &now
	if state != "failed" {
		return turn
	}
	for i := range m.messages[id] {
		if item := &m.messages[id][i]; item.TurnID == turn.ID && item.Streaming {
			item.Streaming = false
			item.Revision++
			m.markUnsaved(id, domain.SideChatItemMessage, item.ID)
		}
	}
	for i := range m.activities[id] {
		if item := &m.activities[id][i]; item.TurnID == turn.ID && (item.Status == "running" || item.Status == "pending") {
			item.Status = "failed"
			m.markUnsaved(id, domain.SideChatItemActivity, item.ID)
		}
	}
	return turn
}

// SettleSideTurn records how an attempt at a turn ended. The first outcome
// stands, and a late one does not touch a turn that was retried.
func (m *sideStore) SettleSideTurn(ctx context.Context, side domain.SideConversation, attempt domain.SideTurn, state, providerID, message string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	turn, err := m.turn(ctx, side.ID, attempt.ID, side.Generation)
	if err != nil {
		return err
	}
	if turn.State != "running" && turn.State != "queued" || turn.DispatchAttempt != attempt.DispatchAttempt {
		return nil
	}
	return m.saveTurn(ctx, side.ID, m.settled(side.ID, turn, state, providerID, message, now))
}

// turn returns a turn of an open side. Caller holds m.mu.
func (m *sideStore) turn(ctx context.Context, sideID, turnID, generation string) (domain.SideTurn, error) {
	side, err := m.load(ctx, sideID)
	if err != nil {
		return domain.SideTurn{}, err
	}
	i := m.turnIndex(sideID, turnID)
	if i < 0 || generation != "" && side.Generation != generation {
		return domain.SideTurn{}, ErrSideClosed
	}
	return m.turns[sideID][i], nil
}

// failureHoldsQueue reports whether the next question waits behind a failed
// answer. One the user stopped or retried does not hold the queue.
func (m *sideStore) failureHoldsQueue(id string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	held := false
	for _, turn := range m.turns[id] {
		if turn.State == "queued" {
			return held && turn.DispatchAttempt == 0
		}
		if turn.State != "cancelled" {
			held = turn.State == "failed" && turn.ErrorMessage != sideAnswerStopped && turn.ErrorMessage != ErrExcerptStale.Error()
		}
	}
	return held
}

// RunningSideTurn returns the question whose answer the provider is writing.
func (m *sideStore) RunningSideTurn(ctx context.Context, sideID string) (domain.SideTurn, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.load(ctx, sideID); err != nil {
		return domain.SideTurn{}, false
	}
	for _, turn := range m.turns[sideID] {
		if turn.State == "running" && turn.ProviderTurnID != "" {
			return turn, true
		}
	}
	return domain.SideTurn{}, false
}

// DisconnectSide records that a side lost its provider: running answers end
// with the given message, and queued questions wait for the user.
func (m *sideStore) DisconnectSide(ctx context.Context, id, message string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, err := m.find(ctx, id)
	if err == nil && m.archive != nil && !m.loaded[id] && !side.HasWork {
		return nil
	}
	if err == nil {
		side, err = m.load(ctx, id)
	}
	if err != nil {
		return err
	}
	m.closeOrphanedRequests(id)
	opening := side.State == "opening"
	disconnectSide(&side, message)
	var turns []domain.SideTurn
	for _, turn := range m.turns[id] {
		if turn.State == "running" || opening && turn.ID == side.OpeningTurnID && turn.State == "queued" {
			turns = append(turns, m.settled(id, turn, "failed", turn.ProviderTurnID, message, now))
		}
	}
	return m.saveSide(ctx, side, turns...)
}

func (m *sideStore) RequeueSideTurn(ctx context.Context, sideID, turnID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	turn, err := m.turn(ctx, sideID, turnID, "")
	if err != nil {
		return err
	}
	turn.State = "queued"
	return m.saveTurn(ctx, sideID, turn)
}
func (m *sideStore) RetrySideTurn(ctx context.Context, sideID, turnID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	turn, err := m.turn(ctx, sideID, turnID, "")
	if err != nil {
		return err
	}
	if turn.State != "failed" {
		return ErrSideClosed
	}
	if turn.ProviderTurnID != "" {
		turn.RetryOfTurnID = turn.ID
	}
	turn.DispatchAttempt++
	turn.ProviderTurnID = ""
	turn.State = "queued"
	turn.ErrorMessage = ""
	turn.StartedAt, turn.CompletedAt = nil, nil
	return m.saveTurn(ctx, sideID, turn)
}
func (m *sideStore) UpdateSideSettings(ctx context.Context, id, model, effort string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(ctx, id, "", func(s *domain.SideConversation) { s.Model = model; s.Effort = effort; s.UpdatedAt = now })
}
func (m *sideStore) EditQueuedSideTurn(ctx context.Context, sideID, turnID, text string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	turn, err := m.turn(ctx, sideID, turnID, "")
	if err != nil {
		return err
	}
	if turn.State != "queued" {
		return ErrSideClosed
	}
	turn.Text = text
	message := slices.IndexFunc(m.messages[sideID], func(item domain.SideMessage) bool { return item.TurnID == turnID && item.Role == "user" })
	previous := ""
	if message >= 0 {
		previous, m.messages[sideID][message].Text = m.messages[sideID][message].Text, text
		m.markUnsaved(sideID, domain.SideChatItemMessage, m.messages[sideID][message].ID)
	}
	err = m.saveTurn(ctx, sideID, turn)
	if err != nil && message >= 0 {
		m.messages[sideID][message].Text = previous
	}
	return err
}
func (m *sideStore) SideTurn(ctx context.Context, sideID, turnID string) (domain.SideTurn, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.turn(ctx, sideID, turnID, "")
}
func (m *sideStore) SideTurns(ctx context.Context, sideID string, before time.Time, limit int) ([]domain.SideTurn, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.load(ctx, sideID); err != nil && !errors.Is(err, ErrSideClosed) {
		return nil, false, err
	}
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
func (m *sideStore) UpsertSideMessage(ctx context.Context, msg domain.SideMessage, generation string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, err := m.load(ctx, msg.SideID)
	if err != nil {
		return err
	}
	if side.Generation != generation {
		return ErrSideClosed
	}
	for i, previous := range m.messages[msg.SideID] {
		if previous.ID != msg.ID {
			continue
		}
		msg.Revision = previous.Revision
		if previous.Text != msg.Text || previous.Streaming != msg.Streaming {
			msg.Revision++
		}
		msg.Sequence, msg.CreatedAt = previous.Sequence, previous.CreatedAt
		m.messages[msg.SideID][i] = msg
		m.markUnsaved(msg.SideID, domain.SideChatItemMessage, msg.ID)
		return nil
	}
	msg.Revision = 1
	m.addMessage(msg)
	return nil
}
func (m *sideStore) SideMessages(ctx context.Context, sideID string, turnIDs []string) ([]domain.SideMessage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.load(ctx, sideID); err != nil && !errors.Is(err, ErrSideClosed) {
		return nil, err
	}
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
func (m *sideStore) UpsertSideActivity(sideID, generation string, activity domain.SideActivity) error {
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
		m.markUnsaved(sideID, domain.SideChatItemActivity, activity.ID)
		return nil
	}
	m.activities[sideID] = append(m.activities[sideID], activity)
	m.markUnsaved(sideID, domain.SideChatItemActivity, activity.ID)
	return nil
}
func (m *sideStore) SideActivities(sideID string, turnIDs []string) []domain.SideActivity {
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
func (m *sideStore) SideApproval(sideID, requestID string) (domain.SideActivity, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, item := range m.activities[sideID] {
		if item.RequestID == requestID && item.Kind == "approval" && item.Status == "pending" {
			return item, nil
		}
	}
	return domain.SideActivity{}, ErrSideClosed
}
func (m *sideStore) SideInput(sideID, requestID string) (domain.SideActivity, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, item := range m.activities[sideID] {
		if item.RequestID == requestID && item.Kind == "user_input" && item.Status == "pending" {
			return item, nil
		}
	}
	return domain.SideActivity{}, ErrSideClosed
}
func (m *sideStore) SetSideDraft(ctx context.Context, sideID, content string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, err := m.find(ctx, sideID); err != nil {
		return err
	}
	if m.archive != nil {
		return m.archive.SaveSideChatItems(ctx, sideID, []domain.SideChatItem{{Kind: domain.SideChatItemDraft, Body: []byte(content)}})
	}
	m.drafts[sideID] = content
	return nil
}
func (m *sideStore) SideDraft(ctx context.Context, sideID string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.archive != nil {
		body, err := m.archive.GetSideChatDraft(ctx, sideID)
		return string(body), err
	}
	return m.drafts[sideID], nil
}
func (m *sideStore) RenameSide(ctx context.Context, id, label string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.updateSide(ctx, id, "", func(s *domain.SideConversation) { s.Label, s.ManualLabel, s.UpdatedAt = label, true, now })
}
func (m *sideStore) CancelSideTurn(ctx context.Context, sideID, turnID string, now time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	turn, err := m.turn(ctx, sideID, turnID, "")
	if err != nil {
		return err
	}
	if turn.State != "queued" {
		return ErrSideQuestionInvalid
	}
	turn.State, turn.CompletedAt = "cancelled", &now
	return m.saveTurn(ctx, sideID, turn)
}

// SetSideTurnProviderID records acceptance before streaming or deferred execution starts.
func (m *sideStore) SetSideTurnProviderID(ctx context.Context, sideID, turnID, generation, providerID string) error {
	if providerID == "" {
		return ErrSidePolicyRecreate
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	turn, err := m.turn(ctx, sideID, turnID, generation)
	if err != nil {
		return err
	}
	if turn.State != "running" {
		return ErrSideClosed
	}
	turn.ProviderTurnID = providerID
	side := m.sides[sideID]
	if side.BoundaryTurnID != turnID {
		return m.saveTurn(ctx, sideID, turn)
	}
	side.BoundaryState = "delivered"
	return m.saveSide(ctx, side, turn)
}

// PrepareSideBoundary records the first delivery before provider I/O. An
// unacknowledged boundary is never replayed into a possibly accepted history.
func (m *sideStore) PrepareSideBoundary(ctx context.Context, sideID, turnID, generation string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	side, err := m.load(ctx, sideID)
	if err != nil {
		return false, err
	}
	if side.Generation != generation {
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
		return true, m.saveSide(ctx, side)
	default:
		return false, ErrSidePolicyRecreate
	}
}
