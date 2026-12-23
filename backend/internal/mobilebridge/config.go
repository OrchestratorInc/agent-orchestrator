// Package mobilebridge owns the durable state and helpers for the Connect
// Mobile LAN listener: the ~/.ao/mobile/config.json store and the rotating
// connection password. It has no httpd/daemon dependencies.
package mobilebridge

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/crypto/bcrypt"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// DefaultPort is the LAN listener's default port for the Connect Mobile
// bridge. Distinct from config.DefaultPort (the loopback API port) since the
// two listeners can run concurrently.
const DefaultPort = 3011

// State is the persisted Connect Mobile bridge config in ~/.ao/mobile/config.json.
// Password is stored in plaintext by deliberate decision: it is a low-value,
// rotating LAN enabler that already travels in plaintext over the LAN and is
// shown on the desktop screen, so persisting it (in a 0600 file under ~/.ao)
// lets the desktop redisplay it while the bridge is enabled. The daemon derives
// the auth hash from it in memory (HashPassword) — see BridgeService.
type State struct {
	Enabled  bool   `json:"enabled"`
	Password string `json:"password"`
	LastPort int    `json:"lastPort"`
	// The last rotated credential stays recognizable as stale after restart.
	RetiredPasswordHash string `json:"retiredPasswordHash,omitempty"`
	// AccountTokenHash permits a separate, machine-scoped credential to be
	// synchronized across devices without uploading the pairing password.
	AccountTokenHash string `json:"accountTokenHash,omitempty"`
	// AccountToken is kept beside the pairing password in this owner-only file
	// so a failed cloud registration can retry the same credential instead of
	// rotating the host on every sync.
	AccountToken string `json:"accountToken,omitempty"`
	// AccountTokenOwner makes issuance idempotent for retries by the same AO
	// account while still allowing an intentional re-link by another account.
	AccountTokenOwner string `json:"accountTokenOwner,omitempty"`
	// RequireDeviceCredentials makes the remote listener refuse the pairing password.
	RequireDeviceCredentials bool `json:"requireDeviceCredentials,omitempty"`
	// ViewOnly lets the account's devices read this machine but not change it.
	ViewOnly bool `json:"viewOnly,omitempty"`
	// NoPublicTunnel keeps the self-hosted remote listener off the managed
	// Cloudflare tunnel, including after daemon restart. Old Connect Mobile
	// configs default to false and keep their existing behavior.
	NoPublicTunnel bool `json:"noPublicTunnel"`
	// LoopbackOnly keeps the authenticated listener reachable only by a local
	// connector. Old Connect Mobile configs remain LAN-bound by default.
	LoopbackOnly bool `json:"loopbackOnly,omitempty"`
	// SecurePairing is the opt-in TLS-over-Tailscale mode. Persisted so a daemon
	// restart (backend/internal/daemon/mobile_restore.go, via
	// BridgeService.RestoreOnBoot) knows to re-apply the `tailscale serve` proxy
	// — pointed at whatever port the restarted LAN listener actually bound, not
	// this struct's LastPort, since Start can fall back to an ephemeral port.
	SecurePairing bool `json:"securePairing"`
	// ServeCleanupPending survives a failed Tailscale Serve teardown so a later
	// tunnel-only setup cannot inherit an AO-owned tailnet route.
	ServeCleanupPending bool `json:"serveCleanupPending,omitempty"`
	ServePort           int  `json:"servePort,omitempty"`
	UseTailscale        bool `json:"useTailscale,omitempty"`
	TailscaleOnly       bool `json:"tailscaleOnly,omitempty"`
	// KeepAwake is an independent wake choice. Changing the mobile listener's
	// Enabled state does not acquire or release wake ownership.
	KeepAwake    bool `json:"keepAwake"`
	KeepAwakeLid bool `json:"keepAwakeLid,omitempty"`
	// BrowserRemoteAccess is an explicit, additional opt-in for streaming and
	// controlling the desktop-owned browser from a paired phone. Existing
	// installations deserialize the omitted field as false.
	BrowserRemoteAccess bool `json:"browserRemoteAccess"`
}

// BindsLoopback reports whether the listener stays off the local network.
func (s State) BindsLoopback() bool { return s.LoopbackOnly || s.TailscaleOnly }

// WithOnlyTailscale removes every way in but Tailscale, account link included.
func (s State) WithOnlyTailscale() State {
	s.UseTailscale, s.TailscaleOnly, s.SecurePairing, s.NoPublicTunnel = true, true, true, true
	s.LoopbackOnly, s.ServeCleanupPending = false, false
	s.AccountTokenHash, s.AccountToken, s.AccountTokenOwner = "", "", ""
	return s
}

// Path returns the Connect Mobile config file location under the data dir
// (~/.ao/mobile/config.json).
func Path(dataDir string) string { return filepath.Join(dataDir, "mobile", "config.json") }

// Load reads the Connect Mobile config from path. A missing file is not an
// error: it yields the zero State (bridge disabled).
func Load(path string) (State, error) {
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return State{}, nil
	}
	if err != nil {
		return State{}, errors.Errorf("read mobile config: %w", err)
	}
	var s State
	if err := json.Unmarshal(b, &s); err != nil {
		return State{}, errors.Errorf("parse mobile config: %w", err)
	}
	return s, nil
}

// Save atomically writes s to path (0600) via a temp file + rename, creating the
// parent dir if needed. State.Password is persisted in plaintext by deliberate,
// documented decision — see the State doc comment.
func Save(path string, s State) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return errors.Errorf("mkdir mobile dir: %w", err)
	}
	//nolint:gosec // G117: persisting the rotating LAN password is the deliberate, documented purpose of State (see its doc comment).
	b, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return writeFileAtomic(path, b)
}

// writeFileAtomic replaces path with b, readable by this user only, so a
// reader never sees half a file.
func writeFileAtomic(path string, b []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer func() { _ = os.Remove(tmpName) }()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(b); err != nil {
		_ = tmp.Close()
		return err
	}
	// On disk before the rename, so a power loss cannot leave an empty file.
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	// The rename on disk too, so a power loss cannot bring back the old file
	// or none. Best effort: Windows cannot sync a directory.
	if dir, err := os.Open(filepath.Dir(path)); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}

const pwAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

// GeneratePassword returns a fresh 8-character alphanumeric connection password
// drawn from a cryptographically secure source.
func GeneratePassword() (string, error) {
	buf := make([]byte, 8)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	for i, b := range buf {
		buf[i] = pwAlphabet[int(b)%len(pwAlphabet)]
	}
	return string(buf), nil
}

// Live passwords and one-time codes need a fast lookup under the listener
// lock. Key that lookup per process and never persist the result.
var passwordKey = []byte(rand.Text())

// HashPassword identifies a password or pairing code in this process only.
func HashPassword(pw string) string {
	mac := hmac.New(sha256.New, passwordKey)
	_, _ = mac.Write([]byte(pw))
	return "live:" + hex.EncodeToString(mac.Sum(nil))
}

// PasswordMatches accepts only live password digests.
func PasswordMatches(hash, pw string) bool {
	return hmac.Equal([]byte(hash), []byte(HashPassword(pw)))
}

// HashRetiredPassword protects the one stale credential retained across restarts.
func HashRetiredPassword(pw string) (string, error) {
	hash, err := bcrypt.GenerateFromPassword([]byte(pw), bcrypt.DefaultCost)
	return string(hash), err
}

// RetiredPassword recognizes stale retries for lockout accounting only.
type RetiredPassword struct {
	mu   sync.Mutex
	hash string
}

// NewRetiredPassword accepts a stored verifier or an in-memory digest.
func NewRetiredPassword(hash string) *RetiredPassword {
	return &RetiredPassword{hash: hash}
}

// Matches replaces a verified bcrypt hash with a process-local digest until eviction.
func (p *RetiredPassword) Matches(candidate string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	switch {
	case strings.HasPrefix(p.hash, "live:"):
		return PasswordMatches(p.hash, candidate)
	case len(p.hash) == sha256.Size*2:
		// Read-only compatibility with the old on-disk SHA-256 digest.
		return TokenMatches(p.hash, candidate)
	default:
		if bcrypt.CompareHashAndPassword([]byte(p.hash), []byte(candidate)) != nil {
			return false
		}
		p.hash = HashPassword(candidate)
		return true
	}
}

// HashToken is the stable digest used by device and account token registries.
// Both tokens are generated from 32 random bytes.
func HashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// TokenMatches checks a high-entropy token against its stored digest.
func TokenMatches(hash, token string) bool {
	return hash != "" && subtle.ConstantTimeCompare([]byte(hash), []byte(HashToken(token))) == 1
}
