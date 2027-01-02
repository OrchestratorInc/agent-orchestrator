package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/pkg/skillbridge"
)

const configCopyVersion = 1

// configCopy is the file `ao config export` writes. Its types are the allow list: a setting they do not name never leaves the computer.
type configCopy struct {
	Version   int             `json:"version"`
	Settings  copiedSettings  `json:"settings"`
	Projects  []copiedProject `json:"projects"`
	NotCopied []string        `json:"notCopied"`
}

// copiedSettings are the keys of GET /settings that a copy carries; settingsNotCopied names the others.
type copiedSettings struct {
	DefaultSessionMode        string                           `json:"defaultSessionMode,omitempty"`
	OrchestratorMode          string                           `json:"orchestratorMode,omitempty"`
	OrchestratorNotifications *copiedOrchestratorNotifications `json:"orchestratorNotifications,omitempty"`
	VersionRefresh            *bool                            `json:"versionRefresh,omitempty"`
	AccountHandoff            *bool                            `json:"accountHandoff,omitempty"`
	CommitAttribution         *bool                            `json:"commitAttribution,omitempty"`
	SkillSharing              *bool                            `json:"skillSharing,omitempty"`
	BackgroundCI              *bool                            `json:"backgroundCi,omitempty"`
	ArchiveOnMerge            *bool                            `json:"archiveOnMerge,omitempty"`
	MoreArtifacts             *bool                            `json:"moreArtifacts,omitempty"`
	TestSuite                 *bool                            `json:"testSuite,omitempty"`
	StandaloneDefault         standaloneDefaultDTO             `json:"standaloneDefault,omitzero"`
	HarnessDefaults           map[string]copiedHarnessDefault  `json:"harnessDefaults,omitempty"`
}

type copiedOrchestratorNotifications struct {
	NeedsYou bool `json:"needsYou"`
	Routines bool `json:"routines"`
}

type copiedHarnessDefault struct {
	DisabledModels []string `json:"disabledModels,omitempty"`
	Permissions    string   `json:"permissions,omitempty"`
	DefaultModel   string   `json:"defaultModel,omitempty"`
	DefaultEffort  string   `json:"defaultEffort,omitempty"`
}

// settingsNotCopied says why a key of GET /settings stays behind. A new setting goes here or in copiedSettings.
var settingsNotCopied = map[string]string{
	"chatHarnesses":          "not a setting",
	"client":                 "not a setting",
	"localEnabled":           "not a setting",
	"cloudEnabled":           "not a setting",
	"cloudControlPlaneUrl":   "not a setting",
	"trackerIntakeEnabled":   "not a setting",
	"chatHibernationEnabled": "a developer switch that resets when Orchestrator starts",
	"notificationsRevamp":    "the app keeps it in step with its own switch",
	"newAgentsHost":          "it names a machine that computer uses",
	"computerUse":            "it needs that computer's screen and Cua Driver",
	"claudeInChrome":         "it needs that computer's Chrome",
	"browserScripts":         "it needs that computer's desktop app",
	"sessionRetentionDays":   "it deletes archived sessions for good",
	"localOnly":              "it is that computer's own choice for privacy",
	"localOnlyForced":        "that computer's environment sets it",
}

// settingRoutes says how to save each key of copiedSettings. An empty field sends the value itself as the body.
var settingRoutes = []struct{ key, method, path, field string }{
	{"defaultSessionMode", http.MethodPatch, "settings/session-interface", "defaultSessionMode"},
	{"orchestratorMode", http.MethodPatch, "settings/orchestrator-mode", "mode"},
	{"orchestratorNotifications", http.MethodPatch, "settings/orchestrator-notifications", ""},
	{"versionRefresh", http.MethodPatch, "settings/version-refresh", "enabled"},
	{"accountHandoff", http.MethodPatch, "settings/account-handoff", "enabled"},
	{"commitAttribution", http.MethodPatch, "settings/commit-attribution", "enabled"},
	{"skillSharing", http.MethodPatch, "settings/skill-sharing", "enabled"},
	{"backgroundCi", http.MethodPatch, "settings/background-ci", "enabled"},
	{"archiveOnMerge", http.MethodPatch, "settings/archive-on-merge", "enabled"},
	{"moreArtifacts", http.MethodPatch, "settings/more-artifacts", "enabled"},
	{"testSuite", http.MethodPatch, "settings/test-suite", "enabled"},
	{"standaloneDefault", http.MethodPut, "settings/standalone-default", ""},
}

type copiedProject struct {
	Name     string              `json:"name"`
	Repo     string              `json:"repo"`
	Config   copiedProjectConfig `json:"config"`
	Identity copiedIdentity      `json:"identity,omitzero"`
}

type copiedIdentity struct {
	Name  string `json:"name,omitempty"`
	Color string `json:"color,omitempty"`
	SetUp bool   `json:"setUp,omitempty"`
}

// copiedProjectConfig are the keys of a project's config that a copy carries; projectConfigNotCopied names the others.
type copiedProjectConfig struct {
	CanonicalRepoURL      string               `json:"canonicalRepoURL,omitempty"`
	DefaultBranch         string               `json:"defaultBranch,omitempty"`
	SessionPrefix         string               `json:"sessionPrefix,omitempty"`
	Symlinks              []string             `json:"symlinks,omitempty"`
	PostCreate            []string             `json:"postCreate,omitempty"`
	PreRemove             []string             `json:"preRemove,omitempty"`
	AgentRules            string               `json:"agentRules,omitempty"`
	AgentRulesFile        string               `json:"agentRulesFile,omitempty"`
	OrchestratorRules     string               `json:"orchestratorRules,omitempty"`
	OrchestratorRulesFile string               `json:"orchestratorRulesFile,omitempty"`
	ReviewerRules         string               `json:"reviewerRules,omitempty"`
	ReviewerRulesFile     string               `json:"reviewerRulesFile,omitempty"`
	AgentConfig           agentConfig          `json:"agentConfig,omitzero"`
	Worker                roleOverride         `json:"worker,omitzero"`
	Orchestrator          roleOverride         `json:"orchestrator,omitzero"`
	Reviewers             []reviewerConfig     `json:"reviewers,omitempty"`
	ContainerReap         *containerReapConfig `json:"containerReap,omitempty"`
	AutoReview            bool                 `json:"autoReview,omitempty"`
	ReviewQuestionOff     bool                 `json:"reviewQuestionOff,omitempty"`
	TerminateOnPRMerge    *bool                `json:"terminateOnPrMerge,omitempty"`
	AutoInjectCI          *bool                `json:"autoInjectCI,omitempty"`
	AutoInjectReview      *bool                `json:"autoInjectReview,omitempty"`
	AutoInjectConflicts   *bool                `json:"autoInjectConflicts,omitempty"`
	WorkersRequestReview  bool                 `json:"workersRequestReview,omitempty"`
	BrowserTemporary      bool                 `json:"browserTemporary,omitempty"`
	Attribution           *attributionConfig   `json:"attribution,omitempty"`
	DoneReports           string               `json:"doneReports,omitempty"`
	SilentWorkers         string               `json:"silentWorkers,omitempty"`
	Digest                *digestConfig        `json:"digest,omitempty"`
}

// projectConfigNotCopied says why a key of a project's config stays behind. A new key goes here or in copiedProjectConfig.
var projectConfigNotCopied = map[string]string{
	"env":           "its values may be secrets",
	"trackerIntake": "two machines would start work on the same issues",
	"routines":      "they would run on both machines",
	"paused":        "it is what the project is doing now, not a setting",
	"retention":     "it deletes reports for good",
	"identity":      "its name and color go in the project's identity; an objective would run on both machines",
}

// Unlike redactTriage, these leave a rule such as "a token must never reach the log" alone.
var (
	copiedSecret = regexp.MustCompile(`(?i)(?:token|secret|passwd|password|passphrase|api[_-]?key|private[_-]?key|credentials?)[a-z0-9_-]*["'\\]*\s*[:=]\s*["'\\]*[^\s"'\\$<{]` +
		`|--?(?:token|secret|password|api-key)\s+["']?[^\s"'$<{-]` +
		`|--pass\s+["']?[^\s"'$<{-]` +
		`|\bpass(?:word|phrase)\s+is\s+(?:["'` + "`" + `][^\s"'` + "`" + `$<{]{3,}["'` + "`" + `]|(?:[^\s$<{]*[a-z][^\s]*\d|\d[^\s]*[a-z])[^\s.,;)]*(?:$|[.,;)\r\n]))` +
		`|\b(?:echo|printf)\s+(?:-[a-z]+\s+)*(?:["']?%s(?:\\n)?["']?\s+)?["']?[^\s"'$<{%` + "`" + `-][^|\n]*\|[^|;&\n]*--(?:password-stdin|with-token)` +
		`|--(?:password-stdin|with-token)\b[^|;&\n]*<<<\s*["']?[^\s"'$<{` + "`" + `]` +
		`|\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{12,}` +
		`|\b(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|npm_|akia|asia|aiza|eyj)[a-z0-9_-]{12,}` +
		`|-----begin|hooks\.slack\.com/(?:services|triggers|workflows)/|discord(?:app)?\.com/api/webhooks/|webhook\.office\.com/webhook|hooks\.zapier\.com/hooks/|https?://[^\s/@]+@|[a-z][a-z0-9+.-]*://[^\s/@]+:[^\s/@]*@`)
	copiedLongToken  = regexp.MustCompile(`[A-Za-z0-9+_=-]{32,}`)
	copiedPlainToken = regexp.MustCompile(`\b(?:[a-z0-9]{40,}|[A-Z0-9]{40,})\b`)
	// Commits and image digests look the same, so this is a secret only as a key's value or after a login.
	copiedHexKey = regexp.MustCompile(`(?i)^(?:[0-9a-f]{32,}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`)
	copiedValue  = regexp.MustCompile(`([A-Za-z0-9_.-]+)["'\\]*\s*([=:])\s*["'\\]*([^\s"'\\,;&|)=][^\s"'\\,;&|)]*)`)
	// A whole line or field: "all tests must pass: run them" is none.
	copiedPassField = regexp.MustCompile(`(?im)(?:^|["'{,])\s*(?:-\s+)?(?:[a-z0-9_.-]*[_.-])?pass["']?\s*:\s*["']?([^\s"',}]+)["']?\s*(?:$|[,}])`)
	plainValue      = regexp.MustCompile(`(?i)^(?:\d{1,3}|true|false|yes|no|on|off)$`)
	copiedLocalPath = regexp.MustCompile(`(?i)/users/[^/\s]|/home/[^/\s]|/volumes/|/opt/homebrew|\b[a-z]:\\|^(?:/|file:)`)
)

// unsafeToCopy says why text must stay on this computer, or "".
func unsafeToCopy(text string) string {
	if copiedSecret.MatchString(text) || secretByName(text) || literalLogin(text) {
		return "it may hold a secret"
	}
	for _, token := range copiedPlainToken.FindAllString(text, -1) {
		if strings.ContainsAny(token, "0123456789") && !copiedHexKey.MatchString(token) {
			return "it may hold a secret"
		}
	}
	for _, token := range copiedLongToken.FindAllString(text, -1) {
		digits, upper, lower := strings.ContainsAny(token, "0123456789"), strings.ToLower(token) != token, strings.ToUpper(token) != token
		if digits && upper && lower {
			return "it may hold a secret"
		}
	}
	home, _ := os.UserHomeDir()
	if copiedLocalPath.MatchString(text) || len(home) > 1 && strings.Contains(text, home) {
		return "it names a folder of the other computer"
	}
	return ""
}

// secretByName is whether text gives a literal value to a short name for a
// password, such as DB_PASS or MYSQL_PWD, or hex digits to a key.
func secretByName(text string) bool {
	literal := func(value string) bool { return written(value) && !plainValue.MatchString(value) }
	for _, found := range copiedPassField.FindAllStringSubmatch(text, -1) {
		if literal(found[1]) {
			return true
		}
	}
	for _, found := range copiedValue.FindAllStringSubmatch(text, -1) {
		name, value := strings.ToLower(found[1]), found[3]
		short := name[strings.LastIndexAny(name, "_.-")+1:]
		secret := (strings.HasSuffix(short, "key") || short == "auth") && copiedHexKey.MatchString(value)
		if found[2] == "=" {
			switch short {
			case "pass", "pgpass":
				secret = true
			case "pwd", "pw": // The shell's own PWD is a folder.
				secret = short != name && !strings.ContainsAny(value[:1], "/.~")
			case "auth":
				secret = secret || len(value) >= 8 && strings.ContainsAny(value, "0123456789")
			}
		}
		if secret && literal(value) {
			return true
		}
	}
	return false
}

// written is whether a word is the value itself, and not a variable or a place
// to fill in.
func written(word string) bool { return word != "" && !strings.ContainsAny(word[:1], "$<{`") }

// literalLogin is whether a command in text has a login as name:password. It
// reads the words as a shell does, and also split at every quote, for a command
// inside quotes, a list or a sentence.
func literalLogin(text string) bool {
	text = continuedLine.ReplaceAllString(text, " ")
	for command := range strings.FieldsFuncSeq(text, func(r rune) bool { return strings.ContainsRune(";|&()\n", r) }) {
		if hasLogin(strings.FieldsFunc(command, func(r rune) bool { return unicode.IsSpace(r) || strings.ContainsRune("\"'\\,[]", r) })) {
			return true
		}
	}
	return slices.ContainsFunc(shellCommands(text), hasLogin)
}

// hasLogin is whether the words of one command have a login. What such a flag
// means depends on the program: the --user of docker run is a user and a group.
// Any word can also be the value of a flag, such as a user with the name docker,
// so nothing after a login or curl makes this less strict again.
func hasLogin(words []string) bool {
	login, container, flags := false, false, loginFlag
	previous := ""
	var databasePassword *regexp.Regexp
	for i, word := range words {
		program := word
		if !strings.Contains(word, "://") {
			program = path.Base(word)
		}
		switch program {
		case "docker", "podman", "nerdctl", "docker-compose":
			container = !login && flags == loginFlag && (i == 0 || !strings.HasPrefix(words[i-1], "-") || bareFlag.MatchString(words[i-1]))
		case "run", "exec", "create", "compose":
			if container {
				container, flags = false, nil
			}
		case "curl":
			container, flags = false, curlLoginFlag
		case "login", "sshpass":
			container, login = false, true
		case "mysql", "mysqldump", "mysqladmin", "mariadb", "mariadb-dump":
			databasePassword = mysqlPasswordFlag
		case "redis-cli":
			databasePassword = redisPasswordFlag
		}
		if (previous == "login" || previous == "auth") && copiedHexKey.MatchString(word) {
			return true
		}
		if !strings.HasPrefix(word, "-") {
			previous = word
		}
		valueOf := func(flag *regexp.Regexp) string {
			found := flag.FindStringSubmatch(word)
			if len(found) < 2 {
				return ""
			}
			if found[1] == "" && i+1 < len(words) {
				return words[i+1]
			}
			return found[1]
		}
		if login && written(valueOf(passwordFlag)) {
			return true
		}
		if databasePassword != nil {
			if password := valueOf(databasePassword); written(password) && !publishedPort.MatchString(password) {
				return true
			}
		}
		if flags == nil {
			continue
		}
		name, password, both := strings.Cut(valueOf(flags), ":")
		if both && (written(password) || password == "" && written(name)) {
			return true
		}
	}
	return false
}

var continuedLine = regexp.MustCompile(`\\\r?\n`)

// shellCommands are the commands in text as words, with their quotes removed.
func shellCommands(text string) (commands [][]string) {
	var words []string
	var word strings.Builder
	quote, escaped := rune(0), false
	endWord := func() {
		if word.Len() > 0 {
			words = append(words, word.String())
			word.Reset()
		}
	}
	for _, r := range text {
		switch {
		case escaped:
			escaped = false
			word.WriteRune(r)
		case r == '\\' && quote != '\'':
			escaped = true
		case quote != 0:
			if r == quote {
				quote = 0
			} else {
				word.WriteRune(r)
			}
		case r == '"', r == '\'' && !apostrophe(word.String()):
			quote = r
		case unicode.IsSpace(r) && r != '\n':
			endWord()
		case strings.ContainsRune(";|&()\n", r):
			endWord()
			commands, words = append(commands, words), nil
		default:
			word.WriteRune(r)
		}
	}
	endWord()
	return append(commands, words)
}

// apostrophe is whether a ' after this part of a word is one, as in "don't".
func apostrophe(word string) bool {
	last, _ := utf8.DecodeLastRuneInString(word)
	return unicode.IsLetter(last) && !strings.HasPrefix(word, "-")
}

// The flags that take a login, with its value when that is in the same word.
// curl's can follow other short ones, as in -sSu.
var (
	loginFlag     = regexp.MustCompile(`^(?:-u|--user|--proxy-user)(?:=(.*))?$`)
	curlLoginFlag = regexp.MustCompile(`^(?:--user|--proxy-user|-[a-zA-Z#0-9]*?[uU])=?(.*)$`)
	passwordFlag  = regexp.MustCompile(`^-p=?(.*)$`)
	// mysql asks for the password when it is not in the same word.
	mysqlPasswordFlag = regexp.MustCompile(`^-p(.+)$`)
	redisPasswordFlag = regexp.MustCompile(`^-a(.*)$`)
	// publishedPort is docker's -p, in the command that starts the database.
	publishedPort = regexp.MustCompile(`^[\d.]*:?\d*:\d+(?:/(?:tc|ud)p)?$`)
	// bareFlag has no value, so the word after it can be a program: sudo -n, bash -lc, --.
	bareFlag = regexp.MustCompile(`^-(?:[nEHS]+|[a-z]*c|-)$`)
)

func unsafeValue(value any) string {
	switch value := value.(type) {
	case string:
		return unsafeToCopy(value)
	case []any:
		for _, item := range value {
			if reason := unsafeValue(item); reason != "" {
				return reason
			}
		}
	case map[string]any:
		for _, key := range slices.Sorted(maps.Keys(value)) {
			if reason := unsafeValue(value[key]); reason != "" {
				return reason
			}
		}
	}
	return ""
}

// dropUnsafe clears each top-level value of in that holds something private, and names it.
func dropUnsafe[T any](in *T, owner string) ([]string, error) {
	fields, err := jsonFields(in)
	if err != nil {
		return nil, err
	}
	var dropped []string
	for _, key := range slices.Sorted(maps.Keys(fields)) {
		var value any
		if err := json.Unmarshal(fields[key], &value); err != nil {
			return nil, err
		}
		if reason := unsafeValue(value); reason != "" {
			delete(fields, key)
			dropped = append(dropped, owner+key+" ("+reason+")")
		}
	}
	if dropped == nil {
		return nil, nil
	}
	var kept T
	err = fromJSONFields(fields, &kept)
	*in = kept
	return dropped, err
}

func jsonFields(v any) (map[string]json.RawMessage, error) {
	fields := map[string]json.RawMessage{}
	data, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	err = json.Unmarshal(data, &fields)
	return fields, err
}

func fromJSONFields(fields map[string]json.RawMessage, out any) error {
	data, err := json.Marshal(fields)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, out)
}

func newConfigCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "config",
		Short: "Copy Orchestrator's settings to another machine",
	}
	export := &cobra.Command{
		Use:   "export [file]",
		Short: "Write this machine's settings to a file, or to standard output",
		Long: "Write this machine's settings and the settings of its projects as JSON, to a file or to\n" +
			"standard output. `ao config import` reads it on another machine.\n\n" +
			"Only plain settings are written: how sessions start, default agents, models and permission\n" +
			"modes, notifications, and each project's branch, rules, agents, reviewers and setup commands.\n" +
			"Never written: sign-ins, tokens, keys, the values of environment variables, connectors,\n" +
			"automations, and text that looks like a secret or names a folder of this computer. The file\n" +
			"lists what was left out, so that you can set it by hand.",
		Args: atMostOneArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			file, err := ctx.exportConfig(cmd.Context(), nil)
			if err != nil {
				return err
			}
			if len(args) == 0 || args[0] == "-" {
				return writeJSON(cmd.OutOrStdout(), file)
			}
			var data bytes.Buffer
			if err := writeJSON(&data, file); err != nil {
				return err
			}
			if err := writeFileAtomic(args[0], data.Bytes()); err != nil {
				return err
			}
			if ctx.json {
				return writeJSON(cmd.OutOrStdout(), map[string]any{"file": args[0], "projects": len(file.Projects), "notCopied": file.NotCopied})
			}
			out := cmd.OutOrStdout()
			if _, err := fmt.Fprintf(out, "Wrote %s: settings and %d project(s)\n", args[0], len(file.Projects)); err != nil {
				return err
			}
			if err := printSetupCommands(out, file.setupCommands()); err != nil {
				return err
			}
			return printNotCopied(out, file.NotCopied)
		},
	}
	var dryRun bool
	importCmd := &cobra.Command{
		Use:   "import <file | ->",
		Short: "Apply settings that `ao config export` wrote",
		Long: "Apply the settings in a file that `ao config export` wrote, or from standard input with -.\n\n" +
			"It sets what the file has and keeps everything else as it is, so it is safe to run again. A\n" +
			"project's settings go to the project with the same repository; add the project first. It ends\n" +
			"with what the export left out and you must set by hand.\n\n" +
			"Import only a file you made yourself: a project's setup commands in it run on this machine.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			in := cmd.InOrStdin()
			if args[0] != "-" {
				opened, err := os.Open(args[0])
				if err != nil {
					return err
				}
				defer func() { _ = opened.Close() }()
				in = opened
			}
			result, err := ctx.importConfig(cmd.Context(), in, dryRun)
			if err != nil {
				return err
			}
			if ctx.json {
				err = writeJSON(cmd.OutOrStdout(), result)
			} else {
				err = result.print(cmd.OutOrStdout())
			}
			if err == nil && len(result.Failed) > 0 {
				err = errors.Errorf("%d settings were not saved", len(result.Failed))
			}
			return err
		},
	}
	importCmd.Flags().BoolVar(&dryRun, "dry-run", false, "Show what would change; write nothing")
	cmd.AddCommand(markJSON(export), markJSON(importCmd))
	return cmd
}

// exportConfig reads this machine's settings and those of its projects, or only of the projects whose repository only accepts.
func (c *commandContext) exportConfig(ctx context.Context, only func(repoKeys []string) bool) (configCopy, error) {
	file := configCopy{Version: configCopyVersion, Projects: []copiedProject{}, NotCopied: []string{}}
	var settings json.RawMessage
	if err := c.getJSON(ctx, "settings", &settings); err != nil {
		return file, err
	}
	if err := json.Unmarshal(settings, &file.Settings); err != nil {
		return file, err
	}
	dropped, err := dropUnsafe(&file.Settings, "")
	if err != nil {
		return file, err
	}
	file.NotCopied = append(file.NotCopied, dropped...)
	var local struct {
		ComputerUse          bool   `json:"computerUse"`
		ClaudeInChrome       string `json:"claudeInChrome"`
		SessionRetentionDays int    `json:"sessionRetentionDays"`
	}
	if err := json.Unmarshal(settings, &local); err != nil {
		return file, err
	}
	if local.SessionRetentionDays > 0 {
		file.NotCopied = append(file.NotCopied, fmt.Sprintf("Deleting archived sessions after %d days (%s)", local.SessionRetentionDays, settingsNotCopied["sessionRetentionDays"]))
	}
	if local.ComputerUse {
		file.NotCopied = append(file.NotCopied, "Computer use ("+settingsNotCopied["computerUse"]+")")
	}
	if local.ClaudeInChrome != "" && local.ClaudeInChrome != "follow" {
		file.NotCopied = append(file.NotCopied, "Claude in Chrome ("+settingsNotCopied["claudeInChrome"]+")")
	}

	var projects projectRepoList
	if err := c.getJSON(ctx, "projects", &projects); err != nil {
		return file, err
	}
	for _, listed := range projects.Projects {
		if only != nil && !only([]string{listed.RepoKey, listed.CurrentRepoKey}) {
			continue
		}
		if listed.RepoKey == "" || unsafeToCopy(listed.RepoKey) != "" {
			file.NotCopied = append(file.NotCopied, listed.Name+": all its settings (it has no repository another machine can match)")
			continue
		}
		project, notCopied, err := c.exportProject(ctx, listed.ID, listed.Name, listed.RepoKey)
		if err != nil {
			file.NotCopied = append(file.NotCopied, listed.Name+": all its settings ("+err.Error()+")")
			continue
		}
		file.Projects = append(file.Projects, project)
		file.NotCopied = append(file.NotCopied, notCopied...)
	}
	file.NotCopied = append(file.NotCopied, c.otherConfigNotCopied(ctx)...)
	return file, nil
}

func (c *commandContext) exportProject(ctx context.Context, id, name, repo string) (copiedProject, []string, error) {
	project := copiedProject{Name: name, Repo: repo}
	config, err := c.currentProjectConfig(ctx, id)
	if err != nil {
		return project, nil, err
	}
	fields, err := jsonFields(config)
	if err != nil {
		return project, nil, err
	}
	if err := fromJSONFields(fields, &project.Config); err != nil {
		return project, nil, err
	}
	notCopied, err := dropUnsafe(&project.Config, name+": ")
	if err != nil {
		return project, nil, err
	}
	if len(config.Env) > 0 {
		notCopied = append(notCopied, name+": environment variables "+strings.Join(slices.Sorted(maps.Keys(config.Env)), ", "))
	}
	if len(project.Config.Symlinks) > 0 {
		notCopied = append(notCopied, name+": the files it links into each session, when they are not in the repository: "+strings.Join(project.Config.Symlinks, ", "))
	}
	if config.TrackerIntake.Enabled {
		notCopied = append(notCopied, name+": issue intake ("+projectConfigNotCopied["trackerIntake"]+")")
	}
	if len(config.Routines) > 0 {
		notCopied = append(notCopied, name+": routines ("+projectConfigNotCopied["routines"]+")")
	}
	if config.Retention != nil && config.Retention.ReportsDays > 0 {
		notCopied = append(notCopied, name+": how long reports are kept ("+projectConfigNotCopied["retention"]+")")
	}
	if identity := config.Identity; identity != nil {
		project.Identity = copiedIdentity{Name: identity.Name, Color: identity.Color, SetUp: identity.SetUp}
		if identity.Objective != "" {
			notCopied = append(notCopied, name+": the orchestrator's objective (it would work on it on both machines)")
		}
	}
	return project, notCopied, nil
}

// otherConfigNotCopied names what is set up on this machine outside the settings. A part that cannot be read is skipped.
func (c *commandContext) otherConfigNotCopied(ctx context.Context) []string {
	var notCopied []string
	var connectors connectorListDTO
	if c.getJSON(ctx, "connectors", &connectors) == nil && len(connectors.Connectors) > 0 {
		names := make([]string, len(connectors.Connectors))
		for i, connector := range connectors.Connectors {
			names[i] = connector.Key
		}
		slices.Sort(names)
		notCopied = append(notCopied, "Connectors, which hold sign-ins: "+strings.Join(names, ", "))
	}
	var automations struct {
		Automations []struct {
			DisplayName string `json:"displayName"`
		} `json:"automations"`
	}
	if c.getJSON(ctx, "automations", &automations) == nil && len(automations.Automations) > 0 {
		names := make([]string, len(automations.Automations))
		for i, automation := range automations.Automations {
			names[i] = automation.DisplayName
		}
		notCopied = append(notCopied, "Automations, which would run on both machines: "+strings.Join(names, ", "))
	}
	var webhook struct {
		Set bool `json:"set"`
	}
	if c.getJSON(ctx, "webhook", &webhook) == nil && webhook.Set {
		notCopied = append(notCopied, "The notification webhook, whose address and key are secret")
	}
	if home, err := os.UserHomeDir(); err == nil {
		if skills, _, err := skillbridge.ListWithUnreadable(ctx, skillbridge.UserRoots(home)); err == nil && len(skills) > 0 {
			notCopied = append(notCopied, fmt.Sprintf("Your own skills: %d folders under ~/.agents, ~/.claude and ~/.codex", len(skills)))
		}
	}
	return append(notCopied, "Sign-ins of coding agents, saved accounts and provider keys")
}

type configImportResult struct {
	DryRun    bool     `json:"dryRun"`
	Changed   []string `json:"changed"`
	Unchanged int      `json:"unchanged"`
	Failed    []string `json:"failed"`
	// NoProject are the projects of the file that this machine does not have.
	NoProject []string `json:"noProject"`
	NotCopied []string `json:"notCopied"`
}

func (c *commandContext) importConfig(ctx context.Context, in io.Reader, dryRun bool) (configImportResult, error) {
	result := configImportResult{DryRun: dryRun, Changed: []string{}, Failed: []string{}, NoProject: []string{}, NotCopied: []string{}}
	data, err := io.ReadAll(in)
	if err != nil {
		return result, err
	}
	var file configCopy
	if err := json.Unmarshal(data, &file); err != nil || file.Version == 0 {
		return result, usageError{errors.New("this is not a file that `ao config export` wrote")}
	}
	if file.Version > configCopyVersion {
		return result, errors.Errorf("this file has version %d and this Orchestrator reads version %d; update Orchestrator on this machine first", file.Version, configCopyVersion)
	}
	result.NotCopied = append(result.NotCopied, file.NotCopied...)
	unknown, err := unknownConfigKeys(data, file)
	if err != nil {
		return result, err
	}
	result.NotCopied = append(result.NotCopied, unknown...)
	if err := c.importSettings(ctx, file.Settings, &result); err != nil {
		return result, err
	}
	var here projectRepoList
	if err := c.getJSON(ctx, "projects", &here); err != nil {
		return result, err
	}
	for _, project := range file.Projects {
		switch ids := here.withRepo(project.Repo); len(ids) {
		case 0:
			result.NoProject = append(result.NoProject, project.Name)
		case 1:
			c.importProject(ctx, ids[0], project, &result)
		default:
			result.Failed = append(result.Failed, fmt.Sprintf("%s: several projects here have its repository (%s)", project.Name, strings.Join(ids, ", ")))
		}
	}
	return result, nil
}

// unknownConfigKeys names the settings in data that this version cannot apply because it does not know them.
func unknownConfigKeys(data []byte, known configCopy) ([]string, error) {
	var raw struct {
		Settings map[string]json.RawMessage `json:"settings"`
		Projects []struct {
			Config map[string]json.RawMessage `json:"config"`
		} `json:"projects"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, err
	}
	var unknown []string
	compare := func(owner string, have map[string]json.RawMessage, typed any) error {
		fields, err := jsonFields(typed)
		if err != nil {
			return err
		}
		for _, key := range slices.Sorted(maps.Keys(have)) {
			if _, ok := fields[key]; !ok {
				unknown = append(unknown, owner+key+" (this Orchestrator does not copy it)")
			}
		}
		return nil
	}
	if err := compare("", raw.Settings, known.Settings); err != nil {
		return nil, err
	}
	for i, project := range raw.Projects {
		if err := compare(known.Projects[i].Name+": ", project.Config, known.Projects[i].Config); err != nil {
			return nil, err
		}
	}
	return unknown, nil
}

func (c *commandContext) importSettings(ctx context.Context, wanted copiedSettings, result *configImportResult) error {
	var saved copiedSettings
	if err := c.getJSON(ctx, "settings", &saved); err != nil {
		return err
	}
	have, err := jsonFields(saved)
	if err != nil {
		return err
	}
	want, err := jsonFields(wanted)
	if err != nil {
		return err
	}
	for _, route := range settingRoutes {
		value, ok := want[route.key]
		if !ok {
			continue
		}
		var body any = value
		if route.field != "" {
			body = map[string]json.RawMessage{route.field: value}
		}
		result.apply(route.key, have[route.key], value, func() error { return c.doJSON(ctx, route.method, route.path, body, nil) })
	}
	for _, agent := range slices.Sorted(maps.Keys(wanted.HarnessDefaults)) {
		before, err := jsonFields(saved.HarnessDefaults[agent])
		if err != nil {
			return err
		}
		after, err := jsonFields(wanted.HarnessDefaults[agent])
		if err != nil {
			return err
		}
		for _, key := range slices.Sorted(maps.Keys(after)) {
			body := map[string]json.RawMessage{key: after[key]}
			result.apply(agent+" "+key, before[key], after[key], func() error {
				return c.patchJSON(ctx, "settings/harness-defaults/"+url.PathEscape(agent), body, nil)
			})
		}
	}
	return nil
}

func (c *commandContext) importProject(ctx context.Context, id string, project copiedProject, result *configImportResult) {
	fail := func(err error) { result.Failed = append(result.Failed, project.Name+": "+err.Error()) }
	want, err := jsonFields(project.Config)
	if err != nil {
		fail(err)
		return
	}
	current, err := c.currentProjectConfig(ctx, id)
	if err != nil {
		fail(err)
		return
	}
	have, err := jsonFields(current)
	if err != nil {
		fail(err)
		return
	}
	before := len(result.Changed)
	for _, key := range slices.Sorted(maps.Keys(want)) {
		result.note(project.Name+": "+key, have[key], want[key], unprintedConfig[key])
	}
	if len(result.Changed) > before && !result.DryRun {
		_, err := c.editProjectConfig(ctx, id, func(config *projectConfig) error {
			fields, err := jsonFields(config)
			if err != nil {
				return err
			}
			maps.Copy(fields, want)
			*config = projectConfig{}
			return fromJSONFields(fields, config)
		})
		if err != nil {
			result.Changed = result.Changed[:before]
			fail(err)
		}
	}
	identity, saved := project.Identity, orchestratorIdentity{}
	if current.Identity != nil {
		saved = *current.Identity
	}
	if identity.Name == "" && identity.Color == "" && !identity.SetUp {
		return
	}
	merged := copiedIdentity{Name: firstNonEmpty(identity.Name, saved.Name), Color: firstNonEmpty(identity.Color, saved.Color), SetUp: identity.SetUp || saved.SetUp}
	from, _ := json.Marshal(copiedIdentity{Name: saved.Name, Color: saved.Color, SetUp: saved.SetUp})
	to, _ := json.Marshal(merged)
	result.apply(project.Name+": identity", from, to, func() error {
		return c.patchJSON(ctx, "projects/"+url.PathEscape(id)+"/identity", identity, nil)
	})
}

// apply saves a value that differs, unless this is a dry run.
func (r *configImportResult) apply(name string, from, to json.RawMessage, save func() error) {
	before := len(r.Changed)
	if !r.note(name, from, to, false) || r.DryRun {
		return
	}
	if err := save(); err != nil {
		r.Changed = r.Changed[:before]
		r.Failed = append(r.Failed, name+": "+err.Error())
	}
}

// unprintedConfig are the keys of a project's config whose text can hold a
// secret that the export missed, so an import names them without it.
var unprintedConfig = map[string]bool{"postCreate": true, "preRemove": true, "agentRules": true, "orchestratorRules": true, "reviewerRules": true}

// note records whether a value changes and reports it. Long values, and those
// that it must not print, are named without their text.
func (r *configImportResult) note(name string, from, to json.RawMessage, unprinted bool) bool {
	if bytes.Equal(from, to) || len(from) == 0 && string(to) == "{}" {
		r.Unchanged++
		return false
	}
	if len(from) == 0 {
		from = json.RawMessage("not set")
	}
	const longest = 60
	if !unprinted && len(from) <= longest && len(to) <= longest {
		name += fmt.Sprintf(": %s to %s", from, to)
	}
	r.Changed = append(r.Changed, name)
	return true
}

func (r configImportResult) print(out io.Writer) error {
	var text strings.Builder
	list := func(heading string, lines []string) {
		if len(lines) == 0 {
			return
		}
		text.WriteString(heading + "\n")
		for _, line := range lines {
			text.WriteString("  " + line + "\n")
		}
	}
	verb := "Changed"
	if r.DryRun {
		verb = "Would change"
	}
	list(verb+":", r.Changed)
	list("Not saved:", r.Failed)
	if len(r.Changed) == 0 && len(r.Failed) == 0 {
		text.WriteString("Nothing to change.\n")
	}
	if r.Unchanged > 0 {
		fmt.Fprintf(&text, "Already the same: %d\n", r.Unchanged)
	}
	if len(r.NoProject) > 0 {
		fmt.Fprintf(&text, "Not projects on this machine: %s. Add them with `ao project add`, then import again.\n", strings.Join(r.NoProject, ", "))
	}
	if _, err := io.WriteString(out, text.String()); err != nil {
		return err
	}
	return printNotCopied(out, r.NotCopied)
}

// setupCommands says how many commands of each project the other machine runs.
// It does not repeat them: a secret that the export missed would go to the
// terminal, or to the agent that reads this.
func (f configCopy) setupCommands() []string {
	projects := []string{}
	for _, project := range f.Projects {
		if count := len(project.Config.PostCreate) + len(project.Config.PreRemove); count > 0 {
			projects = append(projects, fmt.Sprintf("%s: %d", project.Name, count))
		}
	}
	return projects
}

func printSetupCommands(out io.Writer, projects []string) error {
	if len(projects) == 0 {
		return nil
	}
	_, err := fmt.Fprintf(out, "Setup commands copied. Each session there runs them, so check in the project's settings that none holds a secret:\n  %s\n", strings.Join(projects, "\n  "))
	return err
}

func printNotCopied(out io.Writer, lines []string) error {
	if len(lines) == 0 {
		return nil
	}
	_, err := fmt.Fprintf(out, "Not copied, set by hand where you need it:\n  %s\n", strings.Join(lines, "\n  "))
	return err
}
