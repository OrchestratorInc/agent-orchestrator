package sessionmanager

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// ChatMover lets a move wait for a chat to come to rest and take its queue.
type ChatMover interface {
	ChatMidTurn(ctx context.Context, id domain.SessionID) (bool, error)
	HoldChatForMove(ctx context.Context, id domain.SessionID, stopTurn bool, keep func([]domain.SessionTransferMessage) error) error
	AbortChatHandoff(id domain.SessionID)
	HasChatMessage(ctx context.Context, id domain.SessionID, clientMessageID string) (bool, error)
	NoteUnsentForMove(ctx context.Context, id domain.SessionID, key string, message domain.SessionTransferMessage) error
}

// MidTurnForMove reports work a move would cut off: a turn in progress, one
// waiting for the user's answer, or a queued message about to start one.
func (m *Manager) MidTurnForMove(ctx context.Context, id domain.SessionID) (bool, error) {
	rec, err := m.getRecord(ctx, id)
	if err != nil {
		return false, err
	}
	return m.midTurnForMove(ctx, rec)
}

func (m *Manager) midTurnForMove(ctx context.Context, rec domain.SessionRecord) (bool, error) {
	if rec.IsTerminated || rec.Activity.State == domain.ActivityExited {
		return false, nil
	}
	if domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		return rec.MidTurnForMergeArchive(), nil
	}
	if rec.Activity.State == domain.ActivityActive || rec.Activity.State == domain.ActivityBlocked {
		return true, nil
	}
	if chat, ok := m.chat.(ChatMover); ok {
		return chat.ChatMidTurn(ctx, rec.ID)
	}
	return false, nil
}

// movedQueue is the messages a move took from a session's queue. The file
// outlives a restart and goes once they reach the destination or come back.
type movedQueue struct {
	// Key names this capture in the messages' delivery IDs.
	Key      string
	Messages []domain.SessionTransferMessage
}

func (m *Manager) movedQueuePath(id domain.SessionID) (string, error) {
	name := string(id)
	if !sessionFilePattern.MatchString(name) {
		return "", errors.Errorf("%w: invalid session id", ErrTransferUnsupported)
	}
	return filepath.Join(m.dataDir, "transfer-queues", name+".json"), nil
}

func (m *Manager) readMovedQueue(id domain.SessionID) (movedQueue, error) {
	var queue movedQueue
	path, err := m.movedQueuePath(id)
	if err != nil {
		return queue, err
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return queue, nil
	}
	if err != nil {
		return queue, err
	}
	err = json.Unmarshal(data, &queue)
	return queue, err
}

func (m *Manager) writeMovedQueue(id domain.SessionID, queue movedQueue) error {
	path, err := m.movedQueuePath(id)
	if err != nil {
		return err
	}
	if len(queue.Messages) == 0 {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return writeFileAtomic(path, queue)
}

func (q movedQueue) returnKey() string {
	return fmt.Sprintf("transfer:%s:returned:%d", q.Key, len(q.Messages))
}

// holdChatForMove closes a chat to new messages and saves its queue. reopen undoes the closing.
func (m *Manager) holdChatForMove(ctx context.Context, rec domain.SessionRecord, transferID string, stopTurn bool) (reopen func(), err error) {
	chat, ok := m.chat.(ChatMover)
	if !ok || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		return func() {}, nil
	}
	var before *movedQueue
	err = chat.HoldChatForMove(ctx, rec.ID, stopTurn, func(messages []domain.SessionTransferMessage) error {
		queue, err := m.readMovedQueue(rec.ID)
		if err != nil {
			return err
		}
		before = &queue
		if len(queue.Messages) > 0 {
			// The chat may have taken this one back without the file being updated.
			if returned, err := chat.HasChatMessage(ctx, rec.ID, queue.returnKey()); err != nil {
				return err
			} else if returned {
				queue.Messages = queue.Messages[1:]
			}
		}
		for i := range messages {
			if messages[i].ForAgent == rec.Harness {
				messages[i].ForAgent = ""
			}
		}
		key := fmt.Sprintf("%s:%d", transferID, m.clock().UnixNano())
		return m.writeMovedQueue(rec.ID, movedQueue{Key: key, Messages: slices.Concat(queue.Messages, messages)})
	})
	if err != nil {
		// The chat still holds these messages, so returning them would send them twice.
		if before != nil {
			err = errors.Join(err, m.writeMovedQueue(rec.ID, *before))
		}
		return nil, err
	}
	return func() { chat.AbortChatHandoff(rec.ID) }, nil
}

// movedQueueRetries are the waits between attempts to return a moved queue; the last one repeats.
var movedQueueRetries = []time.Duration{2 * time.Second, 10 * time.Second, 30 * time.Second, time.Minute}

// returnMovedQueue gives a session that stays here the messages a move took,
// in the background until each one is back in the chat.
func (m *Manager) returnMovedQueue(id domain.SessionID) {
	if m.dataDir == "" {
		return
	}
	if queue, err := m.readMovedQueue(id); errors.Is(err, ErrTransferUnsupported) || err == nil && len(queue.Messages) == 0 {
		return
	}
	base := m.backgroundContext
	if base == nil {
		base = context.Background()
	}
	m.runInBackground(func() {
		for attempt := 0; ; attempt++ {
			err := m.returnMovedQueueOnce(base, id)
			if err == nil || base.Err() != nil {
				return
			}
			m.logger.Warn("transfer: queued messages did not return yet", "sessionID", id, "error", err)
			select {
			case <-time.After(movedQueueRetries[min(attempt, len(movedQueueRetries)-1)]):
			case <-base.Done():
				return
			}
		}
	})
}

// returnMovedQueueOnce leaves the queue alone while a move owns it, and a message
// for the agent until one can take it; cancelling the move or resuming the agent asks again.
func (m *Manager) returnMovedQueueOnce(ctx context.Context, id domain.SessionID) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	unlock, err := m.lockTransfer(ctx, "session "+string(id))
	if err != nil {
		return err
	}
	defer unlock()
	state, moved, err := m.transferState(ctx, id)
	if err != nil || moved && state.Pending() {
		return err
	}
	rec, found, err := m.store.GetSession(ctx, id)
	if err != nil || !found {
		return err
	}
	queue, err := m.readMovedQueue(id)
	if err != nil {
		return err
	}
	if moved {
		// The destination has the rest, so only the notes are left to write.
		_, queue.Messages = queue.splitSendable()
		if err := m.writeMovedQueue(id, queue); err != nil {
			return err
		}
	}
	noAgent := rec.IsTerminated || rec.Activity.State == domain.ActivityExited
	for len(queue.Messages) > 0 {
		message := queue.Messages[0]
		switch {
		case !message.Sendable():
			err = m.noteUnsent(ctx, id, queue.returnKey(), message)
		case noAgent:
			return nil
		case domain.NormalizeSessionMode(rec.Mode) == domain.SessionModeChat:
			err = m.send(ctx, id, message.Text, queue.returnKey(), movedMessageOptions(message))
		default:
			err = m.typeMovedMessage(ctx, id, queue)
		}
		if err != nil {
			return err
		}
		queue.Messages = queue.Messages[1:]
		if err := m.writeMovedQueue(id, queue); err != nil {
			return err
		}
	}
	return nil
}

// typeMovedMessage sends the first message to a terminal, which cannot tell a repeated one apart.
// Once it may have been typed it stays marked Unsure, so the next attempt reports it.
func (m *Manager) typeMovedMessage(ctx context.Context, id domain.SessionID, queue movedQueue) error {
	message := &queue.Messages[0]
	message.Unsure = true
	if err := m.writeMovedQueue(id, queue); err != nil {
		return err
	}
	err := m.send(ctx, id, message.Text, queue.returnKey(), movedMessageOptions(*message))
	if err == nil || errors.Is(err, ErrDeliveryUnconfirmed) || ctx.Err() != nil {
		return err
	}
	message.Unsure = false
	return errors.Join(err, m.writeMovedQueue(id, queue))
}

func (m *Manager) noteUnsent(ctx context.Context, id domain.SessionID, key string, message domain.SessionTransferMessage) error {
	chat, ok := m.chat.(ChatMover)
	if !ok {
		return errors.New("chat is not available")
	}
	return chat.NoteUnsentForMove(ctx, id, key, message)
}

// splitSendable separates the messages a move delivers from those it only reports.
func (q movedQueue) splitSendable() (own, other []domain.SessionTransferMessage) {
	for _, message := range q.Messages {
		if message.Sendable() {
			own = append(own, message)
		} else {
			other = append(other, message)
		}
	}
	return own, other
}

// returnMovedQueues picks up queues an earlier run of the daemon did not return.
func (m *Manager) returnMovedQueues() {
	entries, err := os.ReadDir(filepath.Join(m.dataDir, "transfer-queues"))
	if err != nil {
		return
	}
	for _, entry := range entries {
		if id, ok := strings.CutSuffix(entry.Name(), ".json"); ok {
			m.returnMovedQueue(domain.SessionID(id))
		}
	}
}

func movedMessageOptions(message domain.SessionTransferMessage) ports.MessageDeliveryOptions {
	return ports.MessageDeliveryOptions{AuthoredByUser: message.AuthoredByUser, SenderName: message.SenderName}
}
