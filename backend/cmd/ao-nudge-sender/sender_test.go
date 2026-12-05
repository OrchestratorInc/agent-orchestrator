package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func newTestStore(t *testing.T) *Store {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "n.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	s := &Store{db: db}
	if err := s.Migrate(context.Background()); err != nil {
		t.Fatal(err)
	}
	return s
}

func quiet() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func do(t *testing.T, h http.Handler, method, path, body string) int {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
	return rec.Code
}

func TestPutCancelAndValidation(t *testing.T) {
	now := time.Date(2026, 12, 5, 15, 0, 0, 0, time.UTC)
	store := newTestStore(t)
	h := NewServer(store, func() time.Time { return now }, quiet()).Routes()
	good := `{"apnsToken":"` + token + `","sendAt":"2026-12-06T11:00:00Z","title":"Fix login","body":"Claude Code finished","link":"ao://sessions/p/w"}`

	if code := do(t, h, "PUT", "/v1/nudges/install-0001", good); code != http.StatusNoContent {
		t.Fatalf("put = %d", code)
	}
	cases := map[string]string{
		"too far ahead": `{"apnsToken":"` + token + `","sendAt":"2026-12-09T11:00:00Z","title":"t","body":"b"}`,
		"bad token":     `{"apnsToken":"xyz","sendAt":"2026-12-06T11:00:00Z","title":"t","body":"b"}`,
		"empty title":   `{"apnsToken":"` + token + `","sendAt":"2026-12-06T11:00:00Z","title":" ","body":"b"}`,
		"foreign link":  `{"apnsToken":"` + token + `","sendAt":"2026-12-06T11:00:00Z","title":"t","body":"b","link":"https://evil.example"}`,
		"unknown field": `{"apnsToken":"` + token + `","sendAt":"2026-12-06T11:00:00Z","title":"t","body":"b","x":1}`,
	}
	for name, body := range cases {
		if code := do(t, h, "PUT", "/v1/nudges/install-0001", body); code != http.StatusBadRequest {
			t.Errorf("%s: code = %d", name, code)
		}
	}
	if code := do(t, h, "PUT", "/v1/nudges/bad!id", good); code != http.StatusBadRequest {
		t.Errorf("bad install id: %d", code)
	}

	due, _ := store.Due(context.Background(), now.Add(24*time.Hour), 10)
	if len(due) != 1 || due[0].Title != "Fix login" {
		t.Fatalf("due = %+v", due)
	}
	// A wrong token cannot cancel.
	other := strings.Repeat("f", 64)
	do(t, h, "DELETE", "/v1/nudges/install-0001", `{"apnsToken":"`+other+`"}`)
	if due, _ := store.Due(context.Background(), now.Add(24*time.Hour), 10); len(due) != 1 {
		t.Fatal("cancelled with the wrong token")
	}
	if code := do(t, h, "DELETE", "/v1/nudges/install-0001", `{"apnsToken":"`+token+`"}`); code != http.StatusNoContent {
		t.Fatalf("delete = %d", code)
	}
	if due, _ := store.Due(context.Background(), now.Add(24*time.Hour), 10); len(due) != 0 {
		t.Fatal("not cancelled")
	}
}

func TestRateLimit(t *testing.T) {
	now := time.Now()
	h := NewServer(newTestStore(t), func() time.Time { return now }, quiet()).Routes()
	var last int
	for i := 0; i < 31; i++ {
		last = do(t, h, "DELETE", "/v1/nudges/install-0001", `{"apnsToken":"`+token+`"}`)
	}
	if last != http.StatusTooManyRequests {
		t.Fatalf("31st request = %d", last)
	}
}

type fakePusher struct {
	err   error
	calls int
}

func (f *fakePusher) Push(context.Context, Nudge) error { f.calls++; return f.err }

func TestDispatcher(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 6, 11, 0, 0, 0, time.UTC)
	for name, tc := range map[string]struct {
		err      error
		attempts int
		left     int
	}{
		"sent":      {nil, 0, 0},
		"dead":      {PermanentError{Reason: "BadDeviceToken"}, 0, 0},
		"transient": {errors.New("503"), 0, 1},
		"gave up":   {errors.New("503"), maxAttempts - 1, 0},
	} {
		t.Run(name, func(t *testing.T) {
			store := newTestStore(t)
			_ = store.Put(ctx, Nudge{InstallID: "install-0001", Token: token, SendAt: now.Add(-time.Minute), Title: "t", Body: "b"}, now)
			if tc.attempts > 0 {
				_, _ = store.db.Exec(`UPDATE nudges SET attempts = ?`, tc.attempts)
			}
			pusher := &fakePusher{err: tc.err}
			(&Dispatcher{Store: store, Pusher: pusher, Now: func() time.Time { return now }, Logger: quiet()}).Tick(ctx)
			if pusher.calls != 1 {
				t.Fatalf("calls = %d", pusher.calls)
			}
			var left int
			_ = store.db.QueryRow(`SELECT COUNT(*) FROM nudges`).Scan(&left)
			if left != tc.left {
				t.Fatalf("left = %d, want %d", left, tc.left)
			}
			if due, _ := store.Due(ctx, now, 10); len(due) != 0 {
				t.Fatal("a retried nudge is due again immediately")
			}
		})
	}
}

// cancelingPusher cancels the second install's nudge while pushing the first.
type cancelingPusher struct {
	store    *Store
	pushed   []string
	canceled bool
}

func (c *cancelingPusher) Push(ctx context.Context, n Nudge) error {
	c.pushed = append(c.pushed, n.InstallID)
	removed, err := c.store.Cancel(ctx, "install-0002", token)
	c.canceled = c.canceled || removed
	return err
}

func TestDispatcherSkipsNudgeCanceledMidBatch(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 6, 11, 0, 0, 0, time.UTC)
	store := newTestStore(t)
	_ = store.Put(ctx, Nudge{InstallID: "install-0001", Token: token, SendAt: now.Add(-2 * time.Minute), Title: "t", Body: "b"}, now)
	_ = store.Put(ctx, Nudge{InstallID: "install-0002", Token: token, SendAt: now.Add(-time.Minute), Title: "t", Body: "b"}, now)
	pusher := &cancelingPusher{store: store}
	(&Dispatcher{Store: store, Pusher: pusher, Now: func() time.Time { return now }, Logger: quiet()}).Tick(ctx)
	if len(pusher.pushed) != 1 || pusher.pushed[0] != "install-0001" {
		t.Fatalf("pushed = %v, want only install-0001", pusher.pushed)
	}
	if !pusher.canceled {
		t.Fatal("the second nudge was never canceled")
	}
}

func TestAPNsPush(t *testing.T) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	der, _ := x509.MarshalPKCS8PrivateKey(key)
	parsed, err := parseP8(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))
	if err != nil {
		t.Fatal(err)
	}
	var got *http.Request
	var body map[string]any
	status := http.StatusOK
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = r
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.WriteHeader(status)
		if status != http.StatusOK {
			_, _ = w.Write([]byte(`{"reason":"BadDeviceToken"}`))
		}
	}))
	defer srv.Close()
	a := &APNs{client: srv.Client(), host: srv.URL, topic: "dev.agent-orchestrator.desktop", keyID: "KEY1234567", teamID: "TEAM123456", key: parsed, now: time.Now}
	n := Nudge{InstallID: "i", Token: token, SendAt: time.Now(), Title: "Fix login", Body: "done", Link: "ao://sessions/p/w"}
	if err := a.Push(context.Background(), n); err != nil {
		t.Fatal(err)
	}
	if got.URL.Path != "/3/device/"+token || got.Header.Get("apns-topic") != "dev.agent-orchestrator.desktop" || got.Header.Get("apns-push-type") != "alert" {
		t.Fatalf("request = %s %v", got.URL.Path, got.Header)
	}
	alert := body["aps"].(map[string]any)["alert"].(map[string]any)
	if alert["title"] != "Fix login" || body["link"] != "ao://sessions/p/w" {
		t.Fatalf("body = %v", body)
	}
	// The JWT verifies with the key.
	parts := strings.Split(strings.TrimPrefix(got.Header.Get("authorization"), "bearer "), ".")
	sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if !ecdsa.Verify(&key.PublicKey, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Fatal("JWT signature does not verify")
	}
	status = http.StatusBadRequest
	var permanent PermanentError
	if err := a.Push(context.Background(), n); !errors.As(err, &permanent) {
		t.Fatalf("err = %v, want permanent", err)
	}
}

func TestRateLimitIgnoresForwardedHeadersUnlessTrusted(t *testing.T) {
	now := time.Now()
	srv := NewServer(newTestStore(t), func() time.Time { return now }, quiet())
	h := srv.Routes()
	spoof := func(i int) int {
		req := httptest.NewRequest(http.MethodDelete, "/v1/nudges/install-0001", strings.NewReader(`{"apnsToken":"`+token+`"}`))
		req.Header.Set("X-Forwarded-For", "10.0.0."+strings.Repeat("1", 1+i%3))
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}
	var last int
	for i := 0; i < 31; i++ {
		last = spoof(i)
	}
	if last != http.StatusTooManyRequests {
		t.Fatalf("spoofed header bypassed the limit: %d", last)
	}
	if got := clientIP(&http.Request{RemoteAddr: "1.2.3.4:5", Header: http.Header{"X-Forwarded-For": {"9.9.9.9"}}}, true); got != "9.9.9.9" {
		t.Fatalf("trusted = %s", got)
	}
}

func TestDoneKeepsReplacementWithNewText(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 6, 11, 0, 0, 0, time.UTC)
	store := newTestStore(t)
	read := Nudge{InstallID: "install-0001", Token: token, SendAt: now.Add(-time.Minute), Title: "old", Body: "b"}
	_ = store.Put(ctx, read, now)
	replaced := read
	replaced.Title = "new"
	_ = store.Put(ctx, replaced, now)
	if err := store.Done(ctx, read); err != nil {
		t.Fatal(err)
	}
	if pending, _ := store.Pending(ctx, replaced); !pending {
		t.Fatal("Done for the old text removed the replacement")
	}
}
