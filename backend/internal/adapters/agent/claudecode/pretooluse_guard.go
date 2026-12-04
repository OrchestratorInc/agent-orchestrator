package claudecode

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// maxGuardCommandLen bounds the shell text the PreToolUse guard inspects. A
// longer command is allowed unchecked: the guard is a best-effort nudge and
// must stay well inside Claude's hook timeout.
const maxGuardCommandLen = 64 * 1024

// PreToolUseEnv is the environment a PreToolUse guard decision depends on.
type PreToolUseEnv struct {
	// Home is the user's home directory; ~/.ao is always a protected root.
	Home string
	// DataDir is AO_DATA_DIR, a protected root when set.
	DataDir string
	// ArtifactsDir is AO_SESSION_ARTIFACTS_DIR. It may live under ~/.ao and is
	// where deliverables belong, so it is never protected.
	ArtifactsDir string
	// DefaultBranch is an extra branch name treated as the default branch, on top
	// of main and master.
	DefaultBranch string
}

// PreToolUseEnvFromOS reads the guard environment from the process.
func PreToolUseEnvFromOS() PreToolUseEnv {
	home, _ := os.UserHomeDir()
	return PreToolUseEnv{
		Home:          home,
		DataDir:       strings.TrimSpace(os.Getenv("AO_DATA_DIR")),
		ArtifactsDir:  strings.TrimSpace(os.Getenv("AO_SESSION_ARTIFACTS_DIR")),
		DefaultBranch: strings.TrimSpace(os.Getenv("AO_DEFAULT_BRANCH")),
	}
}

type preToolUsePayload struct {
	ToolName  string `json:"tool_name"`
	Cwd       string `json:"cwd"`
	ToolInput struct {
		Command         string `json:"command"`
		FilePath        string `json:"file_path"`
		NotebookPath    string `json:"notebook_path"`
		RunInBackground bool   `json:"run_in_background"`
	} `json:"tool_input"`
}

// PreToolUseDenyReason returns a reason to refuse a Claude Code tool call, or ""
// to allow it. Rules: a backgrounded sleep/poll loop in Bash, a write into the AO
// data folder, and a push that clearly targets the default branch. It fails open:
// an unparseable payload, an oversized command or a panic allows the call.
func PreToolUseDenyReason(payload []byte, env PreToolUseEnv) (reason string) {
	defer func() {
		if recover() != nil {
			reason = ""
		}
	}()
	var p preToolUsePayload
	if json.Unmarshal(payload, &p) != nil {
		return ""
	}
	in := p.ToolInput
	switch p.ToolName {
	case "Write", "Edit", "MultiEdit", "NotebookEdit":
		target := in.FilePath
		if target == "" {
			target = in.NotebookPath
		}
		if target != "" && protectedWrite(target, p.Cwd, env) {
			return dataDirReason
		}
	case "Bash":
		if in.Command == "" || len(in.Command) > maxGuardCommandLen {
			return ""
		}
		segments := splitShellSegments(in.Command)
		if backgroundPollLoop(in.Command, in.RunInBackground) {
			return pollLoopReason
		}
		for _, seg := range segments {
			if bashWritesProtected(seg, p.Cwd, env) {
				return dataDirReason
			}
		}
		for _, seg := range segments {
			if pushesDefaultBranch(seg, env) {
				return defaultBranchReason
			}
		}
	}
	return ""
}

const (
	pollLoopReason = "Do not run a background sleep/poll loop in Bash: it burns a shell for nothing and the harness cannot tell when it finishes. " +
		"Run the long command itself with run_in_background (you are notified when it exits), or use the Monitor tool to wait on a condition, " +
		"and do not poll for work the harness already reports (CI results and review comments wake this session on their own)."
	dataDirReason = "Do not write into the AO data folder (~/.ao or AO_DATA_DIR): it holds the daemon's state and other sessions' worktrees. " +
		"Keep changes inside this session's workspace, write deliverables to $AO_SESSION_ARTIFACTS_DIR, and use the `ao` CLI to change AO state."
	defaultBranchReason = "Do not push to the default branch. Push this session's own branch (the one you are on) and open a pull request with `gh pr create`; " +
		"a human merges it."
)

var (
	loopKeywordRE = regexp.MustCompile(`(^|[;&|(\s])(while|until|for)\s`)
	sleepRE       = regexp.MustCompile(`(^|[;&|(\s])sleep\s+[0-9$"']`)
	watchRE       = regexp.MustCompile(`(^|[;&|(\s])watch\s+-`)
	// `done &` or `done > log &`: a loop sent to the background by the shell.
	backgroundedLoopRE = regexp.MustCompile(`done\b[^;|\n]*[^&]&\s*($|[;\n)])`)
)

// backgroundPollLoop reports a loop that sleeps between iterations and runs in
// the background, either via the tool's run_in_background flag or a shell `&`.
func backgroundPollLoop(command string, runInBackground bool) bool {
	if runInBackground && watchRE.MatchString(command) {
		return true
	}
	if !loopKeywordRE.MatchString(command) || !sleepRE.MatchString(command) {
		return false
	}
	return runInBackground || backgroundedLoopRE.MatchString(command)
}

// splitShellSegments splits a command on ; && || | & and newlines outside
// quotes and returns each segment's words, quotes removed.
func splitShellSegments(command string) [][]string {
	var segs [][]string
	var words []string
	var cur strings.Builder
	has := false
	var quote rune
	flushWord := func() {
		if has {
			words = append(words, cur.String())
			cur.Reset()
			has = false
		}
	}
	flushSeg := func() {
		flushWord()
		if len(words) > 0 {
			segs = append(segs, words)
			words = nil
		}
	}
	runes := []rune(command)
	for i := 0; i < len(runes); i++ {
		r := runes[i]
		switch {
		case quote != 0:
			if r == quote {
				quote = 0
			} else if r == '\\' && quote == '"' && i+1 < len(runes) {
				i++
				cur.WriteRune(runes[i])
			} else {
				cur.WriteRune(r)
			}
		case r == '\'' || r == '"':
			quote, has = r, true
		case r == '\\' && i+1 < len(runes):
			i++
			cur.WriteRune(runes[i])
			has = true
		case r == ';' || r == '\n' || r == '|' || r == '(' || r == ')' || r == '{' || r == '}':
			flushSeg()
		case r == '&':
			// `&>` and `>&` are redirects; a lone or doubled & separates commands.
			if i+1 < len(runes) && runes[i+1] == '>' || has && strings.HasSuffix(cur.String(), ">") {
				cur.WriteRune(r)
				has = true
				continue
			}
			flushSeg()
		case r == ' ' || r == '\t':
			flushWord()
		default:
			cur.WriteRune(r)
			has = true
		}
	}
	flushSeg()
	return segs
}

var gitGlobalValueOpts = map[string]bool{"-C": true, "-c": true, "--git-dir": true, "--work-tree": true, "--namespace": true, "--exec-path": true}

// pushesDefaultBranch reports a `git push` whose refspec clearly names the
// default branch as the destination. A push with no refspec is allowed: which
// branch it moves depends on git config this guard does not read.
func pushesDefaultBranch(words []string, env PreToolUseEnv) bool {
	i := 0
	for i < len(words) && (strings.Contains(words[i], "=") && !strings.HasPrefix(words[i], "-")) {
		i++ // leading VAR=value assignments
	}
	if i >= len(words) || filepath.Base(words[i]) != "git" {
		return false
	}
	i++
	for i < len(words) && strings.HasPrefix(words[i], "-") {
		if gitGlobalValueOpts[words[i]] {
			i++
		}
		i++
	}
	if i >= len(words) || words[i] != "push" {
		return false
	}
	var positional []string
	for _, w := range words[i+1:] {
		if strings.HasPrefix(w, "-") && w != "-" {
			continue
		}
		positional = append(positional, w)
	}
	// First positional is the remote; the rest are refspecs.
	if len(positional) < 2 {
		return false
	}
	for _, spec := range positional[1:] {
		dst := strings.TrimPrefix(spec, "+")
		if _, after, ok := strings.Cut(dst, ":"); ok {
			dst = after
		}
		dst = strings.TrimPrefix(dst, "refs/heads/")
		if dst == "main" || dst == "master" || (env.DefaultBranch != "" && dst == env.DefaultBranch) {
			return true
		}
	}
	return false
}

// writeVerbs maps a command to which of its arguments are written. "all" means
// every non-flag argument, "last" only the final one.
var writeVerbs = map[string]string{
	"rm": "all", "rmdir": "all", "mv": "all", "touch": "all", "mkdir": "all", "tee": "all",
	"truncate": "all", "unlink": "all", "shred": "all", "chmod": "all", "chown": "all",
	"cp": "last", "install": "last", "ln": "last", "rsync": "last",
}

func bashWritesProtected(words []string, cwd string, env PreToolUseEnv) bool {
	for i, w := range words {
		// Redirections: `> path`, `>> path`, `>path`, `2>path`, `&>path`.
		if idx := strings.IndexByte(w, '>'); idx >= 0 {
			rest := strings.TrimLeft(w[idx:], ">&|")
			if rest == "" && i+1 < len(words) {
				rest = words[i+1]
			}
			if rest != "" && !strings.HasPrefix(rest, "&") && protectedWrite(rest, cwd, env) {
				return true
			}
		}
	}
	i := 0
	for i < len(words) && (strings.Contains(words[i], "=") && !strings.HasPrefix(words[i], "-")) {
		i++
	}
	for i < len(words) && (words[i] == "sudo" || words[i] == "command" || words[i] == "builtin") {
		i++
	}
	if i >= len(words) {
		return false
	}
	verb := filepath.Base(words[i])
	var args []string
	for _, w := range words[i+1:] {
		if !strings.HasPrefix(w, "-") || w == "-" {
			args = append(args, w)
		}
	}
	mode := writeVerbs[verb]
	if verb == "sed" || verb == "perl" {
		inPlace := false
		for _, w := range words[i+1:] {
			if strings.HasPrefix(w, "-i") || strings.HasPrefix(w, "--in-place") || (verb == "perl" && strings.HasPrefix(w, "-pi")) {
				inPlace = true
			}
		}
		if inPlace {
			mode = "all"
		}
	}
	if verb == "dd" {
		for _, w := range words[i+1:] {
			if v, ok := strings.CutPrefix(w, "of="); ok && protectedWrite(v, cwd, env) {
				return true
			}
		}
	}
	switch mode {
	case "all":
		for _, a := range args {
			if protectedWrite(a, cwd, env) {
				return true
			}
		}
	case "last":
		if len(args) > 0 && protectedWrite(args[len(args)-1], cwd, env) {
			return true
		}
	}
	return false
}

// protectedWrite reports whether writing path lands in the AO data folder and
// outside the session's own workspace and artifacts directory.
func protectedWrite(path, cwd string, env PreToolUseEnv) bool {
	abs, ok := resolveGuardPath(path, cwd, env)
	if !ok {
		return false
	}
	roots := []string{env.DataDir}
	if env.Home != "" {
		roots = append(roots, filepath.Join(env.Home, ".ao"))
	}
	protected := false
	for _, root := range roots {
		if root != "" && pathWithin(abs, filepath.Clean(root)) {
			protected = true
		}
	}
	if !protected {
		return false
	}
	// A session workspace and its artifacts directory can sit under ~/.ao.
	for _, safe := range []string{env.ArtifactsDir, cwd} {
		if safe != "" && filepath.IsAbs(safe) && pathWithin(abs, filepath.Clean(safe)) {
			return false
		}
	}
	return true
}

// resolveGuardPath expands ~, $HOME and $AO_DATA_DIR and makes the path
// absolute. Any other variable or substitution makes it unresolvable, so the
// call is allowed.
func resolveGuardPath(path, cwd string, env PreToolUseEnv) (string, bool) {
	switch {
	case path == "~":
		path = env.Home
	case strings.HasPrefix(path, "~/"):
		path = filepath.Join(env.Home, path[2:])
	}
	for _, v := range []struct{ name, val string }{{"HOME", env.Home}, {"AO_DATA_DIR", env.DataDir}} {
		path = strings.ReplaceAll(path, "${"+v.name+"}", v.val)
		path = strings.ReplaceAll(path, "$"+v.name, v.val)
	}
	if path == "" || strings.ContainsAny(path, "$`*?[") {
		return "", false
	}
	if !filepath.IsAbs(path) {
		if cwd == "" || !filepath.IsAbs(cwd) {
			return "", false
		}
		path = filepath.Join(cwd, path)
	}
	return filepath.Clean(path), true
}

func pathWithin(path, root string) bool {
	return path == root || strings.HasPrefix(path, strings.TrimRight(root, string(filepath.Separator))+string(filepath.Separator))
}
