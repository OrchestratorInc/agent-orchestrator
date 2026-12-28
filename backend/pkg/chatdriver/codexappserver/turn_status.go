package codexappserver

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexreader"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/codexappserver/codexproto"
)

const recoveredTurnCompleted = "orchestrator/turnRecovered"

type TurnStatus struct {
	ID     string                `json:"id"`
	Status string                `json:"status"`
	Error  *codexproto.TurnError `json:"error,omitempty"`
}

type TurnEndedError struct {
	Status string
	Code   string
	Cause  error
}

func (e *TurnEndedError) Error() string {
	if e.Cause != nil {
		return e.Cause.Error()
	}
	return fmt.Sprintf("Codex turn ended with %s", e.Status)
}

func (e *TurnEndedError) Unwrap() error { return e.Cause }

func (t TurnStatus) Failure() error {
	if t.Status == "completed" {
		return nil
	}
	failure := &TurnEndedError{Status: t.Status}
	if t.Error != nil {
		native := *t.Error
		failure.Code = codexreader.ErrorCode(native.CodexErrorInfo)
		if failure.Code != "" {
			raw, _ := json.Marshal(failure.Code)
			info := codexproto.CodexErrorInfo(raw)
			native.CodexErrorInfo = &info
		}
		failure.Cause = codexreader.ProviderFailure(native)
	}
	return failure
}

func ReadTurnStatus(ctx context.Context, connection *Connection, threadID, turnID string) (TurnStatus, error) {
	var page struct {
		Data []TurnStatus `json:"data"`
	}
	err := connection.request(ctx, "thread/turns/list", map[string]any{
		"threadId": threadID, "limit": 4, "sortDirection": "desc", "itemsView": "notLoaded",
	}, &page)
	var rpcErr *rpcError
	if !errors.As(err, &rpcErr) || rpcErr.Code != -32601 {
		return turnStatusIn(page.Data, turnID), err
	}
	var current struct {
		Thread struct {
			ID     string `json:"id"`
			Status struct {
				Type string `json:"type"`
			} `json:"status"`
			Turns []TurnStatus `json:"turns"`
		} `json:"thread"`
	}
	params := map[string]any{"threadId": threadID, "includeTurns": false}
	if err := connection.request(ctx, "thread/read", params, &current); err != nil {
		return TurnStatus{}, err
	}
	if current.Thread.ID != threadID {
		return TurnStatus{}, errors.New("Codex returned a different thread")
	}
	if current.Thread.Status.Type == "active" {
		return TurnStatus{}, nil
	}
	params["includeTurns"] = true
	if err := connection.request(ctx, "thread/read", params, &current); err != nil {
		return TurnStatus{}, err
	}
	if current.Thread.ID != threadID {
		return TurnStatus{}, errors.New("Codex returned a different thread")
	}
	return turnStatusIn(current.Thread.Turns, turnID), nil
}

func turnStatusIn(turns []TurnStatus, id string) TurnStatus {
	for _, turn := range turns {
		if turn.ID == id {
			return turn
		}
	}
	return TurnStatus{}
}

func (c *conversation) watchTurn(id string) {
	if id == "" {
		return
	}
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.pumpDone:
			return
		case <-ticker.C:
		}
		c.mu.Lock()
		active := c.activeTurn == id && !c.closed
		c.mu.Unlock()
		if !active {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		turn, err := ReadTurnStatus(ctx, c.conn, c.threadID, id)
		cancel()
		if err != nil || (turn.Status != "completed" && turn.Status != "failed" && turn.Status != "interrupted") {
			continue
		}
		params, err := json.Marshal(map[string]any{"threadId": c.threadID, "turn": turn})
		if err != nil {
			continue
		}
		c.conn.queueNotification(notification{Method: recoveredTurnCompleted, Params: params})
		return
	}
}
