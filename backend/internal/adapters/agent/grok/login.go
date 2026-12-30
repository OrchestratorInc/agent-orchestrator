package grok

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// ErrLoginBusy reports a login file another Grok process is renewing.
var ErrLoginBusy = errors.New("another Grok process is using the saved login")

const (
	unifiedLoginKey   = "cursor::session"
	unifiedLoginScope = "cursor::"
	xaiLoginScope     = "https://auth.x.ai::"
	apiKeyLoginKey    = "xai::api_key" //nolint:gosec // an entry name, not a key

	loginRenewsBeforeExpiry = 5 * time.Minute
	loginExpiryMargin       = time.Minute
	loginDefaultLifetime    = 30 * 24 * time.Hour
)

// StoredLogin describes the login Grok saved, without its tokens.
type StoredLogin struct {
	Email     string
	APIKey    bool
	Renewable bool
	ExpiresAt time.Time
}

// NearExpiry reports a login Grok renews on start; a refused renewal empties the login file.
func (l StoredLogin) NearExpiry(now time.Time) bool {
	renewsBefore := loginRenewsBeforeExpiry
	if seconds, err := strconv.ParseUint(os.Getenv("GROK_AUTH_EARLY_INVALIDATION_SECS"), 10, 31); err == nil {
		renewsBefore = max(renewsBefore, time.Duration(seconds)*time.Second)
	}
	return !now.Add(renewsBefore + loginExpiryMargin).Before(l.ExpiresAt)
}

// ReadStoredLogin reads the saved login of Grok 2 (unified) or Grok 1, which share one file.
func ReadStoredLogin(unified bool) (login StoredLogin, found bool, err error) {
	path, err := loginPath()
	if err != nil || path == "" {
		return StoredLogin{}, false, err
	}
	data, err := os.ReadFile(path) //nolint:gosec // Grok's own login file
	if errors.Is(err, os.ErrNotExist) {
		return StoredLogin{}, false, nil
	}
	if err != nil {
		return StoredLogin{}, false, errors.New("the saved Grok login could not be read")
	}
	if strings.TrimSpace(string(data)) == "" {
		return StoredLogin{}, false, nil
	}
	var entries map[string]json.RawMessage
	if json.Unmarshal(data, &entries) != nil {
		return StoredLogin{}, false, errors.New("the saved Grok login has an unknown format")
	}
	key := loginKey(entries, unified)
	switch key {
	case "":
		return StoredLogin{}, false, nil
	case apiKeyLoginKey:
		return StoredLogin{APIKey: true}, true, nil
	}
	var entry struct {
		AuthMode     string    `json:"auth_mode"`
		Email        string    `json:"email"`
		RefreshToken string    `json:"refresh_token"`
		CreateTime   time.Time `json:"create_time"`
		ExpiresAt    time.Time `json:"expires_at"`
	}
	if json.Unmarshal(entries[key], &entry) != nil {
		return StoredLogin{}, false, errors.New("the saved Grok login has an unknown format")
	}
	if entry.AuthMode == "web_login" || entry.AuthMode == "grok" {
		// Grok no longer accepts these older sign-ins, so the login reads as expired.
		return StoredLogin{Email: strings.TrimSpace(entry.Email)}, true, nil
	}
	login = StoredLogin{
		Email:     strings.TrimSpace(entry.Email),
		APIKey:    entry.AuthMode == "api_key",
		Renewable: strings.TrimSpace(entry.RefreshToken) != "",
		ExpiresAt: entry.ExpiresAt,
	}
	if login.ExpiresAt.IsZero() {
		login.ExpiresAt = entry.CreateTime.Add(loginDefaultLifetime)
	}
	return login, true, nil
}

func loginKey(entries map[string]json.RawMessage, unified bool) string {
	if unified {
		if _, ok := entries[unifiedLoginKey]; ok {
			return unifiedLoginKey
		}
		return ""
	}
	var xai, others []string
	for key := range entries {
		switch {
		case strings.HasPrefix(key, xaiLoginScope):
			xai = append(xai, key)
		case key != apiKeyLoginKey && !strings.HasPrefix(key, unifiedLoginScope):
			others = append(others, key)
		}
	}
	switch {
	case len(xai) > 0:
		return slices.Min(xai)
	case len(others) > 0:
		return slices.Min(others)
	}
	if _, ok := entries[apiKeyLoginKey]; ok {
		return apiKeyLoginKey
	}
	return ""
}

// LoginLock is Grok's own login lock, held.
type LoginLock struct{ file *os.File }

// Release lets other Grok processes renew the login again.
func (l *LoginLock) Release() {
	_ = unlockLoginFile(l.file)
	_ = l.file.Close()
}

// HoldLogin takes Grok's own login lock, without which no Grok changes the saved login.
func HoldLogin() (*LoginLock, error) {
	path, err := loginPath()
	if err != nil {
		return nil, err
	}
	lockPath := filepath.Join(filepath.Dir(path), "auth.json.lock")
	file, err := os.OpenFile(lockPath, os.O_RDWR|os.O_CREATE, 0o600) //nolint:gosec // Grok's own lock file
	if err != nil {
		return nil, errors.New("the saved Grok login could not be locked")
	}
	if busy, err := lockLoginFile(file); err != nil {
		_ = file.Close()
		if busy {
			return nil, ErrLoginBusy
		}
		return nil, errors.New("the saved Grok login could not be locked")
	}
	held, heldErr := file.Stat()
	current, currentErr := os.Stat(lockPath)
	if heldErr != nil || currentErr != nil || !os.SameFile(held, current) {
		_ = file.Close()
		return nil, ErrLoginBusy
	}
	// Older Grok versions break a lock whose stamp is over a minute old.
	stamp := fmt.Appendf(nil, "%d:%d", os.Getpid(), time.Now().Unix())
	err = file.Truncate(0)
	if err == nil {
		_, err = file.WriteAt(stamp, 0)
	}
	if err != nil {
		_ = file.Close()
		return nil, errors.New("the saved Grok login could not be locked")
	}
	return &LoginLock{file: file}, nil
}

func loginPath() (string, error) {
	path := os.Getenv("GROK_AUTH_PATH")
	if path == "" {
		dir, err := grokConfigDir()
		if err != nil || dir == "" {
			return "", err
		}
		path = filepath.Join(dir, "auth.json")
	}
	if !filepath.IsAbs(path) {
		// Grok resolves it against its own folder, so it names another login in each session.
		return "", errors.New("the Grok login folder is set to a relative path")
	}
	return path, nil
}
