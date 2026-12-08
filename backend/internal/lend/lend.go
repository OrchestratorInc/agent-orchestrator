// Package lend serves, on an agent's computer, the connection a lending Mac's
// desktop opens so this computer's browser and computer-use steps run on that Mac.
package lend

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sync"

	"github.com/coder/websocket"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	// KindBrowser names the browser row a lending Mac turns on.
	KindBrowser = "browser"
	// KindScreen names the screen row a lending Mac turns on.
	KindScreen = "screen"

	// CloseMoved closes a Mac whose computer another Mac took over.
	CloseMoved websocket.StatusCode = 4001
	// CloseStopped closes a Mac once this computer has forgotten it lends anything.
	CloseStopped websocket.StatusCode = 4002

	fileName = "lend.json"
)

// Record is the persisted lending Mac and its rows.
type Record struct {
	MacHostID string `json:"macHostId"`
	MacName   string `json:"macName"`
	Browser   bool   `json:"browser"`
	Screen    bool   `json:"screen"`
}

// Lender serves the lent browser runtime on the agent's computer.
type Lender struct {
	log    *slog.Logger
	path   string
	broker *browserruntime.Broker

	mu       sync.Mutex
	record   Record
	current  *websocket.Conn
	conn     net.Conn
	curMac   Record
	pending  map[net.Conn]peer
	damaged  bool
	onScreen func()
}

type peer struct {
	ws       *websocket.Conn
	mac      Record
	takeover bool
}

// New loads the saved record from dataDir.
func New(dataDir string, log *slog.Logger) *Lender {
	if log == nil {
		log = slog.Default()
	}
	l := &Lender{log: log, path: filepath.Join(dataDir, fileName), broker: browserruntime.New(log, ""), pending: map[net.Conn]peer{}}
	data, err := os.ReadFile(l.path)
	if err == nil {
		err = json.Unmarshal(data, &l.record)
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		log.Error("lend: damaged record; browser and screen steps fail until a lending Mac connects", "path", l.path, "err", err)
		l.record, l.damaged = Record{}, true
	}
	l.broker.OnRows(l.setRows)
	l.broker.OnHello(l.admit)
	return l
}

// ServeHTTP accepts a lending Mac's WebSocket.
func (l *Lender) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	macID, macName := r.URL.Query().Get("macHostId"), r.URL.Query().Get("macName")
	if macID == "" || macName == "" {
		http.Error(w, "macHostId and macName are required", http.StatusBadRequest)
		return
	}
	takeover := r.URL.Query().Get("takeover") == "1"

	l.mu.Lock()
	if l.record.MacHostID != "" && l.record.MacHostID != macID && !takeover {
		owner := l.record.MacName
		l.mu.Unlock()
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
		if err == nil {
			_ = ws.Close(CloseMoved, "moved:"+owner)
		}
		return
	}
	l.mu.Unlock()

	ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		return
	}
	ctx := context.WithoutCancel(r.Context())
	conn := websocket.NetConn(ctx, ws, websocket.MessageBinary)
	l.mu.Lock()
	l.pending[conn] = peer{ws: ws, mac: Record{MacHostID: macID, MacName: macName}, takeover: takeover}
	l.mu.Unlock()

	l.broker.ServeConn(ctx, conn)

	l.mu.Lock()
	delete(l.pending, conn)
	if l.current == ws {
		l.current, l.conn, l.curMac = nil, nil, Record{}
	}
	l.mu.Unlock()
}

func (l *Lender) admit(conn net.Conn, rows []string) bool {
	l.mu.Lock()
	next, ok := l.pending[conn]
	delete(l.pending, conn)
	owner := l.record
	if l.current != nil {
		owner = l.curMac
	}
	if ok && owner.MacHostID != "" && owner.MacHostID != next.mac.MacHostID && !next.takeover {
		l.mu.Unlock()
		_ = next.ws.Close(CloseMoved, "moved:"+owner.MacName)
		return false
	}
	if !ok || (l.current != nil && l.curMac.MacHostID != next.mac.MacHostID && len(rows) == 0) {
		l.mu.Unlock()
		return false
	}
	old, oldMac := l.current, l.curMac
	if l.conn != nil {
		l.broker.Detach(l.conn)
	}
	if len(rows) > 0 {
		if err := l.commit(recordFor(next.mac, rows)); err != nil {
			l.current, l.conn, l.curMac = nil, nil, Record{}
			l.mu.Unlock()
			l.log.Error("lend: save record; refusing the Mac", "err", err)
			_ = next.ws.Close(websocket.StatusInternalError, "could not save the lending record")
			if old != nil {
				_ = old.Close(websocket.StatusInternalError, "could not save the lending record")
			}
			return false
		}
	}
	l.current, l.conn, l.curMac = next.ws, conn, next.mac
	l.mu.Unlock()
	if old != nil {
		if oldMac.MacHostID != next.mac.MacHostID {
			_ = old.Close(CloseMoved, "moved:"+next.mac.MacName)
		} else {
			_ = old.Close(websocket.StatusNormalClosure, "")
		}
	}
	return true
}

func (l *Lender) setRows(conn net.Conn, rows []string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if conn != l.conn {
		return
	}
	var record Record
	if len(rows) > 0 {
		record = recordFor(l.curMac, rows)
	}
	if err := l.commit(record); err != nil {
		l.log.Error("lend: save record; refusing the change", "err", err)
		go func(ws *websocket.Conn) {
			_ = ws.Close(websocket.StatusInternalError, "could not save the lending record")
		}(l.current)
		return
	}
	if len(rows) == 0 {
		go func(ws *websocket.Conn) { _ = ws.Close(CloseStopped, "stopped") }(l.current)
	}
}

func recordFor(mac Record, rows []string) Record {
	return Record{
		MacHostID: mac.MacHostID,
		MacName:   mac.MacName,
		Browser:   slices.Contains(rows, KindBrowser),
		Screen:    slices.Contains(rows, KindScreen),
	}
}

func (l *Lender) commit(record Record) error {
	if record == l.record && !l.damaged {
		return nil
	}
	var err error
	if record == (Record{}) {
		if err = os.Remove(l.path); errors.Is(err, os.ErrNotExist) {
			err = nil
		}
	} else {
		data, _ := json.Marshal(record)
		tmp := l.path + ".tmp"
		if err = os.WriteFile(tmp, data, 0o600); err == nil {
			err = os.Rename(tmp, l.path)
		}
	}
	if err != nil {
		return err
	}
	l.record, l.damaged = record, false
	if record.Screen && l.onScreen != nil {
		go l.onScreen()
	}
	return nil
}

// DestroySession closes sessionID's tabs on the lending Mac while its
// browser row is on.
func (l *Lender) DestroySession(ctx context.Context, sessionID domain.SessionID) error {
	if _, on := l.Serving(KindBrowser); !on {
		return nil
	}
	return l.broker.DestroySession(ctx, sessionID)
}

// OnScreen is called each time a saved row change leaves the screen row on.
func (l *Lender) OnScreen(fn func()) {
	l.mu.Lock()
	l.onScreen = fn
	l.mu.Unlock()
}

// Serving reports the Mac that serves kind and whether its row is on.
func (l *Lender) Serving(kind string) (string, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	switch kind {
	case KindBrowser:
		return l.record.MacName, l.record.Browser || l.damaged
	case KindScreen:
		return l.record.MacName, l.record.Screen || l.damaged
	}
	return "", false
}

// MacHostID is the host ID of the Mac this computer is lent to.
func (l *Lender) MacHostID() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.record.MacHostID
}

// Status is the lent runtime status with RunsOn set to the Mac name.
func (l *Lender) Status() browserruntime.Status {
	status := l.broker.Status()
	l.mu.Lock()
	status.RunsOn = l.record.MacName
	l.mu.Unlock()
	return status
}

// Execute runs one command on the lending Mac.
func (l *Lender) Execute(ctx context.Context, sessionID domain.SessionID, action string, args map[string]interface{}) (browserruntime.Result, error) {
	if !l.broker.Status().Connected {
		l.mu.Lock()
		record, damaged := l.record, l.damaged
		l.mu.Unlock()
		if damaged {
			return browserruntime.Result{}, browserruntime.CommandError{
				Code:    "LEND_RECORD_DAMAGED",
				Message: "This computer's record of the Mac lending to it is damaged. On that Mac, turn its row off and on again in Settings.",
			}
		}
		if record.Browser || record.Screen {
			return browserruntime.Result{}, NotConnected(record.MacName)
		}
	}
	return l.broker.Execute(ctx, sessionID, action, args)
}

// NotConnected is the error for a lending Mac that is not connected.
func NotConnected(mac string) browserruntime.CommandError {
	return browserruntime.CommandError{
		Code:    "LEND_NOT_CONNECTED",
		Message: mac + " is not connected. Open Orchestrator on " + mac + ", or turn off its row.",
	}
}
