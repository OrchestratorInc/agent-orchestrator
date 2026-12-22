package sessionmanager

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func sensitivePath(path string) bool {
	parts := strings.Split(strings.ToLower(filepath.ToSlash(path)), "/")
	for _, part := range parts {
		switch part {
		case ".codex", ".claude", ".gemini", ".opencode", ".ao", ".github", ".config", ".docker", ".azure", ".gcloud", ".gnupg", ".ssh", ".aws", ".kube", ".m2", ".git":
			return true
		}
	}
	base := parts[len(parts)-1]
	switch base {
	case "auth.json", "auth.yaml", "tokens.json", "credentials", "credentials.yml", "credentials.yaml", "settings.xml", ".env", ".npmrc", ".netrc", ".git-credentials", ".pypirc", "credentials.json", "kubeconfig",
		"id_rsa", "id_dsa", "id_ed25519", "id_ecdsa", "production.json", "production.yml", "production.yaml", "production.toml":
		return true
	}
	switch strings.ToLower(filepath.Ext(base)) {
	case ".key", ".p12", ".pfx", ".pem", ".jks":
		return true
	case ".example", ".sample", ".template", ".dist":
		return false
	}
	return strings.Contains(base, "production") || strings.Contains(base, "credential") || strings.Contains(base, "secret") || strings.Contains(base, "token") || strings.HasPrefix(base, ".env.") || strings.HasSuffix(strings.ToLower(path), ".config/gh/hosts.yml")
}

func validateResource(root, rel string) error {
	if sensitivePath(rel) {
		return errors.New("private or executable configuration cannot be transferred automatically")
	}
	path := root
	for _, part := range strings.Split(filepath.ToSlash(rel), "/") {
		if part == "" || part == "." || part == ".." {
			return errors.New("invalid resource path")
		}
		path = filepath.Join(path, part)
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.New("automatic transfer through symlinks is disabled")
		}
	}
	return nil
}
