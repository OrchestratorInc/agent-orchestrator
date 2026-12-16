package lend

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/aoagents/agent-orchestrator/backend/internal/browserruntime"
)

type mac struct {
	ws   *websocket.Conn
	conn net.Conn
	enc  *json.Encoder
	dec  *json.Decoder
}

func dialMac(t *testing.T, server *httptest.Server, hostID, name, takeover string) *mac {
	t.Helper()
	q := url.Values{"macHostId": {hostID}, "macName": {name}, "takeover": {takeover}}
	u := "ws" + strings.TrimPrefix(server.URL, "http") + "/?" + q.Encode()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, u, nil)
	if err != nil {
		t.Fatal(err)
	}
	conn := websocket.NetConn(context.Background(), ws, websocket.MessageBinary)
	t.Cleanup(func() { _ = conn.Close() })
	return &mac{ws: ws, conn: conn, enc: json.NewEncoder(conn), dec: json.NewDecoder(conn)}
}

func (m *mac) hello(t *testing.T, rows ...string) {
	t.Helper()
	if err := m.enc.Encode(map[string]any{"type": "hello", "version": browserruntime.ProtocolVersion, "rows": rows}); err != nil {
		t.Fatal(err)
	}
	var reply map[string]any
	if err := m.dec.Decode(&reply); err != nil {
		t.Fatal(err)
	}
	if reply["type"] != "hello-ok" {
		t.Fatalf("hello reply = %v", reply)
	}
}

func (m *mac) closeStatus(t *testing.T) (websocket.StatusCode, string) {
	t.Helper()
	_ = m.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var msg map[string]any
	for {
		err := m.dec.Decode(&msg)
		if err == nil {
			continue
		}
		var ce websocket.CloseError
		if errors.As(err, &ce) {
			return ce.Code, ce.Reason
		}
		return websocket.CloseStatus(err), ""
	}
}

func (m *mac) closeStatusAsync(t *testing.T) func() (websocket.StatusCode, string) {
	type result struct {
		code   websocket.StatusCode
		reason string
	}
	ch := make(chan result, 1)
	go func() {
		code, reason := m.closeStatus(t)
		ch <- result{code, reason}
	}()
	return func() (websocket.StatusCode, string) {
		r := <-ch
		return r.code, r.reason
	}
}

func waitServing(t *testing.T, l *Lender, kind, wantMac string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		got, on := l.Serving(kind)
		if on && got == wantMac {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("Serving(%q) = %q,%v; want %q,true", kind, got, on, wantMac)
		}
		time.Sleep(time.Millisecond)
	}
}

// waitConnected waits for the broker to publish the admitted Mac's
// connection, which it does just after replying hello-ok.
func waitConnected(t *testing.T, l *Lender) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !l.Status().Connected; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("lending Mac never connected")
		}
	}
}

func TestRecordPersistsAcrossNew(t *testing.T) {
	dir := t.TempDir()
	l := New(dir, nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	pro.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Pro")

	again := New(dir, nil)
	if mac, on := again.Serving(KindBrowser); !on || mac != "MacBook Pro" {
		t.Fatalf("Serving(browser) after New = %q,%v", mac, on)
	}
	if _, on := again.Serving(KindScreen); on {
		t.Fatal("Serving(screen) is on")
	}
}

func TestStaleMacRefusedWithoutTakeover(t *testing.T) {
	dir := t.TempDir()
	l := New(dir, nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	pro.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Pro")
	_ = pro.conn.Close()

	air := dialMac(t, server, "h-air", "MacBook Air", "0")
	code, reason := air.closeStatus(t)
	if code != CloseMoved || reason != "moved:MacBook Pro" {
		t.Fatalf("close = %d %q, want 4001 moved:MacBook Pro", code, reason)
	}
	if mac, on := l.Serving(KindBrowser); !on || mac != "MacBook Pro" {
		t.Fatalf("record changed: %q,%v", mac, on)
	}
}

func TestTakeoverClosesOldMac(t *testing.T) {
	l := New(t.TempDir(), nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	pro.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Pro")
	proClosed := pro.closeStatusAsync(t)

	air := dialMac(t, server, "h-air", "MacBook Air", "1")
	air.hello(t, KindScreen)
	code, reason := proClosed()
	if code != CloseMoved || reason != "moved:MacBook Air" {
		t.Fatalf("pro close = %d %q, want 4001 moved:MacBook Air", code, reason)
	}
	waitServing(t, l, KindScreen, "MacBook Air")
	if _, on := l.Serving(KindBrowser); on {
		t.Fatal("browser row still on after Air took over with screen only")
	}
}

func TestTakeoverWaitsForAValidHelloWithRows(t *testing.T) {
	l := New(t.TempDir(), nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "0")
	pro.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Pro")
	waitConnected(t, l)

	dropped := dialMac(t, server, "h-air", "MacBook Air", "1")
	_ = dropped.conn.Close()
	empty := dialMac(t, server, "h-air", "MacBook Air", "1")
	_ = empty.enc.Encode(map[string]any{"type": "hello", "version": browserruntime.ProtocolVersion, "rows": []string{}})
	_ = empty.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var reply map[string]any
	if err := empty.dec.Decode(&reply); err == nil && reply["type"] == "hello-ok" {
		t.Fatalf("an empty takeover was accepted: %v", reply)
	}

	time.Sleep(100 * time.Millisecond)
	if mac, on := l.Serving(KindBrowser); !on || mac != "MacBook Pro" || !l.Status().Connected {
		t.Fatalf("Serving = %q,%v connected=%v; want MacBook Pro still lending", mac, on, l.Status().Connected)
	}
	if err := pro.enc.Encode(map[string]any{"type": "pong"}); err != nil {
		t.Fatalf("pro was disconnected: %v", err)
	}
}

func TestReconnectWithoutTakeoverLosesToATakeoverThatFinishedFirst(t *testing.T) {
	l := New(t.TempDir(), nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "0")
	pro.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Pro")
	waitConnected(t, l)

	proClosed := pro.closeStatusAsync(t)
	late := dialMac(t, server, "h-pro", "MacBook Pro", "0")
	air := dialMac(t, server, "h-air", "MacBook Air", "1")
	air.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Air")
	waitConnected(t, l)
	if code, _ := proClosed(); code != CloseMoved {
		t.Fatalf("pro closed with %d; want moved", code)
	}
	// Admitting Air saves the record before the broker publishes its connection.
	for deadline := time.Now().Add(5 * time.Second); !l.Status().Connected; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("MacBook Air never connected")
		}
	}

	lateClosed := late.closeStatusAsync(t)
	_ = late.enc.Encode(map[string]any{"type": "hello", "version": browserruntime.ProtocolVersion, "rows": []string{KindBrowser}})
	if code, reason := lateClosed(); code != CloseMoved || reason != "moved:MacBook Air" {
		t.Fatalf("late reconnect closed with %d %q; want moved:MacBook Air", code, reason)
	}
	if mac, on := l.Serving(KindBrowser); !on || mac != "MacBook Air" || !l.Status().Connected {
		t.Fatalf("Serving = %q,%v connected=%v; want MacBook Air still lending", mac, on, l.Status().Connected)
	}
}

func TestSameMacReconnectReplaces(t *testing.T) {
	l := New(t.TempDir(), nil)
	server := httptest.NewServer(l)
	defer server.Close()
	first := dialMac(t, server, "h-pro", "MacBook Pro", "0")
	first.hello(t, KindBrowser)
	firstClosed := first.closeStatusAsync(t)
	second := dialMac(t, server, "h-pro", "MacBook Pro", "0")
	second.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Pro")
	for deadline := time.Now().Add(5 * time.Second); !l.Status().Connected; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("second connection not served")
		}
	}
	if code, _ := firstClosed(); code == CloseMoved {
		t.Fatal("same Mac was told it moved")
	}
}

func TestStoppedLenderKeepsDisplacedMacOffAcrossRestart(t *testing.T) {
	dir := t.TempDir()
	l := New(dir, nil)
	server := httptest.NewServer(l)
	defer server.Close()
	air := dialMac(t, server, "h-air", "MacBook Air", "1")
	air.hello(t, KindScreen)
	_ = air.conn.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	pro.hello(t, KindBrowser, KindScreen)
	waitServing(t, l, KindScreen, "MacBook Pro")
	closed := pro.closeStatusAsync(t)
	if err := pro.enc.Encode(map[string]any{"type": "rows", "rows": []string{}}); err != nil {
		t.Fatal(err)
	}
	if code, reason := closed(); code != CloseStopped || reason != "stopped" {
		t.Fatalf("closed with %d %q; want the stopped acknowledgement", code, reason)
	}
	restarted := New(dir, nil)
	for _, lender := range []*Lender{l, restarted} {
		for _, kind := range []string{KindBrowser, KindScreen} {
			if _, on := lender.Serving(kind); on {
				t.Fatalf("%s still on after stop", kind)
			}
		}
	}
	again := httptest.NewServer(restarted)
	defer again.Close()
	stale := dialMac(t, again, "h-air", "MacBook Air", "0")
	_ = stale.enc.Encode(map[string]any{"type": "hello", "version": browserruntime.ProtocolVersion, "rows": []string{KindScreen}})
	if code, _ := stale.closeStatus(t); code != CloseMoved {
		t.Fatalf("automatic reconnect closed with %d, want moved", code)
	}
	dialMac(t, again, "h-air", "MacBook Air", "1").hello(t, KindScreen)
	waitServing(t, restarted, KindScreen, "MacBook Air")
}

func TestExecuteNotConnected(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "lend.json"), []byte(`{"macHostId":"h-pro","macName":"MacBook Pro","browser":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	l := New(dir, nil)
	_, err := l.Execute(context.Background(), "s1", "snapshot", nil)
	var ce browserruntime.CommandError
	if !errors.As(err, &ce) {
		t.Fatalf("err = %v, want CommandError", err)
	}
	if ce.Code != "LEND_NOT_CONNECTED" || ce.Message != "MacBook Pro is not connected. Open Orchestrator on MacBook Pro, or turn off its row." {
		t.Fatalf("err = %#v", ce)
	}
}

func TestRowsFromSupersededConnectionIgnored(t *testing.T) {
	dir := t.TempDir()
	l := New(dir, nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	pro.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Pro")

	stale, other := net.Pipe()
	defer stale.Close()
	defer other.Close()
	l.setRows(stale, nil)

	if mac, on := l.Serving(KindBrowser); !on || mac != "MacBook Pro" {
		t.Fatalf("Serving = %q %v, want MacBook Pro kept", mac, on)
	}
	if _, err := os.Stat(filepath.Join(dir, "lend.json")); err != nil {
		t.Fatalf("lend.json: %v, want kept", err)
	}
}

func TestDamagedRecordFailsUntilAMacConnects(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "lend.json"), []byte(`{"macHostId":"h-pro","mac`), 0o600); err != nil {
		t.Fatal(err)
	}
	l := New(dir, nil)
	for _, kind := range []string{KindBrowser, KindScreen} {
		if _, on := l.Serving(kind); !on {
			t.Fatalf("Serving(%q) is off; a damaged record must not run steps here", kind)
		}
	}
	_, err := l.Execute(context.Background(), "s1", "snapshot", nil)
	var ce browserruntime.CommandError
	if !errors.As(err, &ce) || ce.Code != "LEND_RECORD_DAMAGED" {
		t.Fatalf("err = %v, want LEND_RECORD_DAMAGED", err)
	}

	server := httptest.NewServer(l)
	defer server.Close()
	air := dialMac(t, server, "h-air", "MacBook Air", "1")
	air.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Air")
	if _, on := l.Serving(KindScreen); on {
		t.Fatal("screen still routed to the lender after the Mac rewrote the record")
	}
}

func TestReconnectWithNoRowsIsAcknowledged(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "lend.json"), []byte(`{"macHostId":"h-pro","macName":"MacBook Pro","browser":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	l := New(dir, nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "0")
	closed := pro.closeStatusAsync(t)
	_ = pro.enc.Encode(map[string]any{"type": "hello", "version": browserruntime.ProtocolVersion, "rows": []string{}})
	if code, _ := closed(); code != CloseStopped {
		t.Fatalf("closed with %d; want the stopped acknowledgement", code)
	}
	if _, on := l.Serving(KindBrowser); on {
		t.Fatal("record still lends the browser")
	}
}

func TestRowsThatCannotBeSavedAreRefused(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "lend.json.tmp"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "lend.json.tmp", "keep"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	l := New(dir, nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	_ = pro.enc.Encode(map[string]any{"type": "hello", "version": browserruntime.ProtocolVersion, "rows": []string{KindBrowser}})
	_ = pro.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var reply map[string]any
	if err := pro.dec.Decode(&reply); err == nil && reply["type"] == "hello-ok" {
		t.Fatal("the Mac was told its rows were accepted before they were saved")
	}
	if code, _ := pro.closeStatus(t); code != websocket.StatusInternalError {
		t.Fatalf("closed with %d; want an internal error for the unsaved row", code)
	}
	if _, on := l.Serving(KindBrowser); on {
		t.Fatal("an unsaved row is reported as lending")
	}
}

func TestUnreadableRecordKeepsStepsOffThisComputer(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "lend.json"), 0o700); err != nil {
		t.Fatal(err)
	}
	l := New(dir, nil)
	for _, kind := range []string{KindBrowser, KindScreen} {
		if _, on := l.Serving(kind); !on {
			t.Fatalf("Serving(%q) is off; an unreadable record must not run steps here", kind)
		}
	}
}

func TestTurnOffThatCannotSaveTheRecordIsRetried(t *testing.T) {
	dir := t.TempDir()
	l := New(dir, nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	pro.hello(t, KindScreen)
	waitServing(t, l, KindScreen, "MacBook Pro")
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	closed := pro.closeStatusAsync(t)
	if err := pro.enc.Encode(map[string]any{"type": "rows", "rows": []string{}}); err != nil {
		t.Fatal(err)
	}
	if code, _ := closed(); code != websocket.StatusInternalError {
		t.Fatalf("closed with %d; want an internal error so the Mac sends the turn-off again", code)
	}
	if _, on := l.Serving(KindScreen); !on {
		t.Fatal("the row is off here while its record is still saved")
	}
}

func TestScreenRowTurningOnIsAnnounced(t *testing.T) {
	l := New(t.TempDir(), nil)
	announced := make(chan struct{}, 4)
	l.OnScreen(func() { announced <- struct{}{} })
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	pro.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Pro")
	select {
	case <-announced:
		t.Fatal("announced a screen row for a browser-only Mac")
	case <-time.After(50 * time.Millisecond):
	}
	if err := pro.enc.Encode(map[string]any{"type": "rows", "rows": []string{KindBrowser, KindScreen}}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-announced:
	case <-time.After(5 * time.Second):
		t.Fatal("adding the screen row was not announced")
	}
}

func TestDestroySessionReachesTheLendingMac(t *testing.T) {
	l := New(t.TempDir(), nil)
	server := httptest.NewServer(l)
	defer server.Close()
	if err := l.DestroySession(context.Background(), "s1"); err != nil {
		t.Fatalf("DestroySession with no lending Mac = %v", err)
	}
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	pro.hello(t, KindBrowser)
	waitServing(t, l, KindBrowser, "MacBook Pro")
	done := make(chan error, 1)
	go func() { done <- l.DestroySession(context.Background(), "s1") }()
	_ = pro.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	var cmd map[string]any
	if err := pro.dec.Decode(&cmd); err != nil {
		t.Fatal(err)
	}
	if cmd["action"] != "__destroy-session" || cmd["sessionId"] != "s1" {
		t.Fatalf("command = %v", cmd)
	}
	if err := pro.enc.Encode(map[string]any{"type": "result", "requestId": cmd["requestId"], "ok": true, "result": map[string]any{"destroyed": true}}); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatalf("DestroySession = %v", err)
	}
}

func TestCommandDuringTakeoverNeverReachesTheOldMac(t *testing.T) {
	l := New(t.TempDir(), nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	pro.hello(t, KindScreen)
	waitServing(t, l, KindScreen, "MacBook Pro")
	sent := make(chan error, 1)
	l.OnScreen(func() {
		l.Serving(KindScreen)
		ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		_, err := l.Execute(ctx, "s1", "__computer-use-call", nil)
		sent <- err
	})
	commands := make(chan string, 4)
	closed := make(chan websocket.StatusCode, 1)
	go func() {
		for {
			var msg map[string]any
			if err := pro.dec.Decode(&msg); err != nil {
				closed <- websocket.CloseStatus(err)
				return
			}
			if msg["type"] == "command" {
				commands <- fmt.Sprint(msg["action"])
			}
		}
	}()
	air := dialMac(t, server, "h-air", "MacBook Air", "1")
	air.hello(t, KindScreen)
	<-sent
	if code := <-closed; code != CloseMoved {
		t.Fatalf("old Mac closed with %d; want moved", code)
	}
	select {
	case action := <-commands:
		t.Fatalf("old Mac received %q after the new Mac's record was saved", action)
	default:
	}
}

func TestFailedTakeoverSaveKeepsTheServingMac(t *testing.T) {
	dir := t.TempDir()
	l := New(dir, nil)
	server := httptest.NewServer(l)
	defer server.Close()
	pro := dialMac(t, server, "h-pro", "MacBook Pro", "1")
	pro.hello(t, KindScreen)
	waitServing(t, l, KindScreen, "MacBook Pro")
	waitConnected(t, l)
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	air := dialMac(t, server, "h-air", "MacBook Air", "1")
	_ = air.enc.Encode(map[string]any{"type": "hello", "version": browserruntime.ProtocolVersion, "rows": []string{KindScreen}})
	if code, _ := air.closeStatus(t); code != websocket.StatusInternalError {
		t.Fatalf("new Mac closed with %d; want an internal error", code)
	}
	if mac, on := l.Serving(KindScreen); !on || mac != "MacBook Pro" {
		t.Fatalf("Serving = %q %v; want MacBook Pro still serving", mac, on)
	}
	go func() {
		var cmd map[string]any
		if pro.dec.Decode(&cmd) == nil {
			_ = pro.enc.Encode(map[string]any{"type": "result", "requestId": cmd["requestId"], "ok": true, "result": "clicked"})
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	result, err := l.Execute(ctx, "s1", "__computer-use-call", nil)
	if err != nil || result.Value != "clicked" {
		t.Fatalf("Execute on the serving Mac = %v, %v", result.Value, err)
	}
}
