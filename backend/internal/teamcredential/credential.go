// Package teamcredential binds local team requests to a Principal or agent session.
package teamcredential

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const (
	Header     = "X-AO-Team-Credential"
	AgentEnv   = "AO_TEAM_SESSION_CREDENTIAL"
	RequireEnv = "AO_TEAM_REQUIRE_CREDENTIALS"
	fileName   = "team-principal.key"
)

type Credentials struct {
	key []byte
}

// LoadOrCreate is called by the daemon after it owns the data directory.
func LoadOrCreate(dataDir string) (*Credentials, error) {
	path := filepath.Join(dataDir, fileName)
	if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
		key := make([]byte, sha256.Size)
		if _, err := rand.Read(key); err != nil {
			return nil, err
		}
		file, err := os.CreateTemp(dataDir, ".team-principal-*")
		if err != nil {
			return nil, err
		}
		defer os.Remove(file.Name())
		_, writeErr := file.WriteString(hex.EncodeToString(key))
		if err := errors.Join(writeErr, file.Close()); err != nil {
			return nil, err
		}
		if err := os.Rename(file.Name(), path); err != nil {
			return nil, err
		}
	} else if err != nil {
		return nil, err
	}
	token, err := ReadPrincipal(dataDir)
	if err != nil {
		return nil, err
	}
	key, _ := hex.DecodeString(token) // ReadPrincipal validated the encoding.
	return &Credentials{key: key}, nil
}

func ReadPrincipal(dataDir string) (string, error) {
	data, err := os.ReadFile(filepath.Join(dataDir, fileName))
	if err != nil {
		return "", err
	}
	token := strings.TrimSpace(string(data))
	key, err := hex.DecodeString(token)
	if err != nil || len(key) != sha256.Size || hex.EncodeToString(key) != token {
		return "", fmt.Errorf("invalid team Principal credential in %s", fileName)
	}
	return token, nil
}

func (c *Credentials) Session(sessionID string) string {
	mac := hmac.New(sha256.New, c.key)
	_, _ = mac.Write([]byte("ao-team-session:" + sessionID))
	return hex.EncodeToString(mac.Sum(nil))
}

func (c *Credentials) Valid(sessionID, token string) bool {
	if sessionID == "" {
		return hmac.Equal([]byte(token), []byte(hex.EncodeToString(c.key)))
	}
	return hmac.Equal([]byte(token), []byte(c.Session(sessionID)))
}
