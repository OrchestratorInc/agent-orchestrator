package domain

import (
	"crypto/sha256"
	"encoding/hex"
	"maps"
	"slices"
	"strconv"
	"strings"
)

func ScriptTrustDigest(id, path string, c ProjectConfig) string {
	if id == "" || path == "" {
		return ""
	}
	data := []string{id, path}
	add := func(key string, values []string) {
		data = append(data, key, strconv.Itoa(len(values)))
		data = append(data, values...)
	}
	add("postCreate", c.PostCreate)
	add("preRemove", c.PreRemove)
	add("symlinks", c.Symlinks)
	data = append(data, "env", strconv.Itoa(len(c.Env)))
	for _, key := range slices.Sorted(maps.Keys(c.Env)) {
		data = append(data, key, c.Env[key])
	}
	for _, v := range data {
		if strings.ContainsRune(v, 0) {
			return ""
		}
	}
	digest := sha256.Sum256([]byte(strings.Join(data, "\x00")))
	return hex.EncodeToString(digest[:])
}

func (c ProjectConfig) ScriptsTrusted(id, path string) bool {
	return c.ScriptTrust != "" && c.ScriptTrust == ScriptTrustDigest(id, path, c)
}

func (s WorkspaceRepoSetup) Trusted(id, path string) bool {
	return (ProjectConfig{ScriptTrust: s.ScriptTrust, Env: s.Env, PostCreate: s.PostCreate, PreRemove: s.PreRemove, Symlinks: s.Symlinks}).ScriptsTrusted(id, path)
}

func (s BotRepoSetup) Trusted(id, path string) bool {
	return WorkspaceRepoSetup(s).Trusted(id, path)
}
