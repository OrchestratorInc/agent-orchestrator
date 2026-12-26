package modelcatalog

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// openCodeLayer is one OpenCode config source that may set the root model.
// certain is false when AO cannot know whether the layer applies to the
// session it will launch; if such a layer is the one that wins, the default is
// left unresolved rather than guessed. unknown marks a layer whose contents AO
// cannot see at all: any model below it may be overridden at launch.
type openCodeLayer struct {
	model   string
	certain bool
	unknown bool
}

// openCodeManagedConfigDirs lists the system directories OpenCode reads
// managed (administrator) config from. Managed config outranks every user
// layer. A package variable so tests can point it at a temp dir.
var openCodeManagedConfigDirs = func() []string {
	switch runtime.GOOS {
	case "darwin":
		return []string{"/Library/Application Support/opencode"}
	case "windows":
		if programData := strings.TrimSpace(os.Getenv("ProgramData")); programData != "" {
			return []string{filepath.Join(programData, "opencode")}
		}
		return nil
	default:
		return []string{"/etc/opencode"}
	}
}

// resolveOpenCodeModel returns the root model OpenCode will run for a session
// launched from an AO worktree of workingDir's repository, or "" when that
// cannot be determined.
//
// Both majors layer config lowest to highest as: global, OPENCODE_CONFIG,
// project opencode.json(c) from the outermost directory inward, then
// .opencode/opencode.json(c) the same way, then OPENCODE_CONFIG_CONTENT and
// managed config. v1 stops the project search at the git root; v2 continues
// to the filesystem root.
//
// Only layers that are the same for every launched session are trusted:
//   - project files inside the repository are never read, because the launch
//     worktree's content is chosen per session (see repoMayHoldConfig); if the
//     repository may hold one, or there is no git root to bound the search,
//     the project layers are unknown;
//   - v2 also reads the launch worktree's ancestors above its git root (for
//     example <AO_DATA_DIR>/opencode.json), which discovery cannot see, so for
//     v2 the project layers are always unknown;
//   - the user's OPENCODE_CONFIG is replaced by AO's own file at TUI launch
//     but kept for ACP sessions, and OPENCODE_CONFIG_DIR's contents are not
//     modeled, so both are uncertain.
//
// Remote (organization) config is the lowest layer and is not visible here; it
// can only matter when no visible layer sets a model, which already resolves
// to "".
//
// https://dev.opencode.ai/docs/config/ (v1), https://opencode.ai/v2/docs/config (v2)
func resolveOpenCodeModel(major int, home, workingDir string, env map[string]string) string {
	var layers []openCodeLayer
	if configHome := xdgDir(home, env, "XDG_CONFIG_HOME", ".config"); configHome != "" {
		layers = append(layers, openCodeDirLayer(filepath.Join(configHome, "opencode"), true, "config.json", "opencode.json", "opencode.jsonc"))
	}
	if custom := envValue(env, "OPENCODE_CONFIG"); custom != "" {
		layers = append(layers, openCodeFileLayer(custom, false))
	}
	if openCodeProjectConfigUnknown(major, workingDir) {
		layers = append(layers, openCodeLayer{unknown: true})
	}
	if configDir := envValue(env, "OPENCODE_CONFIG_DIR"); configDir != "" {
		layers = append(layers, openCodeDirLayer(configDir, false, "opencode.json", "opencode.jsonc"))
	}
	if content := envValue(env, "OPENCODE_CONFIG_CONTENT"); content != "" {
		layers = append(layers, openCodeLayer{model: strings.TrimSpace(parseJSONCModelKey([]byte(content))), certain: true})
	}
	for _, dir := range openCodeManagedConfigDirs() {
		layers = append(layers, openCodeDirLayer(dir, true, "opencode.json", "opencode.jsonc"))
	}

	for i := len(layers) - 1; i >= 0; i-- {
		if layers[i].unknown {
			return ""
		}
		if layers[i].model == "" {
			continue
		}
		if !layers[i].certain {
			return ""
		}
		return layers[i].model
	}
	return ""
}

// openCodeProjectConfigUnknown reports whether project config may set the
// model for a launched session without AO being able to see it.
func openCodeProjectConfigUnknown(major int, workingDir string) bool {
	if major >= 2 {
		return true
	}
	if workingDir == "" {
		return false
	}
	if _, _, ok := gitTopLevel(workingDir); !ok {
		return true
	}
	return repoMayHoldConfig(workingDir, "opencode.json", "opencode.jsonc", ".opencode/opencode.json", ".opencode/opencode.jsonc")
}

// openCodeDirLayer reads the named config files in one directory. The order in
// which OpenCode merges sibling .json and .jsonc files is not documented, so
// siblings that disagree make the layer uncertain.
func openCodeDirLayer(dir string, certain bool, names ...string) openCodeLayer {
	layer := openCodeLayer{certain: certain}
	for _, name := range names {
		model := openCodeFileLayer(filepath.Join(dir, name), certain).model
		if model == "" {
			continue
		}
		if layer.model != "" && !strings.EqualFold(layer.model, model) {
			layer.certain = false
		}
		layer.model = model
	}
	return layer
}

// openCodeDiscoveryFingerprint digests every config layer OpenCode's ACP
// discovery probe reads when started in workingDir, so editing a provider's
// models (not only the default) invalidates the cached catalog. Only the
// digest leaves this function; raw config and keys are never kept.
func openCodeDiscoveryFingerprint(major int, workingDir string, env map[string]string) string {
	home, _ := os.UserHomeDir()
	fingerprint := fingerprintConfigPaths(openCodeDiscoveryConfigPaths(major, home, workingDir, env))
	content, ok := env["OPENCODE_CONFIG_CONTENT"]
	if !ok && major >= 2 {
		// Only the v2 ACP driver falls back to the daemon's own value.
		content = os.Getenv("OPENCODE_CONFIG_CONTENT")
	}
	if content = strings.TrimSpace(content); content != "" {
		sum := sha256.Sum256([]byte(content))
		fingerprint += ";inline=" + hex.EncodeToString(sum[:8])
	}
	return fingerprint
}

// openCodeDiscoveryConfigPaths lists the config files a probe started in
// workingDir may read, in the layer order resolveOpenCodeModel documents. Unlike
// default resolution, discovery runs in one fixed directory, so its project
// layers are known: v1 searches from workingDir up to the nearest git root, or
// the filesystem root outside a repository; v2 always continues to the
// filesystem root.
func openCodeDiscoveryConfigPaths(major int, home, workingDir string, env map[string]string) []string {
	var paths []string
	if configHome := xdgDir(home, env, "XDG_CONFIG_HOME", ".config"); configHome != "" {
		paths = appendConfigNames(paths, filepath.Join(configHome, "opencode"), "config.json", "opencode.json", "opencode.jsonc")
	}
	if custom := envValue(env, "OPENCODE_CONFIG"); custom != "" {
		paths = append(paths, custom)
	}
	dirs := openCodeProjectDirs(major, workingDir)
	for _, dir := range dirs {
		paths = appendConfigNames(paths, dir, "opencode.json", "opencode.jsonc")
	}
	for _, dir := range dirs {
		paths = appendConfigNames(paths, filepath.Join(dir, ".opencode"), "opencode.json", "opencode.jsonc")
	}
	if home != "" {
		paths = appendConfigNames(paths, filepath.Join(home, ".opencode"), "opencode.json", "opencode.jsonc")
	}
	if configDir := envValue(env, "OPENCODE_CONFIG_DIR"); configDir != "" {
		paths = appendConfigNames(paths, configDir, "opencode.json", "opencode.jsonc")
	}
	for _, dir := range openCodeManagedConfigDirs() {
		paths = appendConfigNames(paths, dir, "opencode.json", "opencode.jsonc")
	}
	return paths
}

// openCodeProjectDirs returns workingDir and the ancestors OpenCode searches
// for project config, outermost first. v1 stops at the directory holding .git,
// matching how it bounds the search by the worktree.
func openCodeProjectDirs(major int, workingDir string) []string {
	if strings.TrimSpace(workingDir) == "" {
		return nil
	}
	dir, err := filepath.Abs(workingDir)
	if err != nil {
		return nil
	}
	var dirs []string
	for {
		dirs = append(dirs, dir)
		if major < 2 {
			if _, err := os.Lstat(filepath.Join(dir, ".git")); err == nil {
				break
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	for i, j := 0, len(dirs)-1; i < j; i, j = i+1, j-1 {
		dirs[i], dirs[j] = dirs[j], dirs[i]
	}
	return dirs
}

func appendConfigNames(paths []string, dir string, names ...string) []string {
	for _, name := range names {
		paths = append(paths, filepath.Join(dir, name))
	}
	return paths
}

func openCodeFileLayer(path string, certain bool) openCodeLayer {
	raw, err := readModelConfig(path)
	if err != nil {
		return openCodeLayer{certain: certain}
	}
	return openCodeLayer{model: strings.TrimSpace(parseJSONCModelKey(raw)), certain: certain}
}
