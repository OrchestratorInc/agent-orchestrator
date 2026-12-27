package agentauth

import (
	"bytes"
	"cmp"
	"context"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"gopkg.in/yaml.v3"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

// removeKeyCopies clears value from the files Continue and Gemini read, when
// that harness's own panel saved it there. Only a copy equal to value goes;
// clearing one that is already gone succeeds, so a removal can be retried.
func (s *Service) removeKeyCopies(ctx context.Context, name, value string) error {
	if value == "" {
		return nil
	}
	for _, harness := range []struct {
		id, files string
		remove    func(context.Context, string, string) error
	}{
		{"continue", "Continue's .env and config.yaml", removeContinueKeyCopies},
		{"gemini", "Gemini's .env", removeGeminiKeyCopy},
	} {
		saved, err := providerkeys.ClaimedBy(s.dataDir, name, harness.id)
		if err != nil {
			return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "AO's provider key store could not be read.")
		}
		if !saved {
			continue
		}
		if err := harness.remove(ctx, name, value); err != nil {
			return apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "The key was not removed, because its copy in "+harness.files+" could not be cleared. Check those files, then try again.")
		}
	}
	return nil
}

func removeContinueKeyCopies(ctx context.Context, name, value string) error {
	if _, written := continueProviders[name]; !written {
		return nil
	}
	dir, err := continueGlobalDir()
	if err != nil {
		return err
	}
	if err := rewriteKeyFile(ctx, filepath.Join(dir, ".env"), func(data []byte) ([]byte, error) {
		return withoutEnvKey(data, name, value), nil
	}); err != nil {
		return err
	}
	// Continue's own first run copies the key it was given into config.yaml.
	return rewriteKeyFile(ctx, filepath.Join(dir, "config.yaml"), func(data []byte) ([]byte, error) {
		return continueConfigWithoutKey(data, name, value)
	})
}

func removeGeminiKeyCopy(ctx context.Context, name, value string) error {
	home, err := geminiConfigHome()
	if err != nil || home == "" {
		return errors.New("Gemini's configuration home is unavailable")
	}
	return rewriteKeyFile(ctx, filepath.Join(home, ".gemini", ".env"), func(data []byte) ([]byte, error) {
		return withoutEnvKey(data, name, value), nil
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

func withoutEnvKey(data []byte, name, value string) []byte {
	var kept []byte
	for _, line := range bytes.SplitAfter(data, []byte("\n")) {
		if _, assigned, _ := strings.Cut(string(line), "="); isContinueKeyLine(string(line), name) && envLineValue(assigned) == value {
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

// continueConfigWithoutKey points each model whose apiKey is value at the
// secret name instead, so the model entry stays and works again with a new
// key. The rest of the file keeps its bytes.
func continueConfigWithoutKey(data []byte, name, value string) ([]byte, error) {
	holders, err := continueKeyHolders(data, value)
	if err != nil {
		if !bytes.Contains(data, []byte(value)) {
			return data, nil
		}
		return nil, err
	}
	unsafe := errors.New("the key is stored in a form that cannot be edited safely")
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
		if !bytes.HasPrefix(line[start:], []byte(value)) {
			return nil, unsafe
		}
		reference := "${{ secrets." + name + " }}"
		if node.Style&(yaml.SingleQuotedStyle|yaml.DoubleQuotedStyle) == 0 {
			reference = `"` + reference + `"`
		}
		lines[node.Line-1] = append(append(bytes.Clone(line[:start]), reference...), line[start+len(value):]...)
	}
	edited := bytes.Join(lines, nil)
	if left, err := continueKeyHolders(edited, value); err != nil || len(left) > 0 {
		return nil, unsafe
	}
	return edited, nil
}

// yamlValuePrefix is what may come before a value's text: an anchor or a tag,
// then an opening quote.
var yamlValuePrefix = regexp.MustCompile(`^(?:[&!]\S*[ \t]+)*["']?`)

// continueKeyHolders returns the places a model's apiKey is value, last first,
// so editing one never moves another.
func continueKeyHolders(data []byte, value string) ([]*yaml.Node, error) {
	var config struct {
		Models []struct {
			APIKey yaml.Node `yaml:"apiKey"`
		} `yaml:"models"`
	}
	if err := yaml.Unmarshal(data, &config); err != nil {
		return nil, err
	}
	var holders []*yaml.Node
	for i := range config.Models {
		node := &config.Models[i].APIKey
		if node.Kind == yaml.AliasNode {
			node = node.Alias
		}
		if node.Kind == yaml.ScalarNode && node.Value == value {
			holders = append(holders, node)
		}
	}
	at := func(a, b *yaml.Node) int { return cmp.Or(b.Line-a.Line, b.Column-a.Column) }
	slices.SortFunc(holders, at)
	return slices.CompactFunc(holders, func(a, b *yaml.Node) bool { return at(a, b) == 0 }), nil
}
