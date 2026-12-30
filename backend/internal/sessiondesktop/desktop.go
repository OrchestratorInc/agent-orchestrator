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

const AgentEnv = "AO_SESSION_DESKTOP"
const DeviceEnv = "AO_LINUX_DESKTOP_DEVICE"

var secret = []byte(rand.Text())

func AgentKey(id domain.SessionID) string {
	if runtime.GOOS != "linux" || strings.TrimSpace(os.Getenv(DeviceEnv)) == "" || id == "" {
		return ""
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(id))
	return hex.EncodeToString(mac.Sum(nil))
}

func Socket(dataDir, key string) string {
	sum := sha256.Sum256([]byte(key))
	return filepath.Join(dataDir, "screens", hex.EncodeToString(sum[:12])+".sock")
}

type Sessions interface {
	GetSession(context.Context, domain.SessionID) (domain.SessionRecord, bool, error)
}

type Viewer func(http.ResponseWriter, *http.Request, func() bool)
