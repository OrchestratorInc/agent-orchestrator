package sessionmove

import (
	"path"
	"regexp"
	"slices"
	"strings"
)

// FitnessVerdict says whether a session can continue in AO Cloud without
// anything only this computer has.
type FitnessVerdict string

// Verdicts, from fit to unfit; unknown is a verdict that could not be read.
const (
	FitnessOK      FitnessVerdict = "ok"
	FitnessWarn    FitnessVerdict = "warn"
	FitnessBlock   FitnessVerdict = "block"
	FitnessUnknown FitnessVerdict = "unknown"
)

// FitnessSeverity is how much one finding weighs in the verdict.
type FitnessSeverity string

// Severities a finding takes.
const (
	SeverityWarn  FitnessSeverity = "warn"
	SeverityBlock FitnessSeverity = "block"
)

// FitnessSource is where a session's text came from.
type FitnessSource string

// Sources of the text a verdict reads.
const (
	FitnessFromTask       FitnessSource = "task"
	FitnessFromMessage    FitnessSource = "message"
	FitnessFromCommand    FitnessSource = "command"
	FitnessFromFileChange FitnessSource = "file_change"
	FitnessFromTool       FitnessSource = "tool"
	FitnessFromWorktree   FitnessSource = "worktree"
	FitnessFromProject    FitnessSource = "project"
)

// Finding codes, in the order a verdict lists them within a severity.
const (
	FindingOutsideRun     = "outside_run"
	FindingOutsideWrite   = "outside_write"
	FindingLocalKeyFile   = "local_key_file"
	FindingOutsideTask    = "outside_task"
	FindingKeyEnv         = "key_env"
	FindingOutsideRead    = "outside_read"
	FindingEnvFile        = "secret_env_file"
	FindingProjectEnv     = "project_env"
	FindingProjectSymlink = "project_symlink"
	FindingLocalService   = "local_service"
	FindingScheduledStep  = "scheduled_step"
)

var findingOrder = []string{
	FindingOutsideRun, FindingOutsideWrite, FindingLocalKeyFile, FindingOutsideTask, FindingKeyEnv, FindingOutsideRead,
	FindingEnvFile, FindingProjectEnv, FindingProjectSymlink, FindingLocalService, FindingScheduledStep,
}

var findingText = map[string][2]string{
	FindingOutsideRun:     {"Runs scripts or works in folders outside the repository.", "Commit the scripts to the repository, or keep this session on this computer."},
	FindingOutsideWrite:   {"Writes files outside the repository.", "Have it write inside the repository, or keep this session on this computer."},
	FindingLocalKeyFile:   {"Reads a key or credential stored on this computer.", "Add the key to the Cloud project's environment, or keep this session on this computer."},
	FindingOutsideTask:    {"Its task names files outside the repository.", "Commit those files to the repository, or keep this session on this computer."},
	FindingKeyEnv:         {"Uses keys from this computer's environment.", "Add these names to the Cloud project's environment."},
	FindingOutsideRead:    {"Reads files outside the repository.", "Commit the files it needs to the repository."},
	FindingEnvFile:        {"Has secret environment files, which stay on this computer.", "Add the values it needs to the Cloud project's environment."},
	FindingProjectEnv:     {"Gets environment variables from this computer's project settings.", "Add these names to the Cloud project's environment."},
	FindingProjectSymlink: {"Uses files the project links in from this computer.", "Commit what it needs, or keep this session on this computer."},
	FindingLocalService:   {"Talks to a service on this computer or its network.", "Point it at a service the cloud can reach, or keep this session on this computer."},
	FindingScheduledStep:  {"Runs scheduled or background steps, which stop when the session moves.", "Keep this session on this computer to keep them running."},
}

const (
	maxFitnessSamples     = 5
	maxFitnessSampleChars = 160
	// homePlaceholder stands in for a home folder the caller did not give.
	homePlaceholder = "/home-folder"
)

// FitnessEvidence is one thing a finding rests on: a path with the home
// folder written as ~, a variable name, a host or a step.
type FitnessEvidence struct {
	Source FitnessSource
	Sample string
}

// FitnessFinding is one reason a session needs this computer.
type FitnessFinding struct {
	Code     string
	Severity FitnessSeverity
	Summary  string
	Evidence []FitnessEvidence
	Remedy   string
}

// Fitness is a verdict and what it rests on. Touches counts the distinct
// places outside the worktree, and the local services, the session used.
type Fitness struct {
	Verdict  FitnessVerdict
	Findings []FitnessFinding
	Touches  int
}

// FitnessText is one thing a session was told or did.
type FitnessText struct {
	Source FitnessSource
	// Tool names the tool of a FitnessFromTool call, such as Bash, Read or Edit.
	Tool string
	Text string
}

// FitnessScan is what a verdict is computed from.
type FitnessScan struct {
	Worktree string
	// Roots are other folders that hold the same repository, such as the
	// project's own checkout.
	Roots    []string
	Home     string
	DataDir  string
	TempDirs []string
	Texts    []FitnessText
	// SecretEnvFiles are the worktree's secret environment files, repo-relative.
	SecretEnvFiles []string
	// ProjectEnv names the variables the project gives its local sessions.
	ProjectEnv []string
	// Symlinks are the repo-relative paths the project links into each worktree.
	Symlinks []string
}

type pathUse int

const (
	useNamed pathUse = iota
	useRead
	useRun
	useWrite
)

type place int

const (
	placeInside place = iota
	placeHome
	placeElsewhere
)

var systemRoots = []string{
	"/usr", "/bin", "/sbin", "/etc", "/opt", "/lib", "/lib32", "/lib64", "/proc", "/sys", "/run", "/var/run", "/var/lib", "/var/log",
	"/system", "/library", "/applications", "/nix", "/snap", "/private/etc", "/private/var/db",
	"c:/windows", "c:/program files", "c:/program files (x86)", "c:/programdata",
}

var tempRoots = []string{"/tmp", "/private/tmp", "/var/tmp", "/var/folders", "/private/var/folders", "/dev"}

// localRoots are where a path that is neither in the home folder nor a
// system folder is most likely a file on this computer, rather than a URL
// path or an API route a task mentions.
var localRoots = []string{"/users", "/home", "/volumes", "/mnt", "/media", "/srv", "/data", "/root", "/var", "/private", "/workspace", "/workspaces"}

// homeToolDirs hold agents' own state and toolchains, which AO Cloud has its
// own copies of.
var homeToolDirs = []string{
	".ao", ".claude", ".codex", ".gemini", ".cursor", ".agents", ".config/opencode", ".local/share/opencode", ".local/state",
	".local/bin", ".local/share/pnpm", ".local/share/mise", ".cache", ".npm", ".bun", ".nvm", ".cargo", ".rustup", "go",
	".gradle", ".m2", "library/caches", ".pyenv", ".rbenv", ".volta", ".pnpm-store", ".deno", ".yarn", ".asdf",
}

var keyWords = map[string]bool{
	"key": true, "keys": true, "token": true, "tokens": true, "secret": true, "secrets": true, "credential": true, "credentials": true,
	"apikey": true, "password": true, "passwords": true, "passwd": true, "pem": true, "p12": true, "pfx": true, "jks": true, "keystore": true,
}

var keyNames = map[string]bool{
	"id_rsa": true, "id_ed25519": true, "id_ecdsa": true, "id_dsa": true, ".netrc": true, ".pgpass": true, ".npmrc": true, ".pypirc": true,
	".ssh": true, ".aws": true, ".gnupg": true, ".kube": true,
}

// cloudSuppliedEnv are the keys AO Cloud gives a session itself.
var cloudSuppliedEnv = map[string]bool{
	"GITHUB_TOKEN": true, "GH_TOKEN": true, "AO_TOKEN": true, "AO_API_KEY": true, "ANTHROPIC_API_KEY": true, "OPENAI_API_KEY": true,
	"CLAUDE_CODE_OAUTH_TOKEN": true, "GEMINI_API_KEY": true,
}

var keyEnvWords = map[string]bool{"KEY": true, "APIKEY": true, "TOKEN": true, "SECRET": true, "PASSWORD": true, "PASSWD": true, "PAT": true, "CREDENTIAL": true, "CREDENTIALS": true}

// servicePorts are ports a database, queue or local model listens on: a
// loopback address with one of them is a service, not the session's own
// development server.
var servicePorts = map[string]bool{
	"5432": true, "3306": true, "6379": true, "27017": true, "9200": true, "5672": true, "1883": true, "4222": true, "9092": true,
	"8123": true, "1433": true, "11211": true, "2181": true, "9042": true, "8086": true, "5984": true, "7687": true, "6333": true, "11434": true,
}

const pathChars = "[^\\s'\"`;|&<>(){}\\[\\],]"

var textPathPattern = regexp.MustCompile("(?:^|[\\s'\"`=(\\[<,:])((?:~|\\$HOME|\\$\\{HOME\\}|%USERPROFILE%|\\$env:USERPROFILE)[/\\\\]" + pathChars + "*|/[A-Za-z0-9._@+%~-]" + pathChars + "*|[A-Za-z]:[/\\\\]" + pathChars + "*)")

var envRefPattern = regexp.MustCompile(`\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?|%([A-Za-z_][A-Za-z0-9_]*)%|\$env:([A-Za-z_][A-Za-z0-9_]*)|\benv\.([A-Za-z_][A-Za-z0-9_]*)|\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b`)

var servicePattern = regexp.MustCompile(`(?i)(localhost|127\.0\.0\.1|host\.docker\.internal|\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}|\b192\.168\.\d{1,3}\.\d{1,3}|\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|[a-z0-9][a-z0-9-]*\.local)(?::(\d{2,5}))?`)

var databaseURLPattern = regexp.MustCompile(`(?i)\b(?:postgres|postgresql|mysql|mariadb|redis|rediss|mongodb|mongodb\+srv|amqp|amqps|mqtt|nats|kafka|clickhouse)://`)

var scheduledTextPattern = regexp.MustCompile(`(?i)\b(crontab|cron job|cron|launchd|launchctl|systemd timer|scheduled task|task scheduler|every (?:night|morning|evening|day|weekday|hour|week|month|\d+\s*(?:minutes?|mins?|hours?|hrs?|days?))|(?:daily|nightly|hourly|weekly) at \d{1,2}(?::\d{2})?\s*(?:am|pm)?)\b`)

var sleepLoopPattern = regexp.MustCompile(`\bwhile\s+(?:true\b|:)[\s\S]*\bsleep\b`)

var shells = map[string]bool{"bash": true, "sh": true, "zsh": true, "fish": true, "dash": true, "ksh": true}

var interpreters = map[string]bool{
	"python": true, "python3": true, "node": true, "ruby": true, "perl": true, "php": true, "deno": true, "bun": true, "tsx": true,
	"ts-node": true, "uv": true, "poetry": true, "pwsh": true, "powershell": true, "osascript": true, "rscript": true, "julia": true, "lua": true,
	"go": true, "npx": true, "pipenv": true,
}

var wrappers = map[string]bool{"sudo": true, "time": true, "exec": true, "env": true, "command": true, "nice": true, "caffeinate": true, "nohup": true, "xargs": true}

var databaseClients = map[string]bool{
	"psql": true, "pg_dump": true, "pg_restore": true, "mysql": true, "mysqldump": true, "redis-cli": true, "mongosh": true, "mongo": true,
	"clickhouse-client": true, "cqlsh": true, "sqlcmd": true,
}

var schedulers = map[string]bool{"crontab": true, "launchctl": true, "schtasks": true, "at": true, "systemd-run": true}

var writers = map[string]bool{"tee": true, "mkdir": true, "touch": true, "rm": true, "rmdir": true, "truncate": true}

var copiers = map[string]bool{"cp": true, "mv": true, "rsync": true, "scp": true, "install": true, "ln": true}

var shellTools = map[string]bool{"bash": true, "shell": true, "exec_command": true, "local_shell": true, "run_terminal_cmd": true, "terminal": true, "command": true, "execute": true, "run_command": true}

var editTools = map[string]bool{
	"write": true, "edit": true, "multiedit": true, "notebookedit": true, "apply_patch": true, "create": true, "str_replace_editor": true,
	"write_file": true, "edit_file": true, "patch": true, "str_replace": true,
}

type scanner struct {
	in      FitnessScan
	home    string
	inside  []string
	found   map[string]*FitnessFinding
	seen    map[string]bool
	touched map[string]bool
	keyEnv  map[string]FitnessSource
}

// ScanFitness decides whether a session can continue in AO Cloud from what
// it was told and did, and from the files and settings only this computer
// has. It reads nothing itself.
func ScanFitness(in FitnessScan) Fitness {
	if in.Home == "" {
		in.Home = homePlaceholder
	}
	s := &scanner{in: in, home: cleanPath(in.Home), found: map[string]*FitnessFinding{}, seen: map[string]bool{}, touched: map[string]bool{}, keyEnv: map[string]FitnessSource{}}
	for _, root := range slices.Concat([]string{in.Worktree, in.DataDir}, in.Roots, in.TempDirs, tempRoots) {
		if root = cleanPath(root); root != "" && root != "." && root != "/" {
			s.inside = append(s.inside, root)
		}
	}
	for _, text := range in.Texts {
		s.scanText(text)
	}
	s.addSettings()
	return s.result()
}

func (s *scanner) scanText(text FitnessText) {
	body := strings.ReplaceAll(text.Text, "file://", " ")
	switch text.Source {
	case FitnessFromCommand:
		s.scanCommand(body, text.Source)
	case FitnessFromFileChange:
		for _, raw := range textPaths(body) {
			s.usePath(raw, useWrite, text.Source)
		}
	case FitnessFromTool:
		s.scanTool(text.Tool, body)
	default:
		for _, raw := range textPaths(body) {
			s.usePath(raw, useNamed, text.Source)
		}
		for _, match := range scheduledTextPattern.FindAllString(body, -1) {
			s.add(FindingScheduledStep, SeverityWarn, text.Source, strings.ToLower(strings.Join(strings.Fields(match), " ")))
		}
		s.scanServices(body, text.Source, databaseURLPattern.MatchString(body))
	}
	s.scanEnv(body, text.Source)
}

func (s *scanner) scanTool(tool, body string) {
	name := strings.ToLower(strings.TrimSpace(tool))
	if shellTools[name] {
		s.scanCommand(body, FitnessFromTool)
		return
	}
	use := useRead
	if editTools[name] {
		use = useWrite
	}
	for _, raw := range textPaths(body) {
		s.usePath(raw, use, FitnessFromTool)
	}
}

func (s *scanner) scanCommand(command string, source FitnessSource) {
	if sleepLoopPattern.MatchString(command) {
		s.add(FindingScheduledStep, SeverityWarn, source, "while true … sleep")
	}
	s.scanServices(command, source, databaseURLPattern.MatchString(command))
	for _, segment := range splitSegments(command) {
		s.scanSegment(shellWords(segment), source)
	}
}

func (s *scanner) scanSegment(words []string, source FitnessSource) {
	rest := make([]string, 0, len(words))
	for i := 0; i < len(words); i++ {
		target, ok := redirectTarget(words[i])
		if !ok {
			rest = append(rest, words[i])
			continue
		}
		use := useWrite
		if strings.HasPrefix(strings.TrimLeft(words[i], "0123456789&"), "<") {
			use = useRead
		}
		if target == "" && i+1 < len(words) {
			i++
			target = words[i]
		}
		if !strings.HasPrefix(target, "&") {
			s.usePath(target, use, source)
		}
	}
	for len(rest) > 0 && (isAssignment(rest[0]) || wrappers[programName(rest[0])]) {
		if programName(rest[0]) == "nohup" {
			s.add(FindingScheduledStep, SeverityWarn, source, "nohup")
		}
		rest = rest[1:]
	}
	if len(rest) == 0 {
		return
	}
	program, args := rest[0], rest[1:]
	base := programName(program)
	if pathLike(program) {
		s.usePath(program, useRun, source)
	}
	if schedulers[base] || (base == "systemctl" && slices.ContainsFunc(args, func(a string) bool { return a == "enable" || a == "--user" || a == "start" })) {
		s.add(FindingScheduledStep, SeverityWarn, source, base)
	}
	if databaseClients[base] {
		s.scanServices(strings.Join(args, " "), source, true)
	}
	plain := nonFlags(args)
	switch {
	case base == "cd" || base == "pushd" || base == "source" || base == ".":
		s.runFirst(plain, source)
		return
	case shells[base]:
		for i, arg := range args {
			if (arg == "-c" || arg == "-lc" || arg == "-ic") && i+1 < len(args) {
				s.scanCommand(args[i+1], source)
				return
			}
		}
		s.runFirst(plain, source)
		return
	case interpreters[base]:
		s.runFirst(plain, source)
		return
	case writers[base]:
		s.useAll(plain, useWrite, source)
		return
	case copiers[base]:
		if len(plain) > 0 {
			s.useAll(plain[:len(plain)-1], useRead, source)
			s.usePath(plain[len(plain)-1], useWrite, source)
		}
		return
	case base == "tar":
		s.scanTar(args, source)
		return
	case base == "zip" && len(plain) > 0:
		s.usePath(plain[0], useWrite, source)
		s.useAll(plain[1:], useRead, source)
		return
	}
	s.scanArgs(base, args, source)
}

func (s *scanner) scanArgs(base string, args []string, source FitnessSource) {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if (arg == "-o" || arg == "--output" || arg == "--output-document" || (base == "wget" && arg == "-O")) && i+1 < len(args) {
			i++
			s.usePath(args[i], useWrite, source)
			continue
		}
		key, value, ok := strings.Cut(arg, "=")
		switch {
		case ok && (key == "of" || key == "--output" || key == "--out" || key == "--output-file"):
			s.usePath(value, useWrite, source)
		case ok:
			s.usePath(value, useRead, source)
		default:
			s.usePath(arg, useRead, source)
		}
	}
}

func (s *scanner) scanTar(args []string, source FitnessSource) {
	creates := false
	for i := 0; i < len(args); i++ {
		arg := args[i]
		cluster := (i == 0 || strings.HasPrefix(arg, "-")) && !strings.HasPrefix(arg, "--")
		if !cluster {
			if !strings.HasPrefix(arg, "-") {
				s.usePath(arg, useRead, source)
			}
			continue
		}
		flags := strings.TrimPrefix(arg, "-")
		if arg == "-C" && i+1 < len(args) {
			i++
			s.usePath(args[i], useRead, source)
			continue
		}
		creates = creates || strings.ContainsAny(flags, "cru")
		if strings.HasSuffix(flags, "f") && i+1 < len(args) {
			i++
			use := useRead
			if creates {
				use = useWrite
			}
			s.usePath(args[i], use, source)
		}
	}
}

// runFirst records the script a runner runs, past any runner it hands off
// to (npx tsx script.ts, uv run script.py), and reads the rest.
func (s *scanner) runFirst(words []string, source FitnessSource) {
	for i, word := range words {
		if interpreters[programName(word)] && !pathLike(word) {
			continue
		}
		s.usePath(word, useRun, source)
		s.useAll(words[i+1:], useRead, source)
		return
	}
}

func (s *scanner) useAll(words []string, use pathUse, source FitnessSource) {
	for _, word := range words {
		s.usePath(word, use, source)
	}
}

// usePath records one path the session used, if it lies outside what a move
// carries and what AO Cloud has.
func (s *scanner) usePath(raw string, use pathUse, source FitnessSource) {
	raw = trimPath(raw)
	if !pathLike(raw) {
		return
	}
	abs, where := s.classify(raw)
	if where == placeInside || (where == placeElsewhere && (use == useNamed || use == useRead) && !likelyLocal(abs)) {
		return
	}
	s.touched[strings.ToLower(cleanPath(abs))] = true
	sample := s.display(abs)
	switch {
	case keyLike(abs) && use != useWrite:
		s.add(FindingLocalKeyFile, SeverityBlock, source, sample)
	case use == useRun:
		s.add(FindingOutsideRun, SeverityBlock, source, sample)
	case use == useWrite:
		s.add(FindingOutsideWrite, SeverityBlock, source, sample)
	case use == useRead:
		s.add(FindingOutsideRead, SeverityWarn, source, sample)
	case where == placeHome:
		s.add(FindingOutsideTask, SeverityBlock, source, sample)
	default:
		s.add(FindingOutsideTask, SeverityWarn, source, sample)
	}
}

// scanServices records the services on this computer or its network a text
// names. A loopback address counts only with a service's port unless
// database says the text is a database's.
func (s *scanner) scanServices(text string, source FitnessSource, database bool) {
	for _, loc := range servicePattern.FindAllStringSubmatchIndex(text, -1) {
		host := strings.ToLower(text[loc[2]:loc[3]])
		port := ""
		if loc[4] >= 0 {
			port = text[loc[4]:loc[5]]
		}
		local := strings.HasSuffix(host, ".local")
		switch {
		case local && !hostBoundary(text, loc[2], loc[1]):
			continue
		case !local && loc[2] > 0 && isWordByte(text[loc[2]-1]):
			continue
		case (host == "localhost" || host == "127.0.0.1") && !database && !servicePorts[port]:
			continue
		}
		sample := strings.ToLower(text[loc[2]:loc[1]])
		s.touched["service:"+sample] = true
		s.add(FindingLocalService, SeverityWarn, source, sample)
	}
}

func (s *scanner) scanEnv(text string, source FitnessSource) {
	for _, match := range envRefPattern.FindAllStringSubmatch(text, -1) {
		name := ""
		for _, group := range match[1:] {
			if group != "" {
				name = group
				break
			}
		}
		if name == "" || !keyLikeEnv(name) || cloudSuppliedEnv[name] {
			continue
		}
		if _, ok := s.keyEnv[name]; !ok {
			s.keyEnv[name] = source
		}
	}
}

// addSettings adds what the worktree and the project's settings keep on this
// computer, and weighs the keys the session uses against them.
func (s *scanner) addSettings() {
	project := map[string]bool{}
	for _, name := range s.in.ProjectEnv {
		if !strings.HasPrefix(name, "AO_") {
			project[name] = true
		}
	}
	keys := make([]string, 0, len(s.keyEnv))
	for name := range s.keyEnv {
		keys = append(keys, name)
	}
	slices.Sort(keys)
	for _, name := range keys {
		severity := SeverityWarn
		if project[name] || len(s.in.SecretEnvFiles) > 0 {
			severity = SeverityBlock
		}
		s.add(FindingKeyEnv, severity, s.keyEnv[name], name)
	}
	for _, file := range sortedUnique(s.in.SecretEnvFiles) {
		s.add(FindingEnvFile, SeverityWarn, FitnessFromWorktree, file)
	}
	names := make([]string, 0, len(project))
	for name := range project {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		s.add(FindingProjectEnv, SeverityWarn, FitnessFromProject, name)
	}
	for _, link := range sortedUnique(s.in.Symlinks) {
		s.add(FindingProjectSymlink, SeverityWarn, FitnessFromProject, link)
	}
}

func (s *scanner) add(code string, severity FitnessSeverity, source FitnessSource, sample string) {
	sample = clipSample(sample)
	f := s.found[code]
	if f == nil {
		text := findingText[code]
		f = &FitnessFinding{Code: code, Severity: severity, Summary: text[0], Remedy: text[1]}
		s.found[code] = f
	}
	if severity == SeverityBlock {
		f.Severity = SeverityBlock
	}
	key := code + "\x00" + sample
	if s.seen[key] || len(f.Evidence) >= maxFitnessSamples {
		return
	}
	s.seen[key] = true
	f.Evidence = append(f.Evidence, FitnessEvidence{Source: source, Sample: sample})
}

func (s *scanner) result() Fitness {
	out := Fitness{Verdict: FitnessOK, Touches: len(s.touched)}
	for _, severity := range []FitnessSeverity{SeverityBlock, SeverityWarn} {
		for _, code := range findingOrder {
			if f := s.found[code]; f != nil && f.Severity == severity {
				out.Findings = append(out.Findings, *f)
			}
		}
	}
	if len(out.Findings) > 0 {
		out.Verdict = FitnessWarn
		if out.Findings[0].Severity == SeverityBlock {
			out.Verdict = FitnessBlock
		}
	}
	return out
}

// classify resolves a path a session used and says where it is: inside what
// a move carries or AO Cloud has, in the home folder, or elsewhere on this
// computer.
func (s *scanner) classify(raw string) (string, place) {
	abs := s.expand(raw)
	if abs == "" {
		return "", placeInside
	}
	clean := cleanPath(abs)
	for _, root := range s.inside {
		if under(clean, root) {
			return abs, placeInside
		}
	}
	if under(clean, s.home) {
		rel := strings.ToLower(strings.TrimPrefix(strings.TrimPrefix(clean, s.home), "/"))
		for _, dir := range homeToolDirs {
			if under(rel, dir) {
				return abs, placeInside
			}
		}
		return abs, placeHome
	}
	lower := strings.ToLower(clean)
	for _, root := range systemRoots {
		if under(lower, root) {
			return abs, placeInside
		}
	}
	return abs, placeElsewhere
}

// expand writes out a path's home folder; it returns "" for a relative path,
// which is the worktree's.
func (s *scanner) expand(raw string) string {
	for _, prefix := range []string{"~", "$HOME", "${HOME}", "%USERPROFILE%", "$env:USERPROFILE"} {
		if rest, ok := strings.CutPrefix(raw, prefix); ok && (rest == "" || rest[0] == '/' || rest[0] == '\\') {
			return strings.TrimRight(s.in.Home, `/\`) + rest
		}
	}
	if strings.HasPrefix(raw, "/") || driveLetter(raw) {
		return raw
	}
	return ""
}

// display writes a path with the home folder as ~.
func (s *scanner) display(abs string) string {
	home := strings.TrimRight(s.in.Home, `/\`)
	if len(abs) >= len(home) && strings.EqualFold(abs[:len(home)], home) && (len(abs) == len(home) || abs[len(home)] == '/' || abs[len(home)] == '\\') {
		return "~" + abs[len(home):]
	}
	return abs
}

func textPaths(text string) []string {
	matches := textPathPattern.FindAllStringSubmatch(text, -1)
	out := make([]string, 0, len(matches))
	for _, match := range matches {
		out = append(out, match[1])
	}
	return out
}

func pathLike(word string) bool {
	if (strings.HasPrefix(word, "/") && len(word) > 1 && word[1] != '/') || driveLetter(word) {
		return true
	}
	for _, prefix := range []string{"~/", "~\\", "$HOME/", "${HOME}/", "%USERPROFILE%\\", "%USERPROFILE%/", "$env:USERPROFILE\\"} {
		if strings.HasPrefix(word, prefix) {
			return true
		}
	}
	return false
}

func likelyLocal(abs string) bool {
	if driveLetter(abs) {
		return true
	}
	lower := strings.ToLower(cleanPath(abs))
	return slices.ContainsFunc(localRoots, func(root string) bool { return under(lower, root) })
}

func driveLetter(word string) bool {
	return len(word) > 2 && ((word[0] >= 'A' && word[0] <= 'Z') || (word[0] >= 'a' && word[0] <= 'z')) && word[1] == ':' && (word[2] == '\\' || word[2] == '/')
}

// cleanPath cleans a path to slashes; a Windows path, whose case does not
// matter, is lower-cased.
func cleanPath(p string) string {
	if p == "" {
		return ""
	}
	p = path.Clean(strings.ReplaceAll(p, "\\", "/"))
	if driveLetter(p + "/") {
		return strings.ToLower(p)
	}
	return p
}

func under(p, root string) bool {
	return root != "" && (p == root || strings.HasPrefix(p, strings.TrimSuffix(root, "/")+"/"))
}

func trimPath(raw string) string {
	return strings.TrimRight(strings.Trim(raw, "'\"`("), ".,:;!?)]}'\"`/\\")
}

func keyLike(abs string) bool {
	for _, segment := range strings.Split(strings.ToLower(strings.ReplaceAll(abs, "\\", "/")), "/") {
		if keyNames[segment] || IsSecretEnvFileName(segment) {
			return true
		}
		for _, word := range strings.FieldsFunc(segment, func(r rune) bool { return r == '.' || r == '_' || r == '-' }) {
			if keyWords[word] {
				return true
			}
		}
	}
	return false
}

func keyLikeEnv(name string) bool {
	if strings.ToUpper(name) != name || !strings.Contains(name, "_") {
		return false
	}
	return slices.ContainsFunc(strings.Split(name, "_"), func(word string) bool { return keyEnvWords[word] })
}

func hostBoundary(text string, start, end int) bool {
	before := start == 0 || strings.ContainsRune(" \t\n'\"`(@=", rune(text[start-1])) || (start >= 2 && text[start-2:start] == "//")
	after := end == len(text) || strings.ContainsRune(" \t\n'\"`):/", rune(text[end]))
	return before && after
}

func isWordByte(b byte) bool {
	return b == '_' || b == '-' || b == '.' || (b >= '0' && b <= '9') || (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func clipSample(sample string) string {
	sample = strings.TrimSpace(sample)
	if len(sample) <= maxFitnessSampleChars {
		return sample
	}
	cut := maxFitnessSampleChars
	for cut > 0 && (sample[cut]&0xC0) == 0x80 {
		cut--
	}
	return sample[:cut] + "…"
}

func sortedUnique(values []string) []string {
	out := slices.Clone(values)
	slices.Sort(out)
	return slices.Compact(out)
}

func programName(word string) string {
	word = strings.ToLower(strings.ReplaceAll(word, "\\", "/"))
	if i := strings.LastIndexByte(word, '/'); i >= 0 {
		word = word[i+1:]
	}
	for _, suffix := range []string{".exe", ".cmd", ".bat"} {
		word = strings.TrimSuffix(word, suffix)
	}
	if strings.HasPrefix(word, "python3.") {
		return "python3"
	}
	return word
}

func isAssignment(word string) bool {
	name, _, ok := strings.Cut(word, "=")
	if !ok || name == "" {
		return false
	}
	for i, r := range name {
		if r != '_' && (r < 'A' || r > 'Z') && (r < 'a' || r > 'z') && (i == 0 || r < '0' || r > '9') {
			return false
		}
	}
	return true
}

func nonFlags(args []string) []string {
	out := make([]string, 0, len(args))
	for _, arg := range args {
		if !strings.HasPrefix(arg, "-") && arg != "run" && arg != "exec" {
			out = append(out, arg)
		}
	}
	return out
}

// redirectTarget reports a shell redirection and its target, which is ""
// when the target is the next word. A here-document has none.
func redirectTarget(word string) (string, bool) {
	rest := strings.TrimLeft(word, "0123456789&")
	switch {
	case strings.HasPrefix(rest, "<<"):
		return "&", true
	case strings.HasPrefix(rest, ">") || strings.HasPrefix(rest, "<"):
		return strings.TrimLeft(rest, "<>|"), true
	}
	return "", false
}

// splitSegments splits a command at the shell's separators, outside quotes.
func splitSegments(command string) []string {
	var out []string
	var current strings.Builder
	flush := func() {
		if strings.TrimSpace(current.String()) != "" {
			out = append(out, current.String())
		}
		current.Reset()
	}
	var quote byte
	for i := 0; i < len(command); i++ {
		c := command[i]
		switch {
		case quote != 0:
			if c == quote {
				quote = 0
			}
			current.WriteByte(c)
		case c == '\'' || c == '"':
			quote = c
			current.WriteByte(c)
		case c == '\n' || c == ';' || c == '|' || c == '(' || c == ')' || c == '`':
			flush()
		case c == '&' && !redirectAmpersand(command, i):
			flush()
		case c == '$' && i+1 < len(command) && command[i+1] == '(':
			flush()
			i++
		default:
			current.WriteByte(c)
		}
	}
	flush()
	return out
}

// redirectAmpersand reports an & that is part of a redirection, such as
// 2>&1 or &>, rather than a separator.
func redirectAmpersand(command string, i int) bool {
	return (i > 0 && (command[i-1] == '>' || command[i-1] == '<')) || (i+1 < len(command) && command[i+1] == '>')
}

// shellWords splits one command into its words, without their quotes. A
// backslash escapes only a space or a quote, so Windows paths stay whole.
func shellWords(segment string) []string {
	var words []string
	var current strings.Builder
	inWord := false
	var quote byte
	for i := 0; i < len(segment); i++ {
		c := segment[i]
		switch {
		case quote != 0:
			if c == quote {
				quote = 0
			} else {
				current.WriteByte(c)
			}
		case c == '\'' || c == '"':
			quote, inWord = c, true
		case c == '\\' && i+1 < len(segment) && strings.ContainsRune(" \t'\"", rune(segment[i+1])):
			i++
			current.WriteByte(segment[i])
			inWord = true
		case c == ' ' || c == '\t' || c == '\r':
			if inWord {
				words = append(words, current.String())
				current.Reset()
				inWord = false
			}
		default:
			current.WriteByte(c)
			inWord = true
		}
	}
	if inWord {
		words = append(words, current.String())
	}
	return words
}
