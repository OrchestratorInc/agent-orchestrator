package sessionmanager

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// TerminalWork is what an orchestrator's terminal has to finish in Chat when the user opens it there.
type TerminalWork string

// A terminal is idle, in the middle of a task, or on a question only the user can answer.
const (
	TerminalIdle    TerminalWork = "idle"
	TerminalWorking TerminalWork = "working"
	TerminalAsking  TerminalWork = "asking"
)

// SetMovedToChat sets who is told that a session left its terminal for Chat, before anything is sent to it there.
func (m *Manager) SetMovedToChat(fn func(ctx context.Context, id domain.SessionID, carriesWork bool)) {
	m.movedToChat = fn
}

// TerminalWork reports what the session's terminal is in the middle of. An agent that stopped during a turn, and a
// turn an earlier move stopped before it failed, still count as working. A turn the user stopped does not.
func (m *Manager) TerminalWork(ctx context.Context, id domain.SessionID) (TerminalWork, error) {
	rec, ok, err := m.store.GetSession(ctx, id)
	if err != nil || !ok || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeTUI {
		return TerminalIdle, err
	}
	if asks, err := m.TerminalAwaitsAnswer(ctx, id); err != nil || asks {
		return TerminalAsking, err
	}
	switch rec.Activity.State {
	case domain.ActivityActive:
		return TerminalWorking, nil
	case domain.ActivityExited:
		if rec.Metadata.ConversationCheckpointState == domain.ConversationCheckpointPrompt && !m.userStoppedTurn(ctx, rec) {
			return TerminalWorking, nil
		}
	}
	if m.failedMoveStoppedWork(ctx, rec) {
		return TerminalWorking, nil
	}
	return TerminalIdle, nil
}

func (m *Manager) userStoppedTurn(ctx context.Context, rec domain.SessionRecord) bool {
	agent, _ := m.agents.Agent(rec.Harness)
	detector, ok := agent.(ports.TranscriptTurnFailureDetector)
	if !ok || rec.Metadata.NativeTranscriptPath == "" {
		return false
	}
	failure, ended, err := detector.LastTurnFailure(ctx, rec.Metadata.NativeTranscriptPath)
	return err == nil && ended && failure.Interrupted
}

// failedMoveStoppedWork reports a move to Chat that stopped the terminal's work and then failed, with nothing asked since.
func (m *Manager) failedMoveStoppedWork(ctx context.Context, rec domain.SessionRecord) bool {
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return false
	}
	last, found, err := store.GetLatestSessionInterfaceTransition(ctx, rec.ID)
	return err == nil && found && last.TargetMode == domain.SessionModeChat && last.Policy == domain.SessionInterfaceTransitionInterrupt &&
		(last.Phase == domain.SessionInterfaceTransitionFailed || last.Phase == domain.SessionInterfaceTransitionRecovery) &&
		!rec.Metadata.LatestUserPromptAt.After(last.CreatedAt)
}

// stopTerminalWork stops the terminal's turn and returns the messages still waiting behind it.
func (m *Manager) stopTerminalWork(ctx context.Context, rec domain.SessionRecord, lastInputAt time.Time) ([]ports.QueuedTerminalMessage, error) {
	if m.agents == nil {
		return nil, m.prepareSourceHandoff(ctx, rec, domain.SessionInterfaceTransitionInterrupt, lastInputAt)
	}
	agent, _ := m.agents.Agent(rec.Harness)
	if reader, ok := agent.(ports.TerminalMessageQueueReader); ok {
		current, found, err := m.store.GetSession(ctx, rec.ID)
		if err != nil || !found {
			return nil, errors.Join(err, m.prepareSourceHandoff(ctx, rec, domain.SessionInterfaceTransitionInterrupt, lastInputAt))
		}
		queued, err := reader.QueuedTerminalMessages(ctx, current.Metadata.NativeTranscriptPath)
		if err != nil {
			m.logger.Warn("read the messages queued in a terminal", "sessionID", rec.ID, "error", err)
		}
		if len(queued) > 0 {
			if err := m.submitQueuedMessages(ctx, rec, reader); err != nil {
				return nil, err
			}
		}
		return queued, m.prepareSourceHandoff(ctx, rec, domain.SessionInterfaceTransitionInterrupt, lastInputAt)
	}
	before, _ := m.readComposer(ctx, rec, lastInputAt, probeStop)
	if err := m.prepareSourceHandoff(ctx, rec, domain.SessionInterfaceTransitionInterrupt, lastInputAt); err != nil {
		return nil, err
	}
	// Other agents, such as Codex, put the messages that waited back in the message box, ahead of what was there.
	after, _ := m.readComposer(ctx, rec, time.Time{}, probeStop)
	if text, ok := strings.CutSuffix(after, before); ok && strings.TrimSpace(text) != "" {
		return []ports.QueuedTerminalMessage{{ID: m.newLaunchID(), Text: strings.TrimSpace(text)}}, nil
	}
	return nil, nil
}

const (
	queueSubmitLimit  = 3 * time.Second
	queueSubmitSettle = time.Second
)

// submitQueuedMessages stops the running turn, on which the agent takes up what was queued behind it, and waits for
// that. The turn it then starts is stopped like any other, so the agent's history ends on a clean turn.
func (m *Manager) submitQueuedMessages(ctx context.Context, rec domain.SessionRecord, reader ports.TerminalMessageQueueReader) error {
	if err := m.cancelTerminalTurn(ctx, rec); err != nil {
		return err
	}
	wait, cancel := context.WithTimeout(ctx, queueSubmitLimit)
	defer cancel()
	for {
		current, found, err := m.store.GetSession(ctx, rec.ID)
		if err != nil || !found {
			return err
		}
		if left, err := reader.QueuedTerminalMessages(ctx, current.Metadata.NativeTranscriptPath); err == nil && len(left) == 0 {
			break
		}
		select {
		case <-wait.Done():
			return ctx.Err()
		case <-time.After(interfaceTransitionPoll):
		}
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(queueSubmitSettle):
		return nil
	}
}

func (m *Manager) carryQueuedMessages(transition domain.SessionInterfaceTransition, queued []ports.QueuedTerminalMessage) error {
	store, ok := m.store.(interfaceTransitionStore)
	if !ok || len(queued) == 0 {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), interfaceTransitionStopLimit)
	defer cancel()
	for _, message := range queued {
		if err := store.EnqueueSessionInterfaceTransitionMessage(ctx, transition.ID, "terminal-queue:"+string(transition.SessionID)+":"+message.ID,
			message.Text, m.clock(), ports.MessageDeliveryOptions{AuthoredByUser: !domain.IsCoordinationMessage(message.Text)}); err != nil {
			return err
		}
	}
	return nil
}

// MoveNotePending reports whether a move's note, or anything queued with it, has not reached the agent yet.
func (m *Manager) MoveNotePending(ctx context.Context, transitionID string) (bool, error) {
	store, ok := m.store.(interfaceTransitionStore)
	if !ok {
		return false, nil
	}
	pending, err := store.ListPendingSessionInterfaceTransitionMessages(ctx, transitionID)
	return len(pending) > 0, err
}

const terminalHistoryReadLimit = 5 * time.Second

// SavedTerminal is the output an orchestrator's terminal held as it closed for Chat.
type SavedTerminal struct {
	SavedAt time.Time `json:"savedAt"`
	Cols    int       `json:"cols,omitempty"`
	Rows    int       `json:"rows,omitempty"`
	Data    []byte    `json:"data"`
}

func (m *Manager) terminalHistoryPath(id domain.SessionID) string {
	return filepath.Join(m.dataDir, "terminal-history", hex.EncodeToString([]byte(id))+".json")
}

// saveTerminalHistory keeps the terminal output of an orchestrator that Orchestrator V2 moves to Chat, so the user can
// still read it. The output lives only in the terminal's host, which is about to stop.
func (m *Manager) saveTerminalHistory(rec domain.SessionRecord) {
	ctx, cancel := context.WithTimeout(context.Background(), terminalHistoryReadLimit)
	defer cancel()
	reader, ok := m.runtime.(ports.TerminalReplayReader)
	handle := runtimeHandle(rec.Metadata)
	if !ok || handle.ID == "" || m.dataDir == "" || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeTUI || !m.chatOnlyOrchestrator(ctx, rec.Kind) {
		return
	}
	replay, err := reader.TerminalReplay(ctx, handle)
	if err == nil && len(replay.Data) > 0 {
		err = writeSavedTerminal(m.terminalHistoryPath(rec.ID), SavedTerminal{SavedAt: m.clock(), Cols: replay.Cols, Rows: replay.Rows, Data: replay.Data})
	}
	if err != nil {
		m.logger.Warn("save an orchestrator's terminal output", "sessionID", rec.ID, "error", err)
	}
}

func writeSavedTerminal(path string, saved SavedTerminal) error {
	body, err := json.Marshal(saved)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, body, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// SavedTerminal returns the terminal output kept for a session, and whether there is any.
func (m *Manager) SavedTerminal(id domain.SessionID) (SavedTerminal, bool, error) {
	body, err := os.ReadFile(m.terminalHistoryPath(id))
	if errors.Is(err, fs.ErrNotExist) {
		return SavedTerminal{}, false, nil
	}
	if err != nil {
		return SavedTerminal{}, false, err
	}
	var saved SavedTerminal
	if err := json.Unmarshal(body, &saved); err != nil {
		return SavedTerminal{}, false, err
	}
	return saved, true, nil
}
