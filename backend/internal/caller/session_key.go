package caller

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"

	"github.com/aoagents/agent-orchestrator/backend/internal/runfile"
)

var sessionSecret atomic.Pointer[[32]byte]

func LoadSessionSecret(dir string) error {
	path := filepath.Join(dir, "session-grants.key")
	var key [32]byte
	if err := runfile.Private(path, false); errors.Is(err, os.ErrNotExist) {
		rand.Read(key[:])
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		_, writeErr := f.Write(key[:])
		if err := errors.Join(writeErr, f.Close()); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	if err := runfile.Private(path, false); err != nil {
		return err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	if len(data) != len(key) {
		return errors.New("invalid session grant key")
	}
	copy(key[:], data)
	sessionSecret.Store(&key)
	return nil
}

func SessionKey(id string) string {
	key := sessionSecret.Load()
	if key == nil || id == "" || len(id) > maxLen {
		return ""
	}
	mac := hmac.New(sha256.New, key[:])
	mac.Write([]byte(id))
	return hex.EncodeToString(mac.Sum(nil))
}
