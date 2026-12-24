package sessionmove

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Limits on the files outside the worktree a move copies to AO Cloud.
const (
	LocalFileMaxBytes   = 10 << 20
	LocalFilesMaxBytes  = 50 << 20
	LocalFilesMaxCount  = 100
	localFilesListMax   = 200
	localFileSecretRead = 1 << 20
	localFileMaxPath    = 900
	// LocalFilesArtifactDir is the folder of the session's artifact folder the files go in.
	LocalFilesArtifactDir = "local-files"
)

// LocalFileUse is how the session came to name a file.
type LocalFileUse string

// Uses, strongest first.
const (
	LocalFileEdited    LocalFileUse = "edited"
	LocalFileRead      LocalFileUse = "read"
	LocalFileCommand   LocalFileUse = "command"
	LocalFileMentioned LocalFileUse = "mentioned"
)

// Why a file a session named does not move.
const (
	LocalFileSecret      = "secret"
	LocalFileTooLarge    = "too_large"
	LocalFileUnreadable  = "unreadable"
	LocalFileInvalidPath = "invalid_path"
)

// LocalFile is a file outside the worktree that a session read, changed or named.
type LocalFile struct {
	Path         string
	DisplayPath  string
	ArtifactPath string
	Size         int64
	Use          LocalFileUse
	// Excluded is why the file stays on this computer, or "".
	Excluded string
}

// LocalFileScan is what ScanLocalFiles reads.
type LocalFileScan struct {
	Worktree string
	Roots    []string
	Home     string
	DataDir  string
	// Aliases map path prefixes a transcript was written with back to this computer's.
	Aliases map[string]string
	Texts   []string
	// Transcript is the agent's conversation as JSON Lines or one JSON document, or nil.
	Transcript []byte
}

// LocalFiles is what a scan found: at most localFilesListMax files, and how many more it left out.
type LocalFiles struct {
	Files   []LocalFile
	Omitted int
}

var useRank = map[LocalFileUse]int{LocalFileEdited: 0, LocalFileRead: 1, LocalFileCommand: 2, LocalFileMentioned: 3}

const localPathChars = "[^\\s'\"`;|&<>(){}\\[\\],*?]"

var localPathPattern = regexp.MustCompile("(?:^|[\\s'\"`=(\\[<,:])((?:~|\\$HOME|\\$\\{HOME\\})/" + localPathChars + "+|\\.\\./" + localPathChars + "+|/[A-Za-z0-9._@+%~-]" + localPathChars + "*|[A-Za-z]:[/\\\\]" + localPathChars + "+)")

var skippedTranscriptTypes = map[string]bool{
	"tool_result": true, "function_call_output": true, "custom_tool_call_output": true, "thinking": true,
	"redacted_thinking": true, "reasoning": true, "file-history-snapshot": true,
}

var skippedTranscriptKeys = map[string]bool{
	"output": true, "aggregated_output": true, "stdout": true, "stderr": true, "formatted_output": true,
	"toolUseResult": true, "result": true, "originalFile": true, "encrypted_content": true, "signature": true,
}

var pathKeys = map[string]bool{
	"file_path": true, "filePath": true, "path": true, "notebook_path": true, "file": true, "filename": true,
	"target_file": true, "absolute_path": true, "relative_workspace_path": true,
}

var editTools = map[string]bool{
	"write": true, "edit": true, "multiedit": true, "notebookedit": true, "apply_patch": true, "create": true,
	"str_replace_editor": true, "write_file": true, "edit_file": true, "patch": true, "str_replace": true,
}

var readTools = map[string]bool{"read": true, "read_file": true, "view": true, "cat": true, "open": true}

var shellTools = map[string]bool{
	"bash": true, "shell": true, "exec_command": true, "local_shell": true, "run_terminal_cmd": true,
	"terminal": true, "command": true, "execute": true, "run_command": true,
}

var localSystemRoots = []string{
	"/usr", "/bin", "/sbin", "/etc", "/opt", "/lib", "/lib32", "/lib64", "/proc", "/sys", "/run", "/dev", "/boot",
	"/var/run", "/var/lib", "/var/log", "/var/cache", "/system", "/library", "/applications", "/nix", "/snap",
	"/private/etc", "/private/var/db", "/ao-moved", "c:/windows", "c:/program files", "c:/program files (x86)", "c:/programdata",
}

var localHomeToolDirs = []string{
	".ao", ".claude", ".codex", ".gemini", ".cursor", ".agents", ".config/opencode", ".local/share/opencode", ".local/state",
	".local/bin", ".local/share/pnpm", ".local/share/mise", ".cache", ".npm", ".bun", ".nvm", ".cargo", ".rustup", "go",
	".gradle", ".m2", "library", ".pyenv", ".rbenv", ".volta", ".pnpm-store", ".deno", ".yarn", ".asdf", ".vscode", ".cursor-server",
	".vscode-server", ".trash",
}

// ScanLocalFiles lists the files outside the worktree the session's texts and
// transcript name that exist on this computer, edited ones first. A secret,
// one over LocalFileMaxBytes or one AO Cloud cannot name is listed with why it
// stays.
func ScanLocalFiles(in LocalFileScan) LocalFiles {
	s := localScanner{in: in, seen: map[string]int{}}
	s.home = cleanLocal(in.Home)
	s.worktree = cleanLocal(in.Worktree)
	for _, text := range in.Texts {
		s.text(text, LocalFileMentioned)
	}
	parsed := false
	for line := range bytes.Lines(in.Transcript) {
		var value any
		if json.Unmarshal(line, &value) == nil {
			parsed = true
			s.walk(value, "")
		}
	}
	if !parsed && len(in.Transcript) > 0 {
		var value any
		if json.Unmarshal(in.Transcript, &value) == nil {
			s.walk(value, "")
		}
	}
	slices.SortStableFunc(s.found, func(a, b localCandidate) int {
		if d := useRank[a.use] - useRank[b.use]; d != 0 {
			return d
		}
		return a.order - b.order
	})
	var out LocalFiles
	for _, c := range s.found {
		file, ok := s.inspect(c)
		if !ok {
			continue
		}
		if len(out.Files) == localFilesListMax {
			out.Omitted++
			continue
		}
		out.Files = append(out.Files, file)
	}
	return out
}

type localCandidate struct {
	path  string
	use   LocalFileUse
	order int
}

type localScanner struct {
	in       LocalFileScan
	home     string
	worktree string
	found    []localCandidate
	seen     map[string]int
}

func (s *localScanner) walk(value any, tool string) {
	switch v := value.(type) {
	case map[string]any:
		if kind, _ := v["type"].(string); skippedTranscriptTypes[kind] {
			return
		}
		if role, _ := v["role"].(string); role == "tool" {
			return
		}
		if name := toolName(v); name != "" {
			tool = name
		}
		for key, item := range v {
			if skippedTranscriptKeys[key] {
				continue
			}
			text, isText := item.(string)
			switch {
			case isText && pathKeys[key]:
				s.add(text, toolUse(tool, LocalFileRead))
			case isText && (key == "arguments" || key == "input") && strings.HasPrefix(strings.TrimSpace(text), "{"):
				var args any
				if json.Unmarshal([]byte(text), &args) == nil {
					s.walk(args, tool)
				} else {
					s.text(text, toolUse(tool, LocalFileMentioned))
				}
			case key == "command" || key == "cmd":
				s.command(item)
			default:
				s.walk(item, tool)
			}
		}
	case []any:
		for _, item := range v {
			s.walk(item, tool)
		}
	case string:
		s.text(v, toolUse(tool, LocalFileMentioned))
	}
}

func (s *localScanner) command(value any) {
	switch v := value.(type) {
	case string:
		s.text(v, LocalFileCommand)
	case []any:
		parts := make([]string, 0, len(v))
		for _, part := range v {
			if text, ok := part.(string); ok {
				parts = append(parts, text)
			}
		}
		s.text(strings.Join(parts, " "), LocalFileCommand)
	}
}

func toolName(v map[string]any) string {
	_, hasInput := v["input"]
	_, hasArgs := v["arguments"]
	_, hasState := v["state"]
	_, hasParams := v["parameters"]
	if !hasInput && !hasArgs && !hasState && !hasParams {
		return ""
	}
	for _, key := range []string{"name", "tool"} {
		if name, ok := v[key].(string); ok && name != "" {
			return strings.ToLower(name)
		}
	}
	return ""
}

func toolUse(tool string, fallback LocalFileUse) LocalFileUse {
	switch {
	case editTools[tool]:
		return LocalFileEdited
	case shellTools[tool]:
		return LocalFileCommand
	case readTools[tool]:
		return LocalFileRead
	}
	return fallback
}

func (s *localScanner) text(text string, use LocalFileUse) {
	if !strings.ContainsAny(text, "/\\") {
		return
	}
	for _, match := range localPathPattern.FindAllStringSubmatch(text, -1) {
		s.add(strings.TrimRight(match[1], ".,:;!?'\"`"), use)
	}
}

func (s *localScanner) add(raw string, use LocalFileUse) {
	resolved := s.resolve(strings.TrimSpace(raw))
	if resolved == "" {
		return
	}
	if index, ok := s.seen[resolved]; ok {
		if useRank[use] < useRank[s.found[index].use] {
			s.found[index].use = use
		}
		return
	}
	s.seen[resolved] = len(s.found)
	s.found = append(s.found, localCandidate{path: resolved, use: use, order: len(s.found)})
}

func (s *localScanner) resolve(raw string) string {
	if raw == "" || strings.ContainsRune(raw, 0) || !utf8.ValidString(raw) {
		return ""
	}
	for from, to := range s.in.Aliases {
		if rest, ok := strings.CutPrefix(raw, from); ok && (rest == "" || rest[0] == '/') {
			raw = to + rest
			break
		}
	}
	for _, prefix := range []string{"~/", "$HOME/", "${HOME}/"} {
		if rest, ok := strings.CutPrefix(raw, prefix); ok {
			if s.home == "" {
				return ""
			}
			raw = filepath.Join(s.home, filepath.FromSlash(rest))
		}
	}
	if strings.HasPrefix(raw, "../") {
		if s.worktree == "" {
			return ""
		}
		raw = filepath.Join(s.worktree, filepath.FromSlash(raw))
	}
	if runtime.GOOS != "windows" && len(raw) > 1 && raw[1] == ':' {
		return ""
	}
	if !filepath.IsAbs(raw) {
		return ""
	}
	return filepath.Clean(raw)
}

func cleanLocal(p string) string {
	if p == "" {
		return ""
	}
	if resolved, err := filepath.EvalSymlinks(p); err == nil {
		p = resolved
	}
	return filepath.Clean(p)
}

func within(p, root string) bool {
	if root == "" {
		return false
	}
	p, root = foldPath(p), foldPath(root)
	return p == root || strings.HasPrefix(p, strings.TrimSuffix(root, "/")+"/")
}

func foldPath(p string) string {
	p = filepath.ToSlash(p)
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		p = strings.ToLower(p)
	}
	return p
}

// stays reports a path a move never offers: one the Cloud session has
// already, or that belongs to this computer rather than to the task.
func (s *localScanner) stays(p string) bool {
	roots := append([]string{s.in.Worktree, s.worktree, s.in.DataDir, cleanLocal(s.in.DataDir)}, s.in.Roots...)
	for _, root := range s.in.Roots {
		roots = append(roots, cleanLocal(root))
	}
	for _, root := range roots {
		if within(p, root) {
			return true
		}
	}
	lower := strings.ToLower(filepath.ToSlash(p))
	for _, root := range localSystemRoots {
		if lower == root || strings.HasPrefix(lower, root+"/") {
			return true
		}
	}
	for _, segment := range strings.Split(lower, "/") {
		if segment == ".git" || segment == "node_modules" {
			return true
		}
	}
	for _, home := range []string{s.in.Home, s.home} {
		if home == "" || !within(p, home) {
			continue
		}
		rel := strings.ToLower(filepath.ToSlash(strings.TrimPrefix(p, home)))
		rel = strings.TrimPrefix(rel, "/")
		if rel == "" {
			return true
		}
		for _, dir := range localHomeToolDirs {
			if rel == dir || strings.HasPrefix(rel, dir+"/") {
				return true
			}
		}
	}
	return false
}

func (s *localScanner) inspect(c localCandidate) (LocalFile, bool) {
	if s.stays(c.path) {
		return LocalFile{}, false
	}
	info, err := os.Lstat(c.path)
	if err != nil {
		return LocalFile{}, false
	}
	target := c.path
	if info.Mode()&os.ModeSymlink != 0 {
		if target, err = filepath.EvalSymlinks(c.path); err != nil {
			return LocalFile{}, false
		}
		if s.stays(target) {
			return LocalFile{}, false
		}
		if info, err = os.Stat(target); err != nil {
			return LocalFile{}, false
		}
	}
	if !info.Mode().IsRegular() {
		return LocalFile{}, false
	}
	file := LocalFile{Path: c.path, DisplayPath: s.display(c.path), Size: info.Size(), Use: c.use}
	file.ArtifactPath = s.artifactPath(c.path)
	switch {
	case IsSecretLocalFile(c.path) || IsSecretLocalFile(target):
		file.Excluded = LocalFileSecret
	case file.ArtifactPath == "":
		file.Excluded = LocalFileInvalidPath
	case file.Size > LocalFileMaxBytes:
		file.Excluded = LocalFileTooLarge
	case secretContentKind(target):
		data, err := readHead(target, localFileSecretRead+1)
		switch {
		case err != nil:
			file.Excluded = LocalFileUnreadable
		case len(data) > localFileSecretRead || ContentHoldsSecret(target, data):
			file.Excluded = LocalFileSecret
		}
	default:
		if f, err := os.Open(target); err != nil {
			file.Excluded = LocalFileUnreadable
		} else {
			_ = f.Close()
		}
	}
	return file, true
}

func readHead(p string, n int64) ([]byte, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	return io.ReadAll(io.LimitReader(f, n))
}

func (s *localScanner) homeRel(p string) (string, bool) {
	for _, home := range []string{s.in.Home, s.home} {
		if home != "" && within(p, home) {
			rel, err := filepath.Rel(home, p)
			if err == nil && rel != "." && !strings.HasPrefix(rel, "..") {
				return filepath.ToSlash(rel), true
			}
		}
	}
	return "", false
}

func (s *localScanner) display(p string) string {
	if rel, ok := s.homeRel(p); ok {
		return "~/" + rel
	}
	return p
}

func (s *localScanner) artifactPath(p string) string {
	var out string
	if rel, ok := s.homeRel(p); ok {
		out = LocalFilesArtifactDir + "/home/" + rel
	} else {
		slashed := filepath.ToSlash(p)
		if volume := filepath.VolumeName(p); volume != "" {
			slashed = strings.ToLower(strings.TrimSuffix(volume, ":")) + filepath.ToSlash(strings.TrimPrefix(p, volume))
		}
		out = LocalFilesArtifactDir + "/root/" + strings.TrimPrefix(slashed, "/")
	}
	if !validArtifactPath(out) {
		return ""
	}
	return out
}

var reservedDeviceNames = map[string]bool{
	"CON": true, "PRN": true, "AUX": true, "NUL": true,
	"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true, "COM6": true, "COM7": true, "COM8": true, "COM9": true,
	"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true, "LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
}

// validArtifactPath accepts a path AO Cloud stores as an artifact (its domain.CleanArtifactPath and import rules).
func validArtifactPath(p string) bool {
	if len(p) > localFileMaxPath || !utf8.ValidString(p) || strings.Contains(p, "\\") {
		return false
	}
	for _, r := range p {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return false
		}
	}
	for _, segment := range strings.Split(p, "/") {
		base, _, _ := strings.Cut(segment, ".")
		lower := strings.ToLower(segment)
		if segment == "" || segment == "." || segment == ".." || reservedDeviceNames[strings.ToUpper(base)] ||
			lower == ".git" || lower == "node_modules" || lower == ".versions" {
			return false
		}
	}
	return true
}
