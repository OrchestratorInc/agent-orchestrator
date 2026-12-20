package sessionmanager

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/pricing"
)

const claudeManagedPolicyMaxBytes = 2 << 20

type claudeManagedPolicyDoc struct {
	env              map[string]string
	hasPolicyContent bool
	hasPolicyHelper  bool
	blocksUserPolicy bool
	mergeSources     bool
	unreadable       bool
}

type claudeManagedPolicyResult struct {
	env           map[string]string
	indeterminate bool
}

var claudeManagedSettingsDir = func() string {
	return claudeManagedSettingsDirForOS(runtime.GOOS)
}

var readClaudeOSManagedPolicy = readOSClaudeManagedPolicy

func claudeManagedSettingsDirForOS(goos string) string {
	switch goos {
	case "darwin":
		return "/Library/Application Support/ClaudeCode"
	case "windows":
		return `C:\Program Files\ClaudeCode`
	default:
		return "/etc/claude-code"
	}
}

func resolveClaudeChatBillingRoute(ctx context.Context, launchEnv map[string]string, workspace string) string {
	lookup, ok := effectiveClaudeLaunchEnv(ctx, launchEnv, workspace)
	if !ok {
		return pricing.UnidentifiedBillingRoute
	}
	return pricing.ClaudeRouteFromEnv(lookup)
}

func resolveClaudeManagedPolicy(ctx context.Context, launchEnv map[string]string) claudeManagedPolicyResult {
	if ctx.Err() != nil {
		return claudeManagedPolicyResult{}
	}
	osAdmin, osUser := readClaudeOSManagedPolicy(ctx)
	if ctx.Err() != nil {
		return claudeManagedPolicyResult{}
	}
	if osAdmin.unreadable {
		return claudeManagedPolicyResult{indeterminate: true}
	}
	fileDoc := readClaudeManagedSettingsFiles(ctx)
	if ctx.Err() != nil {
		return claudeManagedPolicyResult{}
	}
	hasAdmin := osAdmin.hasPolicyContent || fileDoc.hasPolicyContent || fileDoc.blocksUserPolicy
	if !hasAdmin {
		if osUser.unreadable || osUser.hasPolicyHelper {
			return claudeManagedPolicyResult{indeterminate: true}
		}
		return claudeManagedPolicyResult{env: osUser.env}
	}
	if osAdmin.hasPolicyContent {
		if osAdmin.hasPolicyHelper {
			return claudeManagedPolicyResult{indeterminate: true}
		}
		if claudeAdminEnvUnionDisabled(launchEnv) && !osAdmin.mergeSources {
			return claudeManagedPolicyResult{env: osAdmin.env}
		}
		if fileDoc.hasPolicyHelper {
			return claudeManagedPolicyResult{indeterminate: true}
		}
		return claudeManagedPolicyResult{env: mergeClaudeAdminEnv(osAdmin.env, fileDoc.env)}
	}
	if fileDoc.hasPolicyHelper {
		return claudeManagedPolicyResult{indeterminate: true}
	}
	return claudeManagedPolicyResult{env: fileDoc.env}
}

func claudeAdminEnvUnionDisabled(launchEnv map[string]string) bool {
	if v, ok := lookupEnvValue(launchEnv, "CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION"); ok {
		return claudeEnvFlagEnabled(v)
	}
	return claudeEnvFlagEnabled(os.Getenv("CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION"))
}

func readClaudeManagedSettingsEnv(ctx context.Context) map[string]string {
	return readClaudeManagedSettingsFiles(ctx).env
}

func readClaudeManagedSettingsFiles(ctx context.Context) claudeManagedPolicyDoc {
	if ctx.Err() != nil {
		return claudeManagedPolicyDoc{}
	}
	dir := strings.TrimSpace(claudeManagedSettingsDir())
	if dir == "" {
		return claudeManagedPolicyDoc{}
	}
	var merged claudeManagedPolicyDoc
	paths := []string{filepath.Join(dir, "managed-settings.json")}
	dropInDir := filepath.Join(dir, "managed-settings.d")
	if info, err := os.Stat(dropInDir); err == nil && info.IsDir() {
		entries, readErr := os.ReadDir(dropInDir)
		if readErr != nil {
			if !errors.Is(readErr, os.ErrNotExist) && !errors.Is(readErr, syscall.ENOTDIR) {
				merged.blocksUserPolicy = true
			}
		} else {
			for _, entry := range entries {
				if ctx.Err() != nil {
					return claudeManagedPolicyDoc{}
				}
				name := entry.Name()
				if strings.HasPrefix(name, ".") || !strings.HasSuffix(name, ".json") || entry.IsDir() {
					continue
				}
				paths = append(paths, filepath.Join(dropInDir, name))
			}
		}
	} else if err != nil && !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR) {
		merged.blocksUserPolicy = true
	}
	for _, path := range paths {
		if ctx.Err() != nil {
			return claudeManagedPolicyDoc{}
		}
		doc, present := readClaudeManagedPolicyFile(ctx, path)
		if !present {
			continue
		}
		if doc.unreadable {
			merged.blocksUserPolicy = true
			continue
		}
		if doc.hasPolicyContent {
			merged.hasPolicyContent = true
			merged.blocksUserPolicy = true
		}
		if doc.hasPolicyHelper {
			merged.hasPolicyHelper = true
		}
		if len(doc.env) == 0 {
			continue
		}
		if merged.env == nil {
			merged.env = make(map[string]string, len(doc.env))
		}
		for k, v := range doc.env {
			if envKeysCaseInsensitive {
				for existing := range merged.env {
					if strings.EqualFold(existing, k) {
						delete(merged.env, existing)
					}
				}
			}
			merged.env[k] = v
		}
	}
	return merged
}

func readClaudeManagedPolicyFile(ctx context.Context, path string) (claudeManagedPolicyDoc, bool) {
	if ctx.Err() != nil {
		return claudeManagedPolicyDoc{}, false
	}
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
			return claudeManagedPolicyDoc{}, false
		}
		return claudeManagedPolicyDoc{unreadable: true}, true
	}
	defer func() { _ = file.Close() }()
	if info, err := file.Stat(); err != nil || !info.Mode().IsRegular() {
		return claudeManagedPolicyDoc{}, false
	}
	raw, err := io.ReadAll(io.LimitReader(file, claudeManagedPolicyMaxBytes+1))
	if ctx.Err() != nil {
		return claudeManagedPolicyDoc{}, false
	}
	if err != nil || len(raw) > claudeManagedPolicyMaxBytes {
		return claudeManagedPolicyDoc{unreadable: true}, true
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return claudeManagedPolicyDoc{}, true
	}
	return parseClaudeManagedPolicyJSON(raw, false), true
}

func parseClaudeManagedPolicyJSON(raw []byte, isPlist bool) claudeManagedPolicyDoc {
	var top map[string]json.RawMessage
	if err := json.Unmarshal(raw, &top); err != nil || top == nil {
		return claudeManagedPolicyDoc{unreadable: true}
	}
	docMap := top
	if isPlist {
		if rawSettings, ok := top["Settings"]; ok {
			rest := make(map[string]json.RawMessage, len(top)-1)
			for k, v := range top {
				if k != "Settings" {
					rest[k] = v
				}
			}
			trimmed := bytes.TrimSpace(rawSettings)
			switch {
			case len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")):
				docMap = rest
			case trimmed[0] == '"':
				var nested string
				if err := json.Unmarshal(trimmed, &nested); err != nil {
					return claudeManagedPolicyDoc{unreadable: true}
				}
				if strings.TrimSpace(nested) == "" {
					docMap = rest
				} else {
					var base map[string]json.RawMessage
					if err := json.Unmarshal([]byte(nested), &base); err != nil || base == nil {
						return claudeManagedPolicyDoc{unreadable: true}
					}
					maps.Copy(base, rest)
					docMap = base
				}
			case trimmed[0] == '{':
				var base map[string]json.RawMessage
				if err := json.Unmarshal(trimmed, &base); err != nil || base == nil {
					return claudeManagedPolicyDoc{unreadable: true}
				}
				maps.Copy(base, rest)
				docMap = base
			default:
				return claudeManagedPolicyDoc{unreadable: true}
			}
		}
	}
	var doc claudeManagedPolicyDoc
	if rawBehavior, ok := docMap["managedSourcesBehavior"]; ok {
		var behavior string
		if json.Unmarshal(rawBehavior, &behavior) == nil && behavior == "merge" {
			doc.mergeSources = true
		}
	}
	if rawHelper, ok := docMap["policyHelper"]; ok && hasClaudePolicyHelper(rawHelper) {
		doc.hasPolicyHelper = true
	}
	for k, rawVal := range docMap {
		if k == "managedSourcesBehavior" || k == "wslInheritsWindowsSettings" || k == "$schema" {
			continue
		}
		if trimmed := bytes.TrimSpace(rawVal); len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			doc.hasPolicyContent = true
			break
		}
	}
	if rawEnv, ok := docMap["env"]; ok {
		if trimmed := bytes.TrimSpace(rawEnv); len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			env, valid := parseClaudeEnvMap(trimmed, true)
			if !valid {
				return claudeManagedPolicyDoc{unreadable: true}
			}
			doc.env = env
		}
	}
	return doc
}

func parseClaudeEnvMap(raw json.RawMessage, managedPolicy bool) (map[string]string, bool) {
	var rawMap map[string]json.RawMessage
	if err := json.Unmarshal(raw, &rawMap); err != nil || rawMap == nil {
		return nil, false
	}
	if len(rawMap) == 0 {
		return nil, true
	}
	out := make(map[string]string, len(rawMap))
	for k, rawVal := range rawMap {
		value, ok := parseClaudeEnvJSONValue(rawVal)
		if !ok {
			continue
		}
		if managedPolicy {
			if strings.EqualFold(k, "CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION") {
				continue
			}
			if (strings.EqualFold(k, "CLAUDE_CONFIG_DIR") ||
				strings.EqualFold(k, "CLAUDE_SECURESTORAGE_CONFIG_DIR") ||
				strings.EqualFold(k, "ANTHROPIC_CONFIG_DIR")) && strings.TrimSpace(value) == "" {
				continue
			}
		}
		out[k] = value
	}
	if len(out) == 0 {
		return nil, true
	}
	return out, true
}

func parseClaudeEnvJSONValue(raw json.RawMessage) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "", false
	}
	switch trimmed[0] {
	case '"':
		var value string
		if json.Unmarshal(trimmed, &value) == nil {
			return value, true
		}
	case 't', 'f':
		var value bool
		if json.Unmarshal(trimmed, &value) == nil {
			return strconv.FormatBool(value), true
		}
	case '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9':
		var value json.Number
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.UseNumber()
		if dec.Decode(&value) == nil {
			return value.String(), true
		}
	}
	return "", false
}

func mergeClaudeAdminEnv(higher, lower map[string]string) map[string]string {
	if len(higher) == 0 && len(lower) == 0 {
		return nil
	}
	out := make(map[string]string, len(higher)+len(lower))
	seen := make(map[string]string, len(higher)+len(lower))
	for k, v := range higher {
		upper := strings.ToUpper(k)
		out[k] = v
		seen[upper] = v
	}
	for k, v := range lower {
		upper := strings.ToUpper(k)
		if prev, ok := seen[upper]; ok {
			if _, exact := out[k]; !exact {
				out[k] = prev
			}
			continue
		}
		out[k] = v
		seen[upper] = v
	}
	return out
}

func hasClaudePolicyHelper(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false
	}
	switch trimmed[0] {
	case '"':
		var value string
		if json.Unmarshal(trimmed, &value) == nil {
			return strings.TrimSpace(value) != ""
		}
		return true
	case '{':
		var obj map[string]json.RawMessage
		if json.Unmarshal(trimmed, &obj) != nil {
			return true
		}
		if len(obj) == 0 {
			return false
		}
		if rawPath, ok := obj["path"]; ok {
			var path string
			if json.Unmarshal(rawPath, &path) == nil {
				return strings.TrimSpace(path) != ""
			}
			p := bytes.TrimSpace(rawPath)
			return len(p) > 0 && !bytes.Equal(p, []byte("null"))
		}
		for _, v := range obj {
			if vt := bytes.TrimSpace(v); len(vt) > 0 && !bytes.Equal(vt, []byte("null")) {
				return true
			}
		}
		return false
	default:
		return true
	}
}

func claudeEnvFlagEnabled(value string) bool {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}
