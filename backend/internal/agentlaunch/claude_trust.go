package agentlaunch

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

func ClaudeSettingsDigest(ctx context.Context, id, path string, cfg domain.ProjectConfig) string {
	return settingsDigest(ctx, id, path, cfg, false)
}

func ProjectTrustDigest(ctx context.Context, id, path string, cfg domain.ProjectConfig) string {
	return settingsDigest(ctx, id, path, cfg, true)
}

func settingsDigest(ctx context.Context, id, path string, cfg domain.ProjectConfig, native bool) string {
	scope := domain.ScriptTrustDigest(id, path, cfg)
	if scope == "" || !filepath.IsAbs(path) {
		return ""
	}
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return ""
	}
	root, err := os.OpenRoot(resolved)
	if err != nil {
		return ""
	}
	defer root.Close()
	scopeName := "claude-worker-chat-v1"
	dirs := []string{".claude"}
	files := []string{".claude/settings.json", ".claude/settings.local.json", ".mcp.json"}
	if native {
		scopeName = "native-project-v1"
		dirs = append(dirs, ".codex")
		files = append(files, ".codex/config.toml", ".codex/hooks.json")
	}
	for _, name := range dirs {
		dir, err := root.Lstat(name)
		if err == nil && !dir.IsDir() || err != nil && !errors.Is(err, os.ErrNotExist) {
			return ""
		}
	}
	hash := sha256.New()
	fmt.Fprintf(hash, "%s\x00%s\x00%s\x00", scopeName, scope, resolved)
	const maxSettingsSize = 2 << 20
	for _, name := range files {
		if ctx.Err() != nil {
			return ""
		}
		info, err := root.Lstat(name)
		if errors.Is(err, os.ErrNotExist) {
			fmt.Fprintf(hash, "%s:absent\x00", name)
			continue
		}
		if err != nil || !info.Mode().IsRegular() || info.Size() > maxSettingsSize {
			return ""
		}
		file, err := root.Open(name)
		if err != nil {
			return ""
		}
		fmt.Fprintf(hash, "%s:%d\x00", name, info.Size())
		n, err := io.Copy(hash, io.LimitReader(file, maxSettingsSize+1))
		file.Close()
		if err != nil || n != info.Size() {
			return ""
		}
	}
	return hex.EncodeToString(hash.Sum(nil))
}
