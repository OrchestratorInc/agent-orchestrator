package sessiondesktop

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// AgentEnv holds the local session capability supplied to the agent.
const AgentEnv = "AO_SESSION_DESKTOP"

// DeviceEnv opts a single paired device into desktop access.
const DeviceEnv = "AO_LINUX_DESKTOP_DEVICE"

var secret = []byte(rand.Text())

// AgentKey scopes agent access to the session and this daemon lifetime.
func AgentKey(id domain.SessionID) string {
	if runtime.GOOS != "linux" || strings.TrimSpace(os.Getenv(DeviceEnv)) == "" || id == "" {
		return ""
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(id))
	return hex.EncodeToString(mac.Sum(nil))
}

// Socket locates the private agent connection without exposing the capability.
func Socket(dataDir, key string) string {
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(dataDir, "screens", hex.EncodeToString(sum[:12])+".sock")
}

// Sessions supplies the current session lifecycle state.
type Sessions interface {
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
}

// Viewer serves a desktop while the paired device remains authorized.
type Viewer func(http.ResponseWriter, *http.Request, func() bool)
