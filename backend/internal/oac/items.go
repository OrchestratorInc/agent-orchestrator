package oac

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"unicode"
)

var templateRE = regexp.MustCompile(`\{\{\s*([^{}]*?)\s*\}\}`)

// templateTokens lists the placeholders a text uses, as written.
func templateTokens(text string) []string {
	matches := templateRE.FindAllStringSubmatch(text, -1)
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		out = append(out, "{{"+m[1]+"}}")
	}
	return out
}

func unknownTemplateTokens(text string) []string {
	var out []string
	for _, m := range templateRE.FindAllStringSubmatch(text, -1) {
		if m[1] != "item" && m[1] != "item.name" {
			out = append(out, "{{"+m[1]+"}}")
		}
	}
	return out
}

// ItemName is {{item.name}}: the item's last path segment.
func ItemName(item string) string {
	trimmed := strings.TrimRight(item, "/")
	if trimmed == "" {
		return item
	}
	return path.Base(trimmed)
}

// Expand fills a recipe task for one item. Only {{item}} and {{item.name}}
// are replaced; there is no shell or environment expansion, so nothing secret
// can enter a prompt from the file.
func Expand(task, item string) string {
	return templateRE.ReplaceAllStringFunc(task, func(token string) string {
		switch templateRE.FindStringSubmatch(token)[1] {
		case "item":
			return item
		case "item.name":
			return ItemName(item)
		}
		return token
	})
}

// ErrNeedItems means a recipe's glob cannot be read here, so the caller must
// list the items.
var ErrNeedItems = errors.New("this recipe's for_each is a glob, and the repository is not checked out here")

// Items expands a recipe's for_each. A list is used as written. A glob
// matches against root, the local checkout of the recipe's project; an empty
// root returns ErrNeedItems. Matches are paths relative to root with forward
// slashes, sorted, never inside .git.
func Items(r *Recipe, root string) ([]string, error) {
	if r.ItemsGlob == "" {
		return append([]string(nil), r.ItemsList...), nil
	}
	if root == "" {
		return nil, ErrNeedItems
	}
	matches, err := filepath.Glob(filepath.Join(root, filepath.FromSlash(r.ItemsGlob)))
	if err != nil {
		return nil, fmt.Errorf("glob %q: %w", r.ItemsGlob, err)
	}
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		rel, err := filepath.Rel(root, m)
		if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
			continue
		}
		rel = filepath.ToSlash(rel)
		if rel == ".git" || strings.HasPrefix(rel, ".git/") {
			continue
		}
		out = append(out, rel)
	}
	sort.Strings(out)
	if len(out) == 0 {
		return nil, fmt.Errorf("glob %q matches nothing in %s", r.ItemsGlob, root)
	}
	if len(out) > MaxItems {
		return nil, fmt.Errorf("glob %q matches %d items; a run takes at most %d", r.ItemsGlob, len(out), MaxItems)
	}
	return out, nil
}

// RunItem is one item of a run with its expanded prompt.
type RunItem struct {
	Key    string `json:"key"`
	Prompt string `json:"prompt"`
}

// BuildItems pairs each item with its task, refusing duplicates and keys or
// prompts over the cloud's limits.
func BuildItems(r *Recipe, items []string) ([]RunItem, error) {
	if len(items) == 0 {
		return nil, errors.New("the recipe has no items")
	}
	if len(items) > MaxItems {
		return nil, fmt.Errorf("%d items; a run takes at most %d", len(items), MaxItems)
	}
	seen := map[string]bool{}
	out := make([]RunItem, 0, len(items))
	for _, item := range items {
		item = strings.TrimSpace(item)
		switch {
		case item == "":
			return nil, errors.New("an item is empty")
		case len([]rune(item)) > MaxItemKeyLen:
			return nil, fmt.Errorf("item %q is longer than %d characters", item, MaxItemKeyLen)
		case seen[item]:
			return nil, fmt.Errorf("item %q is listed twice", item)
		}
		seen[item] = true
		prompt := Expand(r.Task, item)
		if len([]rune(prompt)) > MaxPromptLen {
			return nil, fmt.Errorf("the task for %q is longer than %d characters", item, MaxPromptLen)
		}
		out = append(out, RunItem{Key: item, Prompt: prompt})
	}
	return out, nil
}

// FileHash is the sha256 of the file's bytes, hex, which a run records.
func FileHash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

var (
	scpRemoteRE = regexp.MustCompile(`^[A-Za-z0-9_.-]+@([A-Za-z0-9.-]+):(.+)$`)
	repoPathRE  = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
)

// NormalizeRepo turns a GitHub remote or repository reference (https, ssh,
// git@host:owner/name, github.com/owner/name, with or without .git) into
// github.com/owner/name. Other hosts are not AO Cloud repositories.
func NormalizeRepo(s string) (string, bool) {
	s = strings.TrimSpace(s)
	var host, rest string
	switch {
	case scpRemoteRE.MatchString(s):
		m := scpRemoteRE.FindStringSubmatch(s)
		host, rest = m[1], m[2]
	case strings.Contains(s, "://"):
		_, after, _ := strings.Cut(s, "://")
		if at := strings.Index(after, "@"); at >= 0 && at < strings.Index(after+"/", "/") {
			after = after[at+1:]
		}
		host, rest, _ = strings.Cut(after, "/")
	default:
		host, rest, _ = strings.Cut(s, "/")
	}
	host = strings.ToLower(strings.TrimSuffix(host, ":443"))
	rest = strings.TrimSuffix(strings.TrimSuffix(strings.Trim(rest, "/"), ".git"), "/")
	if host != "github.com" || !repoPathRE.MatchString(rest) {
		return "", false
	}
	return "github.com/" + rest, true
}

// ManagedByID is the marker `ao up` writes on what it manages: the file's
// repository and its path in it, such as github.com/acme/api/orchestrator.yaml.
// A file outside a GitHub checkout is named by a hash of its absolute path.
func ManagedByID(repo, relPath, absPath string) string {
	rel := strings.TrimPrefix(filepath.ToSlash(relPath), "./")
	if repo != "" && rel != "" && !strings.HasPrefix(rel, "../") {
		id := repo + "/" + escapeMarker(rel)
		if len(id) <= 300 {
			return id
		}
	}
	sum := sha256.Sum256([]byte(filepath.ToSlash(absPath)))
	return "local/" + hex.EncodeToString(sum[:])[:16] + "/" + path.Base(filepath.ToSlash(absPath))
}

// escapeMarker percent-escapes whitespace and control characters, which AO
// Cloud refuses in managedBy, keeping every other character as it is.
func escapeMarker(s string) string {
	var b strings.Builder
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			b.WriteString(url.PathEscape(string(r)))
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// Discover finds the orchestrator file: the first of FileNames in dir or a
// parent, stopping at the repository root (the directory with .git), the way
// docker compose finds its file. It returns "" when there is none.
func Discover(dir string) string {
	dir = filepath.Clean(dir)
	for {
		for _, name := range FileNames {
			candidate := filepath.Join(dir, name)
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
				return candidate
			}
		}
		if _, err := os.Stat(filepath.Join(dir, ".git")); err == nil {
			return ""
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return ""
		}
		dir = parent
	}
}
