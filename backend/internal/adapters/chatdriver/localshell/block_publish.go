package localshell

import (
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const askedFor = "; if the user asked for it, start a worker with ao spawn (or message the one that owns the task)"

// releases are the commands that change a package registry, by program. In a
// phrase, * is any further word, ! is no further word, and a flag may be anywhere.
var releases = map[string][]string{
	"npm": {
		"publish", "unpublish", "version *", "deprecate", "undeprecate", "dist-tag add", "dist-tag rm", "dist-tags add", "dist-tags rm",
		"owner add", "owner rm", "access set", "access grant", "access revoke", "team create", "team destroy", "team add", "team rm",
		"token create", "token revoke", "token delete", "token rm",
	},
	"pnpm": {
		"publish", "unpublish", "version *", "deprecate", "undeprecate", "dist-tag add", "dist-tag rm", "owner add", "owner rm",
		"access set", "access grant", "access revoke",
	},
	"yarn":             {"publish", "npm publish", "version *", "version --*", "tag add", "tag remove", "npm tag add", "npm tag remove", "owner add", "owner remove"},
	"bun":              {"publish", "pm version *"},
	"cargo":            {"publish", "yank", "owner --add", "owner --remove", "owner -a", "owner -r"},
	"gem":              {"push", "yank", "owner --add", "owner --remove", "owner -a", "owner -r"},
	"poetry":           {"publish", "version *"},
	"uv":               {"publish", "version *", "version --bump"},
	"hatch":            {"publish", "version *"},
	"flit":             {"publish"},
	"twine":            {"upload"},
	"docker":           {"push", "image push", "compose push", "manifest push", "build --push", "buildx build --push", "buildx bake --push"},
	"podman":           {"push", "image push", "manifest push"},
	"helm":             {"push"},
	"vsce":             {"publish", "unpublish"},
	"ovsx":             {"publish"},
	"changeset":        {"publish", "version", "tag"},
	"lerna":            {"publish", "version"},
	"semantic-release": {"!"},
	"release-it":       {"!", "*"},
}

// deploys are the commands that change what is running somewhere.
var deploys = map[string][]string{
	"vercel":     vercelDeploys,
	"vc":         vercelDeploys,
	"netlify":    netlifyDeploys,
	"ntl":        netlifyDeploys,
	"wrangler":   {"deploy", "publish", "rollback", "delete", "pages deploy", "pages publish", "versions deploy", "secret put", "secret delete"},
	"fly":        flyDeploys,
	"flyctl":     flyDeploys,
	"railway":    {"up", "redeploy", "down"},
	"heroku":     {"container:push", "container:release", "releases:rollback", "rollback", "config:set", "config:unset"},
	"firebase":   {"deploy", "hosting:channel:deploy", "hosting:clone"},
	"gcloud":     {"app deploy", "run deploy", "run services update", "functions deploy", "builds submit"},
	"aws":        {"cloudformation deploy", "cloudformation create-stack", "cloudformation update-stack", "cloudformation delete-stack", "lambda update-function-code", "ecs update-service"},
	"sam":        {"deploy", "delete"},
	"cdk":        {"deploy", "destroy"},
	"serverless": {"deploy", "remove"},
	"sls":        {"deploy", "remove"},
	"sst":        {"deploy", "remove"},
	"terraform":  {"apply", "destroy"},
	"tofu":       {"apply", "destroy"},
	"pulumi":     {"up", "update", "destroy"},
	"kubectl":    {"apply", "create", "delete", "replace", "patch", "scale", "edit", "set", "rollout restart", "rollout undo"},
	"helm":       {"install", "upgrade", "uninstall", "delete", "rollback"},
	"supabase":   {"db push", "functions deploy"},
	"convex":     {"deploy"},
	"eas":        {"submit", "update"},
	"kamal":      {"deploy", "redeploy", "rollback"},
	"docker":     {"stack deploy"},
}

var (
	vercelDeploys  = []string{"!", "--prod", "deploy", "redeploy", "promote", "rollback", "remove", "rm", "alias set", "env add", "env rm"}
	netlifyDeploys = []string{"deploy", "sites:delete", "env:set", "env:unset"}
	flyDeploys     = []string{"deploy", "launch", "secrets set", "secrets unset", "scale count", "scale vm", "scale memory", "apps create", "apps destroy"}
)

// dryRuns are the phrases above that change nothing with --dry-run. The other
// programs refuse the flag or ignore it.
var dryRuns = map[string][]string{
	"npm": {"publish", "unpublish"}, "pnpm": {"publish"}, "bun": {"publish"}, "cargo": {"publish"}, "poetry": {"publish"}, "uv": {"publish", "version *", "version --bump"},
	"wrangler": {"deploy"}, "firebase": {"deploy"}, "kubectl": deploys["kubectl"], "helm": {"install", "upgrade", "uninstall", "delete", "rollback"},
}

// published says why a registry change or a deploy may not run, or "".
func published(name string, args []value) string {
	if enabled(args, "--help") {
		return ""
	}
	for _, kind := range []struct {
		phrases []string
		does    string
	}{{releases[name], " publishes or changes a release"}, {deploys[name], " deploys"}} {
		for _, phrase := range kind.phrases {
			if !says(args, phrase) || (dryRun(name, args) && slices.Contains(dryRuns[name], phrase)) {
				continue
			}
			command := strings.TrimRight(name+" "+phrase, " *!-")
			return command + kind.does + ", which an orchestrator can't do" + askedFor
		}
	}
	return ""
}

func dryRun(name string, args []value) bool {
	return enabled(args, "--dry-run") || (name == "cargo" && enabled(args, "-n"))
}

// enabled reports a boolean flag, by any of its names, whose last setting is on. Some programs take a
// shortened flag, so one that may turn it off counts as off.
func enabled(args []value, flag string, short ...string) bool {
	on := false
	for i, a := range args {
		name, set, attached := strings.Cut(a.text, "=")
		switch {
		case a.text == "--":
			return on
		case name == flag || slices.Contains(short, name):
			known := a.known
			if !attached && i+1 < len(args) {
				set, known = args[i+1].text, args[i+1].known
			}
			on = known && !slices.Contains([]string{"false", "none", "0", "f", "F", "False", "FALSE"}, set)
		case len(name) > 4 && (strings.HasPrefix("--no-"+strings.TrimPrefix(flag, "--"), name) || (attached && strings.HasPrefix(flag, name))):
			on = false
		}
	}
	return on
}

// says reports args that start with the words of phrase. A word after a flag may
// be the flag's value or part of the command, so it is read both ways.
func says(args []value, phrase string) bool {
	type word struct {
		text     string
		optional bool
	}
	var words []word
	for i, a := range args {
		if a.text == "" || a.text[0] != '-' {
			after := i > 0 && len(args[i-1].text) > 1 && args[i-1].text[0] == '-' && args[i-1].text != "--" && !strings.Contains(args[i-1].text, "=")
			words = append(words, word{a.text, after})
		}
	}
	var starts func(words []word, phrase []string) bool
	starts = func(words []word, phrase []string) bool {
		switch {
		case len(phrase) == 0:
			return true
		case phrase[0] == "--*":
			return slices.ContainsFunc(args, func(a value) bool { return strings.HasPrefix(a.text, "--") })
		case phrase[0][0] == '-':
			return long(args, phrase[0]) && starts(words, phrase[1:])
		case len(words) == 0:
			return phrase[0] == "!" && !long(args, "--version", "-v", "-h")
		case (phrase[0] == "*" || phrase[0] == words[0].text) && starts(words[1:], phrase[1:]):
			return true
		}
		return words[0].optional && starts(words[1:], phrase)
	}
	return starts(words, strings.Fields(phrase))
}

// runner is a program that runs a tool from a package.
type runner struct {
	options  grammar
	commands []string // what comes before the tool; none when the tool comes first
	direct   bool     // it also runs a package's tools and scripts by name
}

var runners = map[string]runner{
	"npx":      {options: npmOptions},
	"npm":      {options: npmOptions, commands: []string{"exec", "x"}},
	"pnpm":     {options: grammar{short: "CF", long: []string{"--dir", "--filter", "--package"}}, commands: []string{"exec", "dlx"}, direct: true},
	"pnpx":     {options: grammar{long: []string{"--package"}}},
	"yarn":     {options: grammar{short: "p", long: []string{"--cwd", "--package"}}, commands: []string{"exec", "dlx"}, direct: true},
	"bun":      {options: grammar{long: []string{"--cwd", "--filter"}}, commands: []string{"x"}, direct: true},
	"bunx":     {options: grammar{short: "p", long: []string{"--package"}}},
	"corepack": {},
	"uv":       {options: uvOptions, commands: []string{"run"}},
	"uvx":      {options: uvOptions},
	"pipx":     {options: grammar{long: []string{"--spec", "--python"}}, commands: []string{"run"}},
	"poetry":   {options: grammar{short: "CP", long: []string{"--directory", "--project"}}, commands: []string{"run"}},
	"pipenv":   {commands: []string{"run"}},
	"bundle":   {commands: []string{"exec"}},
}

var (
	npmOptions = grammar{short: "Ccpw", long: []string{"--call", "--package", "--prefix", "--workspace"}}
	uvOptions  = grammar{short: "p", long: []string{"--directory", "--extra", "--from", "--group", "--package", "--project", "--python", "--with"}}
)

// packageTools are the tools whose package has another name.
var packageTools = map[string]string{
	"@changesets/cli": "changeset", "@railway/cli": "railway", "aws-cdk": "cdk", "eas-cli": "eas", "firebase-tools": "firebase", "netlify-cli": "netlify",
}

// toolName is the tool a package runner starts for text, such as prettier@3.
func toolName(text string) string {
	if at := strings.LastIndex(text, "@"); at > 0 {
		text = text[:at]
	}
	if name, ok := packageTools[text]; ok {
		return name
	}
	return filepath.Base(text)
}

func knownTool(name string) bool {
	return formatters[name] != nil || releases[name] != nil || deploys[name] != nil
}

// tool reads the tool or script a package runner starts.
func (s *scan) tool(name string, args []value) {
	r := runners[name]
	given, rest := r.options.read(args)
	if name == "uv" && len(rest) > 0 && rest[0].text == "tool" {
		rest = rest[1:]
	}
	if len(r.commands) > 0 {
		if len(rest) == 0 {
			return
		}
		runs := slices.Contains(r.commands, rest[0].text)
		script := slices.Contains([]string{"run", "run-script"}, rest[0].text)
		if runs || script {
			var more []option
			more, rest = r.options.read(rest[1:])
			given = append(given, more...)
		}
		if !runs && (script || r.direct) && (len(rest) == 0 || !knownTool(toolName(rest[0].text))) {
			s.program(func(c *scan) {
				c.enter(given)
				c.script(name, rest)
			})
			return
		}
		if !runs && !script && !r.direct {
			return
		}
	}
	s.program(func(c *scan) {
		c.enter(given)
		for _, o := range given {
			if (name == "npm" || name == "npx") && (o.name == "-c" || o.name == "--call") {
				c.shell("sh", []value{{"-c", true}, o.value})
			}
		}
		if len(rest) > 0 {
			c.call(append([]value{{toolName(rest[0].text), rest[0].known}}, rest[1:]...))
		}
	})
}

// enter moves to the folder a runner's options name.
func (s *scan) enter(given []option) {
	for _, o := range given {
		if slices.Contains([]string{"-C", "--cwd", "--dir", "--directory", "--prefix"}, o.name) {
			s.chdir(o.value, true)
		}
	}
}

var (
	deployScript = regexp.MustCompile(`^(deploy|publish|release)([:_-](all|beta|canary|nightly|preview|prod|production|stable|staging))?$`)
	formatScript = regexp.MustCompile(`^(format|fmt|(format|fmt|lint|eslint|prettier)[:_-](fix|write))$`)
)

// script checks a package script or make target by its name and the flags it is given.
func (s *scan) script(runner string, args []value) {
	if len(args) == 0 {
		return
	}
	name := args[0].text
	switch {
	case deployScript.MatchString(name):
		s.block(runner + " " + name + " publishes or deploys, which an orchestrator can't do" + askedFor)
	case formatScript.MatchString(name) || long(args[1:], "--fix", "--write"):
		s.write(here)
	}
}

func (s *scan) makeTargets(name string, args []value) {
	given, rest := grammar{short: "CIWfo", long: []string{"--directory", "--file", "--makefile"}}.read(args)
	for _, o := range given {
		if slices.Contains([]string{"-n", "--dry-run", "--just-print", "--recon"}, o.name) {
			return
		}
	}
	s.program(func(c *scan) {
		c.enter(given)
		for _, target := range operands(rest) {
			c.script(name, []value{target})
		}
	})
}

// pythonModule is what python -m runs, or nil.
func pythonModule(args []value) []value {
	for i, a := range args {
		switch {
		case a.text == "-m":
			return args[i+1:]
		case !strings.HasPrefix(a.text, "-") || a.text == "-c":
			return nil
		}
	}
	return nil
}

var formatters map[string]func(*scan, []value)

// subFormatters are formatters that are a command of a larger program.
var subFormatters map[string]func(*scan, []value)

func init() {
	files := func(s *scan, ops []value) {
		if len(ops) == 0 {
			ops = []value{here}
		}
		s.writeAll(ops)
	}
	// fixer writes its operands (the current folder when it names none) only with one of flags.
	fixer := func(flags ...string) func(*scan, []value) {
		return func(s *scan, args []value) {
			if long(args, flags...) {
				files(s, operands(args))
			}
		}
	}
	// writer writes its operands unless one of checks makes it only report.
	writer := func(checks []string, valued ...string) func(*scan, []value) {
		return func(s *scan, args []value) {
			if !long(args, checks...) && !long(args, "--help", "--version") {
				files(s, operands(args, valued...))
			}
		}
	}
	python := []string{"-l", "--line-length", "-t", "--target-version", "--config", "--exclude", "--include", "--profile", "--settings-path"}
	ruffFormat := writer([]string{"--check", "--diff"}, python...)
	dartFormat := func(s *scan, args []value) {
		if output, ok := flagValue(args, "-o", "--output"); !ok || !output.known || !slices.Contains([]string{"json", "none", "show"}, output.text) {
			files(s, operands(args, "-o", "--output", "-l", "--line-length"))
		}
	}
	formatters = map[string]func(*scan, []value){
		"gofmt": fixer("-w"), "goimports": fixer("-w"), "gofumpt": fixer("-w"), "shfmt": fixer("-w", "--write"), "prettier": fixer("-w", "--write"),
		"eslint": fixer("--fix"), "stylelint": fixer("--fix"), "oxlint": fixer("--fix"), "markdownlint": fixer("--fix", "-f"), "biome": fixer("--write", "--fix"),
		"swiftlint": fixer("--fix"), "clang-format": fixer("-i"), "autopep8": fixer("-i", "--in-place"), "yapf": fixer("-i", "--in-place"),
		"rubocop": fixer("-a", "-A", "--autocorrect", "--autocorrect-all"),
		"black":   writer([]string{"--check", "--diff"}, python...), "isort": writer([]string{"-c", "--check", "--check-only", "--diff"}, python...),
		"rustfmt": writer([]string{"--check"}, "--config", "--edition"), "swiftformat": writer([]string{"--lint", "--dryrun"}),
		"ruff": func(s *scan, args []value) {
			if ops := operands(args); len(ops) > 0 && ops[0].text == "format" {
				ruffFormat(s, slices.DeleteFunc(slices.Clone(args), func(a value) bool { return a.text == "format" }))
				return
			}
			fixer("--fix")(s, args)
		},
	}
	subFormatters = map[string]func(*scan, []value){
		"cargo fmt": writer([]string{"--check"}), "go fmt": writer([]string{"-n"}), "terraform fmt": writer([]string{"-check"}), "tofu fmt": writer([]string{"-check"}),
		"golangci-lint fmt": writer([]string{"-d", "--diff"}), "golangci-lint run": fixer("--fix"), "dart format": dartFormat, "deno fmt": writer([]string{"--check"}),
	}
}
