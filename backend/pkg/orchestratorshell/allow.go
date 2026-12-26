// Package orchestratorshell decides which shell commands an Orchestrator V2
// orchestrator may run. An orchestrator coordinates workers and writes only its
// own artifacts, so its shell is limited to ao, read-only inspection (files,
// git, gh) and writes into its artifacts folder or a temp folder. Anything the
// parser cannot prove fits is refused.
package orchestratorshell

import (
	"os"
	pathpkg "path"
	"path/filepath"
	"slices"
	"strings"

	"mvdan.cc/sh/v3/syntax"

	"github.com/aoagents/agent-orchestrator/backend/internal/sessionartifacts"
)

// Shell checks commands against the ao commands an orchestrator may run, which
// differ between CLIs: each group's subcommands, nil allowing the whole group.
type Shell struct {
	aoCommands map[string][]string
}

// New returns the Shell for a CLI's ao commands.
func New(aoCommands map[string][]string) Shell {
	return Shell{aoCommands: aoCommands}
}

// Allowed reports whether command may run for an orchestrator whose writable
// folder is artifactsDir, and why not when it may not.
func (s Shell) Allowed(command, artifactsDir string) (bool, string) {
	return s.allowed(command, artifactsDir, false)
}

func (s Shell) allowed(command, artifactsDir string, cmd bool) (bool, string) {
	file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(command), "")
	if err != nil {
		return false, "the command could not be parsed"
	}
	c := checker{shell: s, artifactsDir: artifactsDir, cmd: cmd}
	syntax.Walk(file, c.visit)
	if c.reason != "" {
		return false, c.reason
	}
	return true, ""
}

type checker struct {
	shell        Shell
	artifactsDir string
	cmd          bool
	reason       string
}

func (c *checker) refuse(reason string) bool {
	if c.reason == "" {
		c.reason = reason
	}
	return false
}

func (c *checker) visit(node syntax.Node) bool {
	if c.reason != "" || node == nil {
		return false
	}
	switch n := node.(type) {
	case *syntax.FuncDecl:
		return c.refuse("defining shell functions is not allowed")
	case *syntax.DeclClause:
		return c.refuse(n.Variant.Value + " is not allowed")
	case *syntax.LetClause:
		return c.refuse("let is not allowed")
	case *syntax.CoprocClause:
		return c.refuse("coproc is not allowed")
	case *syntax.ArithmExp, *syntax.ArithmCmd, *syntax.CStyleLoop:
		// Arithmetic runs a command substitution held in a variable's text.
		return c.refuse("shell arithmetic is not allowed")
	case *syntax.ExtGlob:
		// zsh reads *(e:'cmd':) as a glob that runs cmd.
		return c.refuse("extended globs are not allowed")
	case *syntax.UnaryTest:
		if n.Op == syntax.TsVarSet || n.Op == syntax.TsRefVar {
			return c.refuse("testing variables with " + n.Op.String() + " is not allowed")
		}
	case *syntax.BinaryTest:
		switch n.Op {
		case syntax.TsEql, syntax.TsNeq, syntax.TsLeq, syntax.TsGeq, syntax.TsLss, syntax.TsGtr:
			return c.refuse("shell arithmetic is not allowed")
		}
	case *syntax.WordIter:
		if protectedVariable(n.Name.Value) {
			return c.refuse("setting " + n.Name.Value + " is not allowed")
		}
	case *syntax.ParamExp:
		if n.Excl || n.Index != nil || n.Slice != nil {
			return c.refuse("indirect, indexed and sliced expansions are not allowed")
		}
		if n.Exp != nil {
			switch n.Exp.Op {
			case syntax.AssignUnset, syntax.AssignUnsetOrNull:
				return c.refuse("assigning inside an expansion is not allowed")
			case syntax.OtherParamOps:
				return c.refuse("transforming an expansion is not allowed")
			}
		}
	case *syntax.Redirect:
		if reason := c.redirect(n); reason != "" {
			return c.refuse(reason)
		}
	case *syntax.CallExpr:
		for _, assign := range n.Assigns {
			if protectedVariable(assign.Name.Value) {
				return c.refuse("setting " + assign.Name.Value + " is not allowed")
			}
			if assign.Index != nil || assign.Array != nil {
				return c.refuse("arrays are not allowed")
			}
			if len(n.Args) > 0 && !slices.Contains(commandEnv, assign.Name.Value) {
				return c.refuse("setting " + assign.Name.Value + " for a command is not allowed")
			}
		}
		if len(n.Args) == 0 {
			return true
		}
		if inner, ok := c.shellWrapper(n.Args); ok {
			if allowed, reason := c.shell.allowed(inner, c.artifactsDir, isCmdWrapper(n.Args)); !allowed {
				return c.refuse(reason)
			}
			return false
		}
		if reason := c.call(n.Args); reason != "" {
			return c.refuse(reason)
		}
	}
	return true
}

// redirect allows reads, descriptor copies and writes into a writable folder.
func (c *checker) redirect(r *syntax.Redirect) string {
	switch r.Op {
	case syntax.RdrIn, syntax.DplIn, syntax.Hdoc, syntax.DashHdoc, syntax.WordHdoc:
		return ""
	}
	target, literal := wordText(r.Word)
	if !literal {
		return "writing to a computed path is not allowed"
	}
	if r.Op == syntax.DplOut && (target == "-" || isDigits(target)) {
		return ""
	}
	switch target {
	case "/dev/null", "/dev/stdout", "/dev/stderr":
		return ""
	}
	if !c.writable(target) {
		return "writing outside the artifacts folder is not allowed: " + target
	}
	return ""
}

// commandEnv may be set for one command: they change only how it prints.
var commandEnv = []string{"LANG", "LC_ALL", "TZ", "NO_COLOR", "COLUMNS"}

// GitConfigPath reports a path git would read its config from. Config can name
// programs, so an agent that may run git must not write one anywhere.
func GitConfigPath(path string) bool {
	for _, part := range strings.Split(filepath.ToSlash(filepath.Clean(path)), "/") {
		if strings.EqualFold(part, ".git") {
			return true
		}
	}
	base := strings.ToLower(filepath.Base(path))
	return base == "config" || base == "config.worktree" || base == ".gitconfig" || base == ".gitmodules"
}

// Editable reports whether an orchestrator may edit, delete or move path: it
// is inside artifactsDir and is no git config.
func Editable(artifactsDir, path string) bool {
	return sessionartifacts.Contains(artifactsDir, path) && !GitConfigPath(path)
}

// writable reports a literal absolute path inside the artifacts folder or a
// temp folder (the folder itself included).
func (c *checker) writable(path string) bool {
	if !filepath.IsAbs(path) || GitConfigPath(path) {
		return false
	}
	for _, dir := range writableDirs(c.artifactsDir) {
		if filepath.Clean(path) == filepath.Clean(dir) || sessionartifacts.Contains(dir, path) {
			return true
		}
	}
	return false
}

func writableDirs(artifactsDir string) []string {
	dirs := []string{"/tmp", "/private/tmp", os.TempDir()}
	if artifactsDir != "" {
		dirs = append(dirs, artifactsDir)
	}
	return dirs
}

type arg struct {
	text    string
	literal bool
}

func (c *checker) call(words []*syntax.Word) string {
	name, literal := wordText(words[0])
	if !literal {
		return "running a computed command is not allowed"
	}
	args := make([]arg, 0, len(words)-1)
	for _, word := range words[1:] {
		text, literal := wordText(word)
		args = append(args, arg{text: text, literal: literal})
	}
	if name == "ao" {
		if reason := checkAO(c, args); reason != "" {
			return "ao: " + reason
		}
		return ""
	}
	if slices.Contains(readOnlyCommands, name) {
		return ""
	}
	check, ok := checkedCommands[name]
	if !ok {
		return name + " is not allowed for an orchestrator"
	}
	if !check.dynamicArgs && hasDynamic(args) {
		return name + " with computed arguments is not allowed"
	}
	if reason := check.fn(c, args); reason != "" {
		return name + ": " + reason
	}
	return ""
}

// readOnlyCommands only read, print or wait, whatever their arguments.
var readOnlyCommands = []string{
	":", "basename", "cat", "cd", "cmp", "column", "comm", "cut", "date",
	"df", "diff", "dirname", "du", "echo", "egrep", "false", "fgrep",
	"grep", "head", "hostname", "id", "jq", "ls", "nl", "printenv", "pwd",
	"realpath", "seq", "sleep", "stat", "tail", "tr", "true", "type",
	"uname", "wait", "wc", "which", "whoami",
}

type commandCheck struct {
	// dynamicArgs allows arguments the parser cannot read, for commands with no
	// flag that writes or runs anything.
	dynamicArgs bool
	fn          func(*checker, []arg) string
}

var checkedCommands = map[string]commandCheck{
	"test": {dynamicArgs: true, fn: checkTest},
	"[":    {dynamicArgs: true, fn: checkTest},
	"file": {fn: func(_ *checker, args []arg) string {
		if bundledShortFlag(args, 'C') {
			return "-C is not allowed"
		}
		return refuseFlags(args, "--compile")
	}},
	"printf": {fn: func(_ *checker, args []arg) string {
		return refuseFlags(args, "-v")
	}},
	"rg": {fn: func(_ *checker, args []arg) string {
		return refuseFlags(args, "--pre", "--hostname-bin")
	}},
	"sort": {fn: func(c *checker, args []arg) string {
		if bundledShortFlag(args, 'o') {
			return "-o is not allowed"
		}
		if c.cmd {
			// Windows sort.exe reads /O as its output file, and the other
			// slash switches change which files it reads.
			for _, a := range args {
				if strings.HasPrefix(a.text, "/") {
					return a.text + " is not allowed"
				}
			}
		}
		return refuseFlags(args, "--output", "--compress-program")
	}},
	"find": {fn: func(_ *checker, args []arg) string {
		for _, a := range args {
			switch a.text {
			case "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls":
				return a.text + " is not allowed"
			}
		}
		return ""
	}},
	"tree": {fn: func(_ *checker, args []arg) string {
		if bundledShortFlag(args, 'o') || bundledShortFlag(args, 'R') {
			return "-o and -R are not allowed"
		}
		return refuseFlags(args, "--output")
	}},
	"base64": {fn: func(_ *checker, args []arg) string {
		if bundledShortFlag(args, 'o') {
			return "-o is not allowed"
		}
		return refuseFlags(args, "--output")
	}},
	"uniq": {fn: func(_ *checker, args []arg) string {
		if len(operands(args)) > 1 {
			return "writing an output file is not allowed"
		}
		return ""
	}},
	"env": {fn: func(_ *checker, args []arg) string {
		if len(args) > 0 {
			return "only plain env is allowed"
		}
		return ""
	}},
	"mkdir": {fn: func(c *checker, args []arg) string {
		for _, a := range args {
			switch {
			case a.text == "-p" || a.text == "-v":
			case strings.HasPrefix(a.text, "-"):
				return a.text + " is not allowed"
			case !c.writable(a.text):
				return "only folders inside the artifacts folder may be created"
			}
		}
		return ""
	}},
	"cp": {fn: func(c *checker, args []arg) string {
		// A copied link could be written through later, so a folder copy follows links.
		follows := slices.ContainsFunc(args, func(a arg) bool { return a.text == "-L" || a.text == "-RL" || a.text == "-rL" })
		for _, a := range args {
			switch a.text {
			case "-L", "-RL", "-rL", "-p", "-v", "-f", "-n":
				continue
			case "-r", "-R":
				if !follows {
					return "copy folders with -RL"
				}
				continue
			}
			if strings.HasPrefix(a.text, "-") {
				return a.text + " is not allowed"
			}
		}
		files := operands(args)
		if len(files) < 2 || !c.writable(files[len(files)-1]) {
			return "copies may go only into the artifacts folder"
		}
		if slices.ContainsFunc(files, GitConfigPath) {
			return "copying git config is not allowed"
		}
		return ""
	}},
	"git": {fn: checkGit},
	"gh":  {dynamicArgs: true, fn: checkGH},
}

// gitReadOnly lists git subcommands that never write to the work tree or refs;
// the nil entries take any arguments not refused by gitWriteFlags.
var gitReadOnly = map[string]func([]arg) string{
	"status": nil, "log": nil, "diff": nil, "show": nil, "rev-parse": nil,
	"ls-files": nil, "ls-tree": nil, "blame": nil, "shortlog": nil, "describe": nil,
	"merge-base": nil, "cat-file": nil, "show-ref": nil, "rev-list": nil,
	"grep": func(args []arg) string {
		if bundledShortFlag(args, 'O') {
			return "-O is not allowed"
		}
		return refuseFlags(args, "--open-files-in-pager")
	},
	"fetch":    checkGitFetch,
	"branch":   checkGitList,
	"tag":      checkGitList,
	"remote":   firstArgIn(true, "-v", "--verbose", "get-url", "show"),
	"worktree": firstArgIn(false, "list"),
	"stash":    firstArgIn(false, "list", "show"),
	"reflog":   firstArgIn(true, "show"),
	"config":   checkGitConfig,
}

// checkGitFetch allows updating remote-tracking refs: no flag that names a
// program or a config, and no refspec that writes another ref.
func checkGitFetch(args []arg) string {
	if reason := onlyFlags(args, "-p", "--prune", "-t", "--tags", "-n", "--no-tags", "-q", "--quiet", "-v", "--verbose",
		"--all", "--dry-run", "--depth=", "--deepen=", "--unshallow", "--progress", "--no-progress"); reason != "" {
		return reason
	}
	for i, op := range operands(args) {
		remoteURL := i == 0 && (strings.Contains(op, "://") || strings.HasPrefix(op, "git@"))
		if strings.HasPrefix(op, "+") || strings.Contains(op, "::") || (strings.Contains(op, ":") && !remoteURL) {
			return "fetching into a named ref is not allowed"
		}
	}
	return ""
}

// checkGitList allows listing branches or tags; a name without a listing flag would create one.
func checkGitList(args []arg) string {
	patterns := []string{"-l", "--list", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at"}
	if reason := onlyFlags(args, append([]string{"-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "-i", "--ignore-case",
		"--show-current", "--format=", "--sort=", "--column", "--no-column", "--color", "--no-color", "--abbrev=", "--no-abbrev",
		"--contains=", "--no-contains=", "--merged=", "--no-merged=", "--points-at="}, patterns...)...); reason != "" {
		return reason
	}
	listing := slices.ContainsFunc(args, func(a arg) bool {
		name, _, _ := strings.Cut(a.text, "=")
		return slices.Contains(patterns, name)
	})
	if len(operands(args)) > 0 && !listing {
		return "only listing is allowed"
	}
	return ""
}

// checkGitConfig allows reads: one read action, and no flag outside the list.
func checkGitConfig(args []arg) string {
	reads := []string{"--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"}
	if !slices.ContainsFunc(args, func(a arg) bool { return slices.Contains(reads, a.text) }) {
		return "only reading config is allowed"
	}
	return onlyFlags(args, append([]string{"--global", "--local", "--system", "--worktree", "--show-origin", "--show-scope",
		"--name-only", "-z", "--null", "--includes", "--no-includes", "--type=", "--bool", "--int", "--path"}, reads...)...)
}

var gitWriteFlags = []string{"--output", "--ext-diff"}

func checkGit(_ *checker, args []arg) string {
	for len(args) > 0 {
		switch flag := args[0].text; {
		case flag == "-C" && len(args) > 1:
			args = args[2:]
		case flag == "--no-pager" || flag == "-P" || flag == "--no-optional-locks":
			args = args[1:]
		case strings.HasPrefix(flag, "-"):
			return flag + " is not allowed"
		default:
			sub, rest := flag, args[1:]
			extra, ok := gitReadOnly[sub]
			if !ok {
				return "git " + sub + " is not allowed for an orchestrator"
			}
			if reason := refuseFlags(rest, gitWriteFlags...); reason != "" {
				return reason
			}
			if extra != nil {
				return extra(rest)
			}
			return ""
		}
	}
	return ""
}

// ghReadOnly lists gh command groups and the subcommands that only read.
var ghReadOnly = map[string][]string{
	"pr":       {"view", "diff", "checks", "list", "status"},
	"issue":    {"view", "list", "status"},
	"run":      {"view", "list", "watch"},
	"workflow": {"view", "list"},
	"repo":     {"view"},
	"release":  {"view", "list"},
	"search":   nil, // every gh search subcommand reads
	"auth":     {"status"},
}

func checkGH(_ *checker, args []arg) string {
	ops := operands(args)
	if len(ops) == 0 {
		return "a gh command is required"
	}
	if !args[0].literal {
		return "computed gh commands are not allowed"
	}
	group := args[0].text
	if group == "api" {
		return checkGHAPI(args[1:])
	}
	subs, ok := ghReadOnly[group]
	if !ok {
		return "gh " + group + " is not allowed for an orchestrator"
	}
	if subs == nil {
		return ""
	}
	if len(args) < 2 || !args[1].literal || !slices.Contains(subs, args[1].text) {
		return "only gh " + group + " " + strings.Join(subs, "/") + " are allowed; merge pull requests with ao pr merge"
	}
	return ""
}

// checkGHAPI allows GET requests: gh api sends a body, and so a write, with
// any field or input flag.
func checkGHAPI(args []arg) string {
	if hasDynamic(args) {
		return "computed gh api arguments are not allowed"
	}
	for i := 0; i < len(args); i++ {
		name, value, hasValue := ghAPIFlag(args[i].text)
		if name == "" {
			continue
		}
		takesValue, ok := ghAPIFlags[name]
		if !ok {
			return name + " is not allowed; only GET requests without a body are"
		}
		if !takesValue {
			continue
		}
		if !hasValue {
			i++
			if i >= len(args) {
				return name + " needs a value"
			}
			value = args[i].text
		}
		switch name {
		case "--method":
			if !strings.EqualFold(value, "GET") {
				return "only GET requests are allowed"
			}
		case "--header":
			if header, _, _ := strings.Cut(value, ":"); !strings.EqualFold(strings.TrimSpace(header), "Accept") &&
				!strings.EqualFold(strings.TrimSpace(header), "X-GitHub-Api-Version") {
				return "only Accept and X-GitHub-Api-Version headers are allowed"
			}
		}
	}
	return ""
}

// ghAPIFlags are the gh api flags an orchestrator may pass, and whether each takes a value.
var ghAPIFlags = map[string]bool{
	"--method": true, "--header": true, "--jq": true, "--template": true, "--preview": true, "--hostname": true, "--cache": true,
	"--include": false, "--paginate": false, "--slurp": false, "--silent": false, "--verbose": false, "--help": false,
}

// ghAPIFlag reads one flag by its long name. -i takes no value, so others may
// follow it in one argument (-iXGET); any other flag ends the argument.
func ghAPIFlag(text string) (name, value string, hasValue bool) {
	if strings.HasPrefix(text, "--") {
		return strings.Cut(text, "=")
	}
	if len(text) < 2 || text[0] != '-' {
		return "", "", false
	}
	short := strings.TrimLeft(text[1:], "i")
	if short == "" {
		return "--include", "", false
	}
	long := map[byte]string{'X': "--method", 'H': "--header", 'q': "--jq", 't': "--template", 'p': "--preview"}[short[0]]
	if long == "" {
		return "-" + short[:1], "", false
	}
	value = strings.TrimPrefix(short[1:], "=")
	return long, value, value != ""
}

// firstArgIn requires the first argument to be one of allowed, or none when bare is set.
func firstArgIn(bare bool, allowed ...string) func([]arg) string {
	return func(args []arg) string {
		if len(args) == 0 && bare {
			return ""
		}
		if len(args) == 0 || !slices.Contains(allowed, args[0].text) {
			return "only " + strings.Join(allowed, "/") + " is allowed"
		}
		if strings.HasPrefix(args[0].text, "-") && len(args) > 1 {
			return "only " + args[0].text + " alone is allowed"
		}
		return ""
	}
}

// onlyFlags refuses any flag not in allowed. An entry ending in = takes a value in the same argument.
func onlyFlags(args []arg, allowed ...string) string {
	for _, a := range args {
		if a.text == "--" {
			return ""
		}
		if !strings.HasPrefix(a.text, "-") || a.text == "-" {
			continue
		}
		name := a.text
		if flag, _, ok := strings.Cut(a.text, "="); ok {
			name = flag + "="
		}
		if !slices.Contains(allowed, name) {
			return a.text + " is not allowed"
		}
	}
	return ""
}

// checkTest refuses -v and -R, which evaluate a subscript in their operand, and
// a computed argument that could turn out to be one of them.
func checkTest(_ *checker, args []arg) string {
	comparisons := []string{"=", "==", "!=", "-eq", "-ne", "-lt", "-le", "-gt", "-ge"}
	unary := []string{"-n", "-z", "-e", "-f", "-d", "-s", "-r", "-w", "-x", "-L", "-h"}
	for i, a := range args {
		if a.literal {
			if a.text == "-v" || a.text == "-R" {
				return "testing variables is not allowed"
			}
			continue
		}
		operand := i > 0 && args[i-1].literal && (slices.Contains(comparisons, args[i-1].text) || slices.Contains(unary, args[i-1].text))
		compared := i+1 < len(args) && args[i+1].literal && slices.Contains(comparisons, args[i+1].text)
		if !operand && !compared {
			return "a computed argument is allowed only beside an operator"
		}
	}
	return ""
}

// refuseFlags refuses any of flags, alone or as --flag=value / -ovalue. Many
// tools accept a shortened long flag, so any prefix of one is refused too.
func refuseFlags(args []arg, flags ...string) string {
	for _, a := range args {
		if a.text == "--" {
			return ""
		}
		long, _, _ := strings.Cut(a.text, "=")
		for _, flag := range flags {
			if len(long) > 2 && strings.HasPrefix(long, "--") && strings.HasPrefix(flag, long) {
				return flag + " is not allowed"
			}
			if a.text == flag || strings.HasPrefix(a.text, flag+"=") ||
				(len(flag) == 2 && flag[0] == '-' && flag[1] != '-' && strings.HasPrefix(a.text, flag)) {
				return flag + " is not allowed"
			}
		}
	}
	return ""
}

// bundledShortFlag reports a short flag given alone or among others (-uo).
func bundledShortFlag(args []arg, flag byte) bool {
	for _, a := range args {
		if a.text == "--" {
			return false
		}
		if len(a.text) > 1 && a.text[0] == '-' && a.text[1] != '-' && strings.IndexByte(a.text[1:], flag) >= 0 {
			return true
		}
	}
	return false
}

func operands(args []arg) []string {
	var out []string
	flags := true
	for _, a := range args {
		if flags && a.text == "--" {
			flags = false
			continue
		}
		if !flags || !strings.HasPrefix(a.text, "-") || a.text == "-" {
			out = append(out, a.text)
		}
	}
	return out
}

func hasDynamic(args []arg) bool {
	for _, a := range args {
		if !a.literal {
			return true
		}
	}
	return false
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

// systemBinDirs hold the shells an agent's own command wrapper names, such as
// Codex's /bin/zsh -lc.
var systemBinDirs = []string{"/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"}

// windowsShells are the Windows shells a command wrapper may name.
var windowsShells = map[string]bool{
	"pwsh": true, "pwsh.exe": true, "powershell": true, "powershell.exe": true,
	"cmd": true, "cmd.exe": true,
}

// shellWrapper unwraps the shell an agent's command wrapper names.
func (c *checker) shellWrapper(words []*syntax.Word) (string, bool) {
	if inner, ok := posixShellWrapper(words); ok {
		return inner, true
	}
	return c.windowsShellWrapper(words)
}

// isCmdWrapper reports whether words name cmd.exe.
func isCmdWrapper(words []*syntax.Word) bool {
	if len(words) == 0 {
		return false
	}
	name, ok := wordText(words[0])
	if !ok {
		return false
	}
	base := pathpkg.Base(strings.ToLower(strings.ReplaceAll(name, `\`, "/")))
	return base == "cmd" || base == "cmd.exe"
}

// posixShellWrapper unwraps `sh|bash|zsh -c|-lc '<literal>'`.
func posixShellWrapper(words []*syntax.Word) (string, bool) {
	if len(words) != 3 {
		return "", false
	}
	name, ok1 := wordText(words[0])
	flag, ok2 := wordText(words[1])
	inner, ok3 := wordText(words[2])
	if !ok1 || !ok2 || !ok3 {
		return "", false
	}
	if dir := filepath.Dir(name); name != filepath.Base(name) && !slices.Contains(systemBinDirs, dir) {
		// A shell anywhere else could be a script the agent wrote.
		return "", false
	}
	switch filepath.Base(name) {
	case "sh", "bash", "zsh":
	default:
		return "", false
	}
	if flag != "-c" && flag != "-lc" {
		return "", false
	}
	return inner, true
}

// windowsShellWrapper unwraps `pwsh|powershell [-flags] -Command '<literal>'`
// and `cmd [/flags] /c '<literal>'`. Codex runs every Windows shell command
// through one of these, so without unwrapping them the checker only sees the
// shell itself and refuses everything.
func (c *checker) windowsShellWrapper(words []*syntax.Word) (string, bool) {
	if len(words) < 3 {
		return "", false
	}
	name, ok := wordText(words[0])
	if !ok {
		return "", false
	}
	shell := pathpkg.Base(strings.ToLower(strings.ReplaceAll(name, `\`, "/")))
	if !windowsShells[shell] || !c.windowsShellPath(name) {
		return "", false
	}
	rest := words[1:]
	if shell == "cmd" || shell == "cmd.exe" {
		for len(rest) > 0 {
			flag, ok := wordText(rest[0])
			if !ok {
				return "", false
			}
			switch strings.ToLower(flag) {
			case "/d", "/s", "/q":
				rest = rest[1:]
			case "/c":
				script, ok := scriptArg(rest[1:])
				if !ok || strings.ContainsAny(script, "&|<>^%!#;'") {
					return "", false
				}
				return script, true
			default:
				return "", false
			}
		}
		return "", false
	}
	for len(rest) > 0 {
		flag, ok := wordText(rest[0])
		if !ok {
			return "", false
		}
		switch strings.ToLower(flag) {
		case "-noprofile", "-nologo", "-noninteractive":
			rest = rest[1:]
		case "-executionpolicy":
			if len(rest) < 2 {
				return "", false
			}
			if _, ok := wordText(rest[1]); !ok {
				return "", false
			}
			rest = rest[2:]
		case "-command", "-c":
			script, ok := scriptArg(rest[1:])
			if !ok || !powerShellScript(script) {
				return "", false
			}
			return script, true
		default:
			return "", false
		}
	}
	return "", false
}

// windowsShellPath accepts a bare shell name or one under a Windows system
// folder, never one in a writable folder where the agent could put a script.
func (c *checker) windowsShellPath(name string) bool {
	normalized := strings.ToLower(strings.ReplaceAll(name, `\`, "/"))
	dir := pathpkg.Dir(normalized)
	if dir == "." {
		return !strings.Contains(normalized, "/")
	}
	return windowsShellDir(dir) && !c.writable(name)
}

// windowsShellDir reports whether dir is a Windows folder a shell is installed
// in. Components match exactly, so a repository path that merely ends in
// "windows/system32" is not trusted.
func windowsShellDir(dir string) bool {
	parts := strings.Split(dir, "/")
	if len(parts) < 2 || len(parts[0]) != 2 || parts[0][1] != ':' || parts[0] != systemDrive() {
		return false
	}
	switch parts[1] {
	case "windows":
		if len(parts) == 3 && parts[2] == "system32" {
			return true
		}
		return len(parts) == 5 && parts[2] == "system32" && parts[3] == "windowspowershell" && parts[4] == "v1.0"
	case "program files", "program files (x86)":
		if len(parts) < 3 || parts[2] != "powershell" {
			return false
		}
		return len(parts) == 3 || (len(parts) == 4 && versionComponent(parts[3]))
	case "users":
		return len(parts) == 7 && parts[3] == "appdata" && parts[4] == "local" && parts[5] == "microsoft" && parts[6] == "windowsapps"
	}
	return false
}

// versionComponent matches PowerShell's versioned install folders, such as 7,
// 7.4.1 or 7-preview.
func versionComponent(s string) bool {
	if s == "" || s[0] < '0' || s[0] > '9' {
		return false
	}
	for _, r := range s {
		if (r < '0' || r > '9') && r != '.' && r != '-' && (r < 'a' || r > 'z') {
			return false
		}
	}
	return true
}

// systemDrive is the drive Windows is installed on, lower case, read from
// SystemRoot. An unknown drive trusts nothing.
func systemDrive() string {
	root := os.Getenv("SystemRoot")
	if len(root) >= 2 && root[1] == ':' {
		return strings.ToLower(root[:2])
	}
	return ""
}

// scriptArg accepts exactly one literal script argument, the shape Codex sends.
func scriptArg(words []*syntax.Word) (string, bool) {
	if len(words) != 1 {
		return "", false
	}
	return wordText(words[0])
}

// powerShellScript reports whether the bash-based checker can trust its reading
// of script. PowerShell quotes, escapes and aliases differ from bash: script
// blocks, array/here-string literals, backticks, double quotes and backslashes
// are refused, only ASCII with tabs and newlines is read, and cp and mkdir are
// refused because PowerShell rebinds them to other commands.
func powerShellScript(script string) bool {
	if strings.ContainsAny(script, "`@{}\"\\%") {
		return false
	}
	for _, r := range script {
		if r != '\t' && r != '\n' && (r < 0x20 || r > 0x7e) {
			return false
		}
	}
	return !powerShellAlias(script)
}

// powerShellAlias reports a cp or mkdir command, whose PowerShell aliases bind
// arguments differently from the POSIX commands the checker knows.
func powerShellAlias(script string) bool {
	file, err := syntax.NewParser(syntax.Variant(syntax.LangBash)).Parse(strings.NewReader(script), "")
	if err != nil {
		return true
	}
	found := false
	syntax.Walk(file, func(node syntax.Node) bool {
		call, ok := node.(*syntax.CallExpr)
		if !ok || len(call.Args) == 0 {
			return !found
		}
		name, literal := wordText(call.Args[0])
		found = literal && (name == "cp" || name == "mkdir")
		return !found
	})
	return found
}

// protectedVariable names variables that change which program runs or which
// config a read-only tool loads.
func protectedVariable(name string) bool {
	switch name {
	case "PATH", "HOME", "ENV", "BASH_ENV", "IFS", "PS4", "PROMPT_COMMAND", "SHELL",
		"EDITOR", "VISUAL", "PAGER", "NODE_OPTIONS", "SHELLOPTS", "BASHOPTS", "CDPATH",
		"BROWSER", "ZDOTDIR", "FPATH", "NULLCMD", "READNULLCMD", "TMPDIR", "LESSOPEN", "LESSCLOSE":
		return true
	}
	for _, prefix := range []string{"GIT_", "GH_", "XDG_", "LD_", "DYLD_", "BASH_FUNC_", "AO_", "SSH_", "JQ_", "RIPGREP_"} {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return strings.HasSuffix(name, "PAGER")
}

// wordText returns a word's text when it has no expansion, glob or brace list
// the shell would change.
func wordText(word *syntax.Word) (string, bool) {
	if word == nil {
		return "", false
	}
	if word.Lit() == "[" {
		return "[", true
	}
	var b strings.Builder
	for i, part := range word.Parts {
		switch p := part.(type) {
		case *syntax.Lit:
			if strings.ContainsAny(p.Value, "*?[{\\") || (i == 0 && strings.HasPrefix(p.Value, "~")) {
				return p.Value, false
			}
			b.WriteString(p.Value)
		case *syntax.SglQuoted:
			if p.Dollar {
				return "", false
			}
			b.WriteString(p.Value)
		case *syntax.DblQuoted:
			for _, inner := range p.Parts {
				lit, ok := inner.(*syntax.Lit)
				if !ok {
					return "", false
				}
				b.WriteString(lit.Value)
			}
		default:
			return "", false
		}
	}
	return b.String(), true
}
