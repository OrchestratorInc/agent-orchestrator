package agentauth

import (
	"bytes"
	"cmp"
	"context"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"gopkg.in/yaml.v3"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

// noteKeyCopy records a key that agentID's panel is about to write into that
// harness's own files. The caller holds keyFilesMu and calls the returned
// function when the save failed: it withdraws a new record unless the
// harness's .env changed after all.
func (s *Service) noteKeyCopy(ctx context.Context, agentID, method, secret string) (func(), error) {
	keep := func() {}
	name, ok := environmentMethod(agentID, method)
	if agentID == "gemini" && method == "gemini_api_key" {
		name, ok = geminiEnvKey, true
	}
	secret = strings.TrimSpace(secret)
	if _, written := continueProviders[name]; !ok || !written || secret == "" || strings.TrimSpace(s.dataDir) == "" {
		return keep, nil
	}
	path, err := keyCopyEnvFile(agentID)
	if err != nil {
		return keep, err
	}
	before, beforeErr := readContinueFile(path)
	added, err := providerkeys.NoteCopy(ctx, s.dataDir, name, agentID, secret)
	if err != nil {
		return keep, apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "AO's provider key store could not be updated.")
	}
	if !added {
		return keep, nil
	}
	return func() {
		after, afterErr := readContinueFile(path)
		if !bytes.Equal(before, after) || (beforeErr == nil) != (afterErr == nil) {
			return
		}
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		_ = providerkeys.ForgetCopy(cleanupCtx, s.dataDir, name, agentID, secret)
	}, nil
}

// keyCopyEnvFile is the file Continue's or Gemini's panel saves a key in.
func keyCopyEnvFile(agentID string) (string, error) {
	if agentID == "continue" {
		dir, err := continueGlobalDir()
		return filepath.Join(dir, ".env"), err
	}
	home, err := geminiConfigHome()
	if err != nil || home == "" {
		return "", apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "Gemini's configuration home is unavailable.")
	}
	return filepath.Join(home, ".gemini", ".env"), nil
}

// removeKeyCopies clears the copies of name that a harness's own panel saved
// in the files Continue and Gemini read: every value noted when it was
// written, or value itself when that harness claims it and has no notes, for
// keys saved before AO took them. Any other value stays. Clearing a copy that
// is already gone succeeds, so a removal can be retried.
func (s *Service) removeKeyCopies(ctx context.Context, name, value string) error {
	for _, harness := range []struct {
		id, files string
		remove    func(context.Context, string, func(string) bool) error
	}{
		{"continue", "Continue's .env and config.yaml", removeContinueKeyCopies},
		{"gemini", "Gemini's .env", removeGeminiKeyCopy},
	} {
		noted, err := providerkeys.NotedCopies(s.dataDir, name, harness.id)
		if err != nil {
			return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "AO's provider key store could not be read.")
		}
		claimed, err := providerkeys.ClaimedBy(s.dataDir, name, harness.id)
		if err != nil {
			return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "AO's provider key store could not be read.")
		}
		if noted == nil && !claimed {
			continue
		}
		ours := func(found string) bool {
			if noted != nil {
				return noted(found)
			}
			return found != "" && found == value
		}
		if err := harness.remove(ctx, name, ours); err != nil {
			return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "The key was not removed, because its copy in "+harness.files+" could not be cleared. Check those files, then try again.")
		}
	}
	return nil
}

func removeContinueKeyCopies(ctx context.Context, name string, ours func(string) bool) error {
	if _, written := continueProviders[name]; !written {
		return nil
	}
	path, err := keyCopyEnvFile("continue")
	if err != nil {
		return err
	}
	// Continue's own first run copies the key it was given into config.yaml.
	// That edit can be refused, so it comes before anything else changes.
	if err := rewriteKeyFile(ctx, filepath.Join(filepath.Dir(path), "config.yaml"), func(data []byte) ([]byte, error) {
		return continueConfigWithoutKey(data, name, ours)
	}); err != nil {
		return err
	}
	return rewriteKeyFile(ctx, path, func(data []byte) ([]byte, error) {
		return withoutEnvKey(data, name, ours), nil
	})
}

func removeGeminiKeyCopy(ctx context.Context, name string, ours func(string) bool) error {
	path, err := keyCopyEnvFile("gemini")
	if err != nil {
		return err
	}
	return rewriteKeyFile(ctx, path, func(data []byte) ([]byte, error) {
		return withoutEnvKey(data, name, ours), nil
	})
}

// rewriteKeyFile applies edit to a file and keeps the file's permissions.
func rewriteKeyFile(ctx context.Context, path string, edit func([]byte) ([]byte, error)) error {
	data, err := readContinueFile(path)
	if err != nil || len(data) == 0 {
		return err
	}
	edited, err := edit(data)
	if err != nil || bytes.Equal(edited, data) {
		return err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if err := atomicConfigWrite(ctx, filepath.Dir(path), path, edited); err != nil {
		return err
	}
	return os.Chmod(path, info.Mode().Perm())
}

func withoutEnvKey(data []byte, name string, ours func(string) bool) []byte {
	var kept []byte
	for _, line := range bytes.SplitAfter(data, []byte("\n")) {
		if _, assigned, _ := strings.Cut(string(line), "="); isContinueKeyLine(string(line), name) && ours(envLineValue(assigned)) {
			continue
		}
		kept = append(kept, line...)
	}
	return kept
}

func envLineValue(assigned string) string {
	assigned = strings.TrimSpace(assigned)
	if assigned != "" && strings.ContainsRune("\"'`", rune(assigned[0])) {
		if quoted, _, ok := strings.Cut(assigned[1:], assigned[:1]); ok {
			return quoted
		}
	}
	if end := strings.IndexAny(assigned, " \t#"); end >= 0 {
		return assigned[:end]
	}
	return assigned
}

// continueConfigWithoutKey points each model whose key is ours at the
// secret name instead, so the model entry stays and works again with a new
// key. The rest of the file keeps its bytes.
func continueConfigWithoutKey(data []byte, name string, ours func(string) bool) ([]byte, error) {
	holders, err := continueKeyHolders(data, ours)
	if err != nil {
		if !slices.ContainsFunc(strings.FieldsFunc(string(data), betweenYAMLValues), ours) {
			return data, nil
		}
		return nil, err
	}
	unsafe := errors.New("the key is stored in a form that cannot be edited safely")
	secret := "${{ secrets." + name + " }}"
	lines := bytes.SplitAfter(data, []byte("\n"))
	for _, node := range holders {
		if node.Line > len(lines) {
			return nil, unsafe
		}
		line := lines[node.Line-1]
		start := 0
		for range node.Column - 1 {
			_, size := utf8.DecodeRune(line[start:])
			start += size
		}
		start += len(yamlValuePrefix.Find(line[start:]))
		if !bytes.HasPrefix(line[start:], []byte(node.Value)) {
			return nil, unsafe
		}
		reference := secret
		if node.Style&(yaml.SingleQuotedStyle|yaml.DoubleQuotedStyle) == 0 {
			reference = `"` + reference + `"`
		}
		lines[node.Line-1] = append(append(bytes.Clone(line[:start]), reference...), line[start+len(node.Value):]...)
	}
	edited := bytes.Join(lines, nil)
	var before, after any
	if yaml.Unmarshal(data, &before) != nil || yaml.Unmarshal(edited, &after) != nil {
		return nil, unsafe
	}
	keyOrSecret := func(value string) bool { return value == secret || ours(value) }
	hideAPIKeys(before, keyOrSecret)
	hideAPIKeys(after, keyOrSecret)
	beforeText, beforeErr := yaml.Marshal(before)
	afterText, afterErr := yaml.Marshal(after)
	if beforeErr != nil || afterErr != nil || !bytes.Equal(beforeText, afterText) {
		return nil, unsafe
	}
	if left, err := continueKeyHolders(edited, ours); err != nil || len(left) > 0 {
		return nil, unsafe
	}
	return edited, nil
}

// hideAPIKeys blanks each apiKey and "with" input that matches, so that two
// configs which differ only in those compare equal.
func hideAPIKeys(value any, matches func(string) bool) {
	switch value := value.(type) {
	case map[string]any:
		for key, child := range value {
			if text, ok := child.(string); ok && key == "apiKey" && matches(text) {
				value[key] = ""
			}
			if inputs, ok := child.(map[string]any); ok && key == "with" {
				for name, input := range inputs {
					if text, ok := input.(string); ok && matches(text) {
						inputs[name] = ""
					}
				}
			}
			hideAPIKeys(child, matches)
		}
	case []any:
		for _, child := range value {
			hideAPIKeys(child, matches)
		}
	}
}

// yamlValuePrefix is what may come before a value's text: an anchor or a tag,
// then an opening quote.
var yamlValuePrefix = regexp.MustCompile(`^(?:[&!]\S*[ \t]+)*["']?`)

func betweenYAMLValues(r rune) bool { return unicode.IsSpace(r) || strings.ContainsRune(`"',[]{}`, r) }

// continueKeyHolders returns the places a model's key is ours, last first, so
// editing one never moves another. Continue before 1.5.47 copies it into the
// model's "with" inputs instead of apiKey.
func continueKeyHolders(data []byte, ours func(string) bool) ([]*yaml.Node, error) {
	var config struct {
		Models []struct {
			APIKey yaml.Node            `yaml:"apiKey"`
			With   map[string]yaml.Node `yaml:"with"`
		} `yaml:"models"`
	}
	if err := yaml.Unmarshal(data, &config); err != nil {
		return nil, err
	}
	var holders []*yaml.Node
	for _, model := range config.Models {
		for _, node := range append(slices.Collect(maps.Values(model.With)), model.APIKey) {
			holder := &node
			if node.Kind == yaml.AliasNode {
				holder = node.Alias
			}
			if holder.Kind == yaml.ScalarNode && ours(holder.Value) {
				holders = append(holders, holder)
			}
		}
	}
	at := func(a, b *yaml.Node) int { return cmp.Or(b.Line-a.Line, b.Column-a.Column) }
	slices.SortFunc(holders, at)
	return slices.CompactFunc(holders, func(a, b *yaml.Node) bool { return at(a, b) == 0 }), nil
}
