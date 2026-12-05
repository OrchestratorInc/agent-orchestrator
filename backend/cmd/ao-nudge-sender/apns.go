package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"sync"
	"time"
)

// Pusher delivers one nudge. A PermanentError means the nudge can never be sent (dead token).
type Pusher interface {
	Push(ctx context.Context, n Nudge) error
}

type PermanentError struct{ Reason string }

func (e PermanentError) Error() string { return "permanent: " + e.Reason }

type APNs struct {
	client *http.Client
	host   string
	topic  string
	keyID  string
	teamID string
	key    *ecdsa.PrivateKey

	mu       sync.Mutex
	jwt      string
	jwtIssue time.Time
	now      func() time.Time
}

func NewAPNsFromEnv() (*APNs, error) {
	raw := []byte(os.Getenv("APNS_KEY_P8"))
	if len(raw) == 0 {
		if path := os.Getenv("APNS_KEY_FILE"); path != "" {
			var err error
			if raw, err = os.ReadFile(path); err != nil {
				return nil, err
			}
		}
	}
	key, err := parseP8(raw)
	if err != nil {
		return nil, fmt.Errorf("APNS_KEY_P8/APNS_KEY_FILE: %w", err)
	}
	keyID, teamID := os.Getenv("APNS_KEY_ID"), os.Getenv("APNS_TEAM_ID")
	if keyID == "" || teamID == "" {
		return nil, errors.New("APNS_KEY_ID and APNS_TEAM_ID are required")
	}
	return &APNs{
		// Go's default transport negotiates HTTP/2 over TLS, which APNs requires.
		client: &http.Client{Timeout: 15 * time.Second},
		host:   envOr("APNS_HOST", "https://api.push.apple.com"),
		topic:  envOr("APNS_TOPIC", "dev.agent-orchestrator.desktop"),
		keyID:  keyID,
		teamID: teamID,
		key:    key,
		now:    time.Now,
	}, nil
}

func parseP8(raw []byte) (*ecdsa.PrivateKey, error) {
	block, _ := pem.Decode(raw)
	if block == nil {
		return nil, errors.New("no PEM block")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("not an EC key")
	}
	return key, nil
}

// token returns a provider JWT, reused for 50 minutes (APNs accepts 20-60).
func (a *APNs) token() (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	if a.jwt != "" && now.Sub(a.jwtIssue) < 50*time.Minute {
		return a.jwt, nil
	}
	enc := base64.RawURLEncoding
	header, _ := json.Marshal(map[string]string{"alg": "ES256", "kid": a.keyID})
	claims, _ := json.Marshal(map[string]any{"iss": a.teamID, "iat": now.Unix()})
	signing := enc.EncodeToString(header) + "." + enc.EncodeToString(claims)
	digest := sha256.Sum256([]byte(signing))
	r, s, err := ecdsa.Sign(rand.Reader, a.key, digest[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	a.jwt, a.jwtIssue = signing+"."+enc.EncodeToString(sig), now
	return a.jwt, nil
}

func apnsPayload(n Nudge) ([]byte, error) {
	payload := map[string]any{
		"aps": map[string]any{
			"alert": map[string]string{"title": n.Title, "body": n.Body},
			"sound": "default",
		},
		"kind": "next_day_nudge",
	}
	if n.Link != "" {
		payload["link"] = n.Link
	}
	return json.Marshal(payload)
}

func (a *APNs) Push(ctx context.Context, n Nudge) error {
	body, err := apnsPayload(n)
	if err != nil {
		return PermanentError{Reason: err.Error()}
	}
	jwt, err := a.token()
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.host+"/3/device/"+n.Token, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("authorization", "bearer "+jwt)
	req.Header.Set("apns-topic", a.topic)
	req.Header.Set("apns-push-type", "alert")
	req.Header.Set("apns-priority", "10")
	req.Header.Set("apns-collapse-id", "ao-next-day")
	// A Mac that is off for the day gets it when it wakes, but not days later.
	req.Header.Set("apns-expiration", strconv.FormatInt(n.SendAt.Add(12*time.Hour).Unix(), 10))
	resp, err := a.client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusOK {
		return nil
	}
	var reason struct {
		Reason string `json:"reason"`
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<10))
	_ = json.Unmarshal(raw, &reason)
	switch {
	case resp.StatusCode == http.StatusGone,
		reason.Reason == "BadDeviceToken", reason.Reason == "DeviceTokenNotForTopic", reason.Reason == "Unregistered":
		return PermanentError{Reason: reason.Reason}
	case resp.StatusCode == http.StatusBadRequest:
		return PermanentError{Reason: reason.Reason}
	}
	return fmt.Errorf("apns %d %s", resp.StatusCode, reason.Reason)
}

type logPusher struct{ logger *slog.Logger }

func (p logPusher) Push(_ context.Context, n Nudge) error {
	p.logger.Info("dry run push", "install", n.InstallID, "title", n.Title, "body", n.Body)
	return nil
}
