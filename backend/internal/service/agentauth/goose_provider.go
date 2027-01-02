package agentauth

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"

	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// gooseProviders names the provider for each key. Goose's google provider
// reads GOOGLE_API_KEY, not GEMINI_API_KEY.
var gooseProviders = map[string]string{
	"ANTHROPIC_API_KEY":  "anthropic",
	"OPENAI_API_KEY":     "openai",
	"GOOGLE_API_KEY":     "google",
	"OPENROUTER_API_KEY": "openrouter",
	"DEEPSEEK_API_KEY":   "custom_deepseek",
}

// saveGooseProviderUndoable selects the key's provider and model in Goose's
// config.yaml: Goose reads the key from its environment but never picks a
// provider from it. The returned function restores the file as it was, for a
// caller whose later step fails.
func saveGooseProviderUndoable(ctx context.Context, envName, modelID string) (func(), error) {
	provider, ok := gooseProviders[envName]
	if !ok {
		return nil, apierr.Invalid("AGENT_AUTH_METHOD_UNSUPPORTED", "This Goose provider is not supported here.", nil)
	}
	modelID = strings.TrimSpace(modelID)
	if !providerModelID.MatchString(modelID) {
		return nil, apierr.Invalid("AGENT_AUTH_MODEL_INVALID", "Enter a model ID for this Goose provider.", nil)
	}
	dir, err := gooseConfigDir()
	if err != nil {
		return nil, apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "Goose's configuration home is unavailable.")
	}
	path := filepath.Join(dir, "config.yaml")
	info, err := os.Lstat(path)
	if err == nil && !info.Mode().IsRegular() {
		return nil, apierr.Invalid("AGENT_AUTH_STORE_UNSAFE", "Goose's configuration file is not a safe regular file.", nil)
	}
	var original []byte
	existed := err == nil
	if existed {
		original, err = os.ReadFile(path)
	}
	if err != nil && !os.IsNotExist(err) {
		return nil, apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "Goose's configuration file could not be read.")
	}
	want := map[string]any{}
	invalid := apierr.Invalid("AGENT_AUTH_STORE_INVALID", "Goose's configuration file is invalid; repair it before saving a key here.", nil)
	var doc yaml.Node
	if yaml.Unmarshal(original, &doc) != nil || yaml.Unmarshal(original, &want) != nil {
		return nil, invalid
	}
	if want == nil {
		want = map[string]any{}
	}
	onlyComments := doc.Kind == 0
	root, err := mappingRoot(&doc)
	if err != nil {
		return nil, invalid
	}
	type setting struct {
		node       *yaml.Node
		key, value string
	}
	settings := []setting{{root, "GOOSE_PROVIDER", provider}, {root, "GOOSE_MODEL", modelID}}
	want["GOOSE_PROVIDER"], want["GOOSE_MODEL"] = provider, modelID
	// Newer Goose versions keep the choice here, where it beats the two above.
	if yamlMappingValue(root, "active_provider") != nil || yamlMappingValue(root, "providers") != nil {
		entry := yamlChildMapping(yamlChildMapping(root, "providers"), provider)
		if entry == nil {
			return nil, invalid
		}
		setYAMLBool(entry, "enabled", true)
		setYAMLBool(entry, "configured", true)
		wantEntry := childMap(childMap(want, "providers"), provider)
		if wantEntry == nil {
			return nil, invalid
		}
		wantEntry["enabled"], wantEntry["configured"], wantEntry["model"] = true, true, modelID
		want["active_provider"] = provider
		settings = append(settings, setting{root, "active_provider", provider}, setting{entry, "model", modelID})
	}
	for _, change := range settings {
		if err := upsertYAMLMappingString(change.node, change.key, change.value); err != nil {
			return nil, err
		}
	}
	// Until this is set, Goose's terminal opens with a question about sharing
	// usage data, and the first task would answer it with yes.
	if _, chosen := want["GOOSE_TELEMETRY_ENABLED"]; !chosen {
		setYAMLBool(root, "GOOSE_TELEMETRY_ENABLED", false)
		want["GOOSE_TELEMETRY_ENABLED"] = false
	}
	encoded, err := yaml.Marshal(&doc)
	if err != nil {
		return nil, apierr.Unavailable("AGENT_AUTH_STORE_UNAVAILABLE", "Goose's configuration could not be encoded.")
	}
	if onlyComments && len(original) > 0 {
		encoded = append(append(bytes.Clone(original), '\n'), encoded...)
	}
	// An anchor can carry a change into other settings, or be lost with the
	// value that held it.
	var got map[string]any
	if yaml.Unmarshal(encoded, &got) != nil {
		return nil, errYAMLAnchored
	}
	wantText, wantErr := yaml.Marshal(want)
	gotText, gotErr := yaml.Marshal(got)
	if wantErr != nil || gotErr != nil || !bytes.Equal(wantText, gotText) {
		return nil, errYAMLAnchored
	}
	if err := atomicConfigWrite(ctx, dir, path, encoded); err != nil {
		return nil, err
	}
	return func() {
		restoreCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		if !existed {
			_ = os.Remove(path)
			return
		}
		if atomicConfigWrite(restoreCtx, dir, path, original) == nil {
			_ = os.Chmod(path, info.Mode().Perm())
		}
	}, nil
}

// gooseConfigDir is the folder Goose reads config.yaml from.
func gooseConfigDir() (string, error) {
	if root := strings.TrimSpace(os.Getenv("GOOSE_PATH_ROOT")); filepath.IsAbs(root) {
		return filepath.Join(root, "config"), nil
	}
	if runtime.GOOS == "windows" {
		dir, err := os.UserConfigDir()
		return filepath.Join(dir, "Block", "goose", "config"), err
	}
	if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); filepath.IsAbs(xdg) {
		return filepath.Join(xdg, "goose"), nil
	}
	home, err := os.UserHomeDir()
	return filepath.Join(home, ".config", "goose"), err
}

func yamlMappingValue(mapping *yaml.Node, key string) *yaml.Node {
	for i := 0; i+1 < len(mapping.Content); i += 2 {
		if mapping.Content[i].Value == key {
			return mapping.Content[i+1]
		}
	}
	return nil
}

// yamlChildMapping returns the mapping under key, creating it when empty, or
// nil when parent or the existing value is not a mapping.
func yamlChildMapping(parent *yaml.Node, key string) *yaml.Node {
	if parent == nil {
		return nil
	}
	child := yamlMappingValue(parent, key)
	if child != nil && child.Tag == "!!null" {
		*child = yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
	}
	if child == nil {
		child = &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		parent.Content = append(parent.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key}, child)
	}
	if child.Kind != yaml.MappingNode {
		return nil
	}
	return child
}

func setYAMLBool(mapping *yaml.Node, key string, value bool) {
	node := yaml.Node{Kind: yaml.ScalarNode, Tag: "!!bool", Value: strconv.FormatBool(value)}
	existing := yamlMappingValue(mapping, key)
	switch {
	case existing == nil:
		mapping.Content = append(mapping.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key}, &node)
	case existing.Kind == yaml.ScalarNode:
		existing.Tag, existing.Value, existing.Style = node.Tag, node.Value, 0
	default:
		*existing = node
	}
}

// childMap returns the map under key, creating it when empty, or nil when
// parent or the existing value is not a map.
func childMap(parent map[string]any, key string) map[string]any {
	if parent == nil {
		return nil
	}
	if parent[key] == nil {
		parent[key] = map[string]any{}
	}
	child, _ := parent[key].(map[string]any)
	return child
}
