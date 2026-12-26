package sessionmanager

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ChatMover lets a move wait for a chat to come to rest and take its queue.
type ChatMover interface {
	ChatMidTurn(ctx context.Context, id domain.SessionID) (bool, error)
	HoldChatForMove(ctx context.Context, id domain.SessionID, stopTurn bool, keep func([]domain.SessionTransferMessage) error) error
	AbortChatHandoff(id domain.SessionID)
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
	TransferID string
	Messages   []domain.SessionTransferMessage
}

func (m *Manager) movedQueuePath(id domain.SessionID) string {
	return filepath.Join(m.dataDir, "transfer-queues", filepath.Clean("/"+string(id)+".json"))
}

func (m *Manager) readMovedQueue(id domain.SessionID) (movedQueue, error) {
	var queue movedQueue
	data, err := os.ReadFile(m.movedQueuePath(id))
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
	path := m.movedQueuePath(id)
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

// holdChatForMove closes a chat to new messages and saves its queue. reopen undoes the closing.
func (m *Manager) holdChatForMove(ctx context.Context, rec domain.SessionRecord, transferID string, stopTurn bool) (reopen func(), err error) {
	chat, ok := m.chat.(ChatMover)
	if !ok || domain.NormalizeSessionMode(rec.Mode) != domain.SessionModeChat {
		return func() {}, nil
	}
	err = chat.HoldChatForMove(ctx, rec.ID, stopTurn, func(messages []domain.SessionTransferMessage) error {
		queue, err := m.readMovedQueue(rec.ID)
		if err != nil {
			return err
		}
		return m.writeMovedQueue(rec.ID, movedQueue{TransferID: transferID, Messages: append(queue.Messages, messages...)})
	})
	if err != nil {
		return nil, err
	}
	return func() { chat.AbortChatHandoff(rec.ID) }, nil
}

// returnMovedQueue gives a session that stays here the messages a move took.
func (m *Manager) returnMovedQueue(ctx context.Context, id domain.SessionID) {
	if m.dataDir == "" {
		return
	}
	queue, err := m.readMovedQueue(id)
	for err == nil && len(queue.Messages) > 0 {
		message := queue.Messages[0]
		key := fmt.Sprintf("transfer:%s:returned:%d", queue.TransferID, len(queue.Messages))
		if err = m.send(ctx, id, message.Text, key, movedMessageOptions(message)); err == nil {
			queue.Messages = queue.Messages[1:]
			err = m.writeMovedQueue(id, queue)
		}
	}
	if err != nil {
		m.logger.Warn("transfer: queued messages did not return yet", "sessionID", id, "error", err)
	}
}

func movedMessageOptions(message domain.SessionTransferMessage) ports.MessageDeliveryOptions {
	return ports.MessageDeliveryOptions{AuthoredByUser: message.AuthoredByUser, SenderName: message.SenderName}
}
