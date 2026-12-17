package oacfile

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"gopkg.in/yaml.v3"
)

var (
	resourceNameRE = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}$`)
	setNameRE      = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)
	envNameRE      = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	emailRE        = regexp.MustCompile(`^[^@\s]+@[^@\s]+\.[^@\s]+$`)
	uuidRE         = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
	colorRE        = regexp.MustCompile(`^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)?$`)
	computeRE      = regexp.MustCompile(`^(freestyle|boat|byo:\S.{0,99})$`)
	imageFromRE    = regexp.MustCompile(`^image:([a-z][a-z0-9-]{0,62})$`)
	yamlLineRE     = regexp.MustCompile(`line (\d+)`)
	fileRepoRE     = regexp.MustCompile(`^github\.com/[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$`)
)

// BaseImage is the image every image starts from unless it names another.
const BaseImage = "ao/base"

// Sizes are the computer sizes the file accepts. AO Cloud may offer fewer
// (SIZE_UNAVAILABLE).
var Sizes = []string{"small", "default", "large", "xlarge"}

// Computer defaults when the file sets none.
const (
	DefaultSize        = "default"
	DefaultMaxSessions = 1
	DefaultSleepAfter  = "15m"
	DefaultDeepAfter   = "24h"
	DefaultCompute     = "freestyle"
	DefaultColor       = "blue"
	DefaultTimezone    = "UTC"
)

// ReservedEnvNames are names a project's env may not list (compared without
// case), besides every name starting with AO_.
var ReservedEnvNames = []string{
	"HOME", "PATH", "PWD", "SHELL", "USER", "TERM",
	"ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR",
	"OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_HOME", "CODEX_CA_CERTIFICATE", "CODEX_REFRESH_TOKEN_URL_OVERRIDE",
	"CURSOR_API_KEY", "CURSOR_AUTH_TOKEN", "CURSOR_API_ENDPOINT", "AGENT_CLI_CREDENTIAL_STORE",
	"OPENCODE_API_KEY", "OPENCODE_CONFIG", "OPENROUTER_API_KEY",
}

// Parse reads a file (YAML or JSON) and checks its shape. Every problem has a
// line and column. A nil File comes back only when the bytes are not one YAML
// document at all. Cross-resource checks are in Check; Validate runs both.
func Parse(name string, data []byte) (*File, Problems) {
	d := &decoder{pos: map[string]Pos{}}
	var doc yaml.Node
	dec := yaml.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(&doc); err != nil {
		if errors.Is(err, io.EOF) {
			return nil, Problems{{Severity: SeverityError, Code: CodeEmptyFile, Message: "the file is empty; start from `ao export`", Pos: Pos{Line: 1, Column: 1}}}
		}
		return nil, Problems{yamlProblem(err)}
	}
	var extra yaml.Node
	if err := dec.Decode(&extra); err == nil {
		d.errorf(&extra, CodeMultipleDocuments, "", "the file holds more than one YAML document; keep one")
	} else if !errors.Is(err, io.EOF) {
		return nil, Problems{yamlProblem(err)}
	}
	root := &doc
	if root.Kind == yaml.DocumentNode && len(root.Content) == 1 {
		root = root.Content[0]
	}
	f := &File{Name: name, pos: d.pos}
	d.file(root, f)
	return f, d.problems.Sort()
}

func yamlProblem(err error) Problem {
	msg := strings.TrimPrefix(err.Error(), "yaml: ")
	p := Problem{Severity: SeverityError, Code: CodeInvalidYAML, Message: "not valid YAML: " + msg, Pos: Pos{Line: 1, Column: 1}}
	if m := yamlLineRE.FindStringSubmatch(msg); m != nil {
		p.Line, _ = strconv.Atoi(m[1])
	}
	return p
}

type decoder struct {
	problems Problems
	pos      map[string]Pos
}

func posOf(n *yaml.Node) Pos {
	if n == nil {
		return Pos{Line: 1, Column: 1}
	}
	return Pos{Line: n.Line, Column: n.Column}
}

func (d *decoder) add(n *yaml.Node, severity, code, path, format string, args ...any) {
	d.problems = append(d.problems, Problem{Severity: severity, Code: code, Path: path, Message: fmt.Sprintf(format, args...), Pos: posOf(n)})
}

func (d *decoder) errorf(n *yaml.Node, code, path, format string, args ...any) {
	d.add(n, SeverityError, code, path, format, args...)
}

func resolve(n *yaml.Node) *yaml.Node {
	for n != nil && n.Kind == yaml.AliasNode {
		n = n.Alias
	}
	return n
}

func isNull(n *yaml.Node) bool {
	n = resolve(n)
	return n != nil && n.Kind == yaml.ScalarNode && n.Tag == "!!null"
}

func join(path, key string) string {
	if path == "" {
		return key
	}
	return path + "." + key
}

type entry struct {
	key   string
	keyN  *yaml.Node
	value *yaml.Node
}

func (d *decoder) mapping(n *yaml.Node, path, what string) ([]entry, bool) {
	n = resolve(n)
	if n == nil || n.Kind != yaml.MappingNode {
		d.errorf(n, CodeInvalidType, path, "must be a mapping of %s", what)
		return nil, false
	}
	seen := map[string]bool{}
	out := make([]entry, 0, len(n.Content)/2)
	for i := 0; i+1 < len(n.Content); i += 2 {
		k, v := resolve(n.Content[i]), n.Content[i+1]
		if k.Kind != yaml.ScalarNode || k.Tag == "!!merge" {
			d.errorf(k, CodeInvalidType, path, "keys must be plain names")
			continue
		}
		if seen[k.Value] {
			d.errorf(k, CodeDuplicateKey, join(path, k.Value), "is set twice")
			continue
		}
		seen[k.Value] = true
		out = append(out, entry{key: k.Value, keyN: k, value: v})
	}
	return out, true
}

type valueFunc func(d *decoder, n *yaml.Node, path string) (any, bool)

type field struct {
	key      string
	required bool
	value    valueFunc
}

func knownKeys(fields []field) string {
	keys := make([]string, len(fields))
	for i, f := range fields {
		keys[i] = f.key
	}
	return strings.Join(keys, ", ")
}

func (d *decoder) fields(n *yaml.Node, path, what string, fields []field) (map[string]any, bool) {
	entries, ok := d.mapping(n, path, what)
	if !ok {
		return nil, false
	}
	byKey := map[string]field{}
	for _, f := range fields {
		byKey[f.key] = f
	}
	out := map[string]any{}
	for _, e := range entries {
		fp := join(path, e.key)
		if strings.HasPrefix(e.key, "x-") {
			continue
		}
		f, known := byKey[e.key]
		if !known {
			d.errorf(e.keyN, CodeUnknownField, fp, "is not a known key (known: %s)", knownKeys(fields))
			continue
		}
		d.pos[fp] = posOf(resolve(e.value))
		if v, ok := f.value(d, e.value, fp); ok {
			out[e.key] = v
		}
	}
	for _, f := range fields {
		if !f.required {
			continue
		}
		if _, set := d.pos[join(path, f.key)]; !set {
			d.errorf(resolve(n), CodeRequiredField, join(path, f.key), "is required")
		}
	}
	return out, true
}

func object(fields []field, what string) valueFunc {
	return func(d *decoder, n *yaml.Node, path string) (any, bool) {
		return d.fields(n, path, what, fields)
	}
}

func scalarString(d *decoder, n *yaml.Node, path string) (string, bool) {
	n = resolve(n)
	if n == nil || n.Kind != yaml.ScalarNode || n.Tag != "!!str" {
		if n != nil && n.Kind == yaml.ScalarNode && n.Tag != "!!null" {
			d.errorf(n, CodeInvalidType, path, "must be a string (put it in quotes)")
		} else {
			d.errorf(n, CodeInvalidType, path, "must be a string")
		}
		return "", false
	}
	return n.Value, true
}

func str(maxRunes int) valueFunc {
	return func(d *decoder, n *yaml.Node, path string) (any, bool) {
		s, ok := scalarString(d, n, path)
		if !ok {
			return nil, false
		}
		switch length := utf8.RuneCountInString(s); {
		case length == 0:
			d.errorf(resolve(n), CodeInvalidValue, path, "must not be empty")
			return nil, false
		case length > maxRunes:
			d.errorf(resolve(n), CodeInvalidValue, path, "must be at most %d characters", maxRunes)
			return nil, false
		}
		return s, true
	}
}

func text(maxBytes int, allowEmpty bool) valueFunc {
	return func(d *decoder, n *yaml.Node, path string) (any, bool) {
		s, ok := scalarString(d, n, path)
		if !ok {
			return nil, false
		}
		switch {
		case !allowEmpty && strings.TrimSpace(s) == "":
			d.errorf(resolve(n), CodeInvalidValue, path, "must not be empty")
			return nil, false
		case len(s) > maxBytes:
			d.errorf(resolve(n), CodeInvalidValue, path, "must be at most %d KiB", maxBytes>>10)
			return nil, false
		}
		return s, true
	}
}

func pattern(re *regexp.Regexp, code, message string) valueFunc {
	return func(d *decoder, n *yaml.Node, path string) (any, bool) {
		s, ok := scalarString(d, n, path)
		if !ok {
			return nil, false
		}
		if !re.MatchString(s) {
			d.errorf(resolve(n), code, path, "%s, not %q", message, s)
			return nil, false
		}
		return s, true
	}
}

func enum(values ...string) valueFunc {
	return func(d *decoder, n *yaml.Node, path string) (any, bool) {
		s, ok := scalarString(d, n, path)
		if !ok {
			return nil, false
		}
		for _, v := range values {
			if s == v {
				return s, true
			}
		}
		d.errorf(resolve(n), CodeInvalidValue, path, "must be one of %s, not %q", strings.Join(values, ", "), s)
		return nil, false
	}
}

func boolean(d *decoder, n *yaml.Node, path string) (any, bool) {
	n = resolve(n)
	if n == nil || n.Kind != yaml.ScalarNode || n.Tag != "!!bool" {
		d.errorf(n, CodeInvalidType, path, "must be true or false")
		return nil, false
	}
	v, err := strconv.ParseBool(n.Value)
	if err != nil {
		d.errorf(n, CodeInvalidType, path, "must be true or false")
		return nil, false
	}
	return v, true
}

func integer(minV, maxV int64) valueFunc {
	return func(d *decoder, n *yaml.Node, path string) (any, bool) {
		n = resolve(n)
		if n == nil || n.Kind != yaml.ScalarNode || n.Tag != "!!int" {
			d.errorf(n, CodeInvalidType, path, "must be a whole number")
			return nil, false
		}
		v, err := strconv.ParseInt(n.Value, 0, 64)
		if err != nil {
			d.errorf(n, CodeInvalidType, path, "must be a whole number")
			return nil, false
		}
		if v < minV || v > maxV {
			d.errorf(n, CodeInvalidValue, path, "must be from %d to %d", minV, maxV)
			return nil, false
		}
		return v, true
	}
}

func duration(minD, maxD time.Duration, allowNever bool) valueFunc {
	return func(d *decoder, n *yaml.Node, path string) (any, bool) {
		s, ok := scalarString(d, n, path)
		if !ok {
			return nil, false
		}
		if allowNever && s == Never {
			return s, true
		}
		v, err := ParseDuration(s)
		if err != nil {
			if allowNever {
				d.errorf(resolve(n), CodeInvalidDuration, path, "%v, or never", err)
			} else {
				d.errorf(resolve(n), CodeInvalidDuration, path, "%v", err)
			}
			return nil, false
		}
		if v < minD || v > maxD {
			d.errorf(resolve(n), CodeInvalidDuration, path, "must be from %s to %s", FormatDuration(minD), FormatDuration(maxD))
			return nil, false
		}
		return FormatDuration(v), true
	}
}

func email(d *decoder, n *yaml.Node, path string) (any, bool) {
	s, ok := scalarString(d, n, path)
	if !ok {
		return nil, false
	}
	if len(s) > 320 || !emailRE.MatchString(s) {
		d.errorf(resolve(n), CodeInvalidValue, path, "must be an organization member's email, not %q", s)
		return nil, false
	}
	return strings.ToLower(s), true
}

var refName = pattern(resourceNameRE, CodeInvalidName, "must be a resource name (lowercase letters, digits and -, starting with a letter, at most 63 characters)")

func repo(d *decoder, n *yaml.Node, path string) (any, bool) {
	s, ok := scalarString(d, n, path)
	if !ok {
		return nil, false
	}
	normalized, ok := NormalizeRepo(s)
	if !ok || !fileRepoRE.MatchString(s) {
		d.errorf(resolve(n), CodeInvalidValue, path, "must be a GitHub repository written github.com/<owner>/<repo>, not %q", s)
		return nil, false
	}
	return normalized, true
}

func list(item valueFunc, minItems, maxItems int, unique bool) valueFunc {
	return func(d *decoder, n *yaml.Node, path string) (any, bool) {
		n = resolve(n)
		if n == nil || n.Kind != yaml.SequenceNode {
			d.errorf(n, CodeInvalidType, path, "must be a list")
			return nil, false
		}
		if len(n.Content) < minItems || len(n.Content) > maxItems {
			if minItems == 0 {
				d.errorf(n, CodeInvalidValue, path, "may hold at most %d entries", maxItems)
			} else {
				d.errorf(n, CodeInvalidValue, path, "must hold %d to %d entries", minItems, maxItems)
			}
			return nil, false
		}
		out := make([]any, 0, len(n.Content))
		seen := map[string]bool{}
		good := true
		for i, child := range n.Content {
			ip := fmt.Sprintf("%s[%d]", path, i)
			d.pos[ip] = posOf(resolve(child))
			v, ok := item(d, child, ip)
			if !ok {
				good = false
				continue
			}
			if s, isString := v.(string); unique && isString {
				if seen[s] {
					d.errorf(resolve(child), CodeDuplicateItem, ip, "%q is listed twice", s)
					good = false
					continue
				}
				seen[s] = true
			}
			out = append(out, v)
		}
		return out, good
	}
}

func either(scalar, mapping valueFunc, what string) valueFunc {
	return func(d *decoder, n *yaml.Node, path string) (any, bool) {
		r := resolve(n)
		switch {
		case r != nil && r.Kind == yaml.MappingNode:
			return mapping(d, n, path)
		case r != nil && r.Kind == yaml.ScalarNode && r.Tag == "!!str":
			return scalar(d, n, path)
		}
		d.errorf(r, CodeInvalidType, path, "must be %s", what)
		return nil, false
	}
}

var projectStepFields = []field{
	{key: "command", required: true, value: str(4096)},
	{key: "repository", value: str(100)},
	{key: "timeout", value: duration(time.Minute, 120*time.Minute, false)},
}

var projectStep = either(str(4096), object(projectStepFields, "step settings (command, repository, timeout)"), "a command or { command, repository?, timeout? }")

var imageStepFields = []field{
	{key: "run", required: true, value: str(16384)},
	{key: "timeout", value: duration(time.Minute, 60*time.Minute, false)},
	{key: "user", value: enum("root", "ao")},
}

var imageStep = either(str(16384), object(imageStepFields, "step settings (run, timeout, user)"), "a command or { run, timeout?, user? }")

var agentFields = []field{
	{key: "harness", value: str(120)},
	{key: "model", value: str(200)},
	{key: "effort", value: str(40)},
	{key: "mode", value: str(40)},
}

func envName(d *decoder, n *yaml.Node, path string) (any, bool) {
	s, ok := scalarString(d, n, path)
	if !ok {
		return nil, false
	}
	if !envNameRE.MatchString(s) {
		d.errorf(resolve(n), CodeInvalidValue, path, "%q is not a variable name (letters, digits and _, not starting with a digit); list names only, never values", s)
		return nil, false
	}
	upper := strings.ToUpper(s)
	if strings.HasPrefix(upper, "AO_") {
		d.errorf(resolve(n), CodeReservedEnvName, path, "%s is reserved: names starting with AO_ belong to AO", s)
		return nil, false
	}
	for _, reserved := range ReservedEnvNames {
		if upper == reserved {
			d.errorf(resolve(n), CodeReservedEnvName, path, "%s is reserved by the sandbox or a coding agent's login; connect agents in Settings instead", s)
			return nil, false
		}
	}
	return s, true
}

var projectFields = []field{
	{key: "repo", required: true, value: repo},
	{key: "display_name", value: str(80)},
	{key: "branch", value: str(255)},
	{key: "harness", value: str(120)},
	{key: "model", value: str(200)},
	{key: "effort", value: str(40)},
	{key: "mode", value: str(40)},
	{key: "orchestrator", value: object(agentFields, "agent settings (harness, model, effort, mode)")},
	{key: "setup", value: list(projectStep, 0, 20, false)},
	{key: "cleanup", value: list(projectStep, 0, 20, false)},
	{key: "repos", value: list(repo, 0, 20, true)},
	{key: "env", value: list(envName, 0, 100, true)},
	{key: "refresh", value: list(projectStep, 0, 20, false)},
	{key: "services", value: namedCommands(10)},
	{key: "commands", value: namedCommands(20)},
	{key: "snapshot", value: object(snapshotFields, "snapshot settings (enabled, refresh_every)")},
	{key: "adopt", value: boolean},
	{key: "id", value: pattern(uuidRE, CodeInvalidValue, "must be a project id (a UUID)")},
}

var snapshotFields = []field{
	{key: "enabled", value: boolean},
	{key: "refresh_every", value: duration(15*time.Minute, 24*time.Hour, false)},
}

var commandNameRE = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}$`)

func namedCommands(maxEntries int) valueFunc {
	return func(d *decoder, n *yaml.Node, path string) (any, bool) {
		entries, ok := d.mapping(n, path, "names to commands")
		if !ok {
			return nil, false
		}
		if len(entries) > maxEntries {
			d.errorf(resolve(n), CodeInvalidValue, path, "may hold at most %d entries", maxEntries)
			return nil, false
		}
		out := make(map[string]any, len(entries))
		good := true
		for _, e := range entries {
			p := join(path, e.key)
			d.pos[p] = posOf(e.keyN)
			if !commandNameRE.MatchString(e.key) {
				d.errorf(e.keyN, CodeInvalidValue, p, "%q is not a command name (lowercase letters, digits and -, starting with a letter, at most 40)", e.key)
				good = false
				continue
			}
			v, ok := text(4096, false)(d, e.value, p)
			if !ok {
				good = false
				continue
			}
			out[e.key] = v
		}
		return out, good
	}
}

func imageFrom(d *decoder, n *yaml.Node, path string) (any, bool) {
	s, ok := scalarString(d, n, path)
	if !ok {
		return nil, false
	}
	if s != BaseImage && !imageFromRE.MatchString(s) {
		d.errorf(resolve(n), CodeFromUnsupported, path, "must be %s or image:<name> of an image in this file, not %q (other images are not supported yet)", BaseImage, s)
		return nil, false
	}
	return s, true
}

var imageFields = []field{
	{key: "from", value: imageFrom},
	{key: "setup", value: list(imageStep, 0, 50, false)},
	{key: "desktop", value: boolean},
	{key: "adopt", value: boolean},
}

func shared(d *decoder, n *yaml.Node, path string) (any, bool) {
	r := resolve(n)
	if r != nil && r.Kind == yaml.ScalarNode && r.Tag == "!!str" {
		if r.Value != "org" {
			d.errorf(r, CodeInvalidValue, path, "must be a list of member emails or org, not %q", r.Value)
			return nil, false
		}
		return "org", true
	}
	if r == nil || r.Kind != yaml.SequenceNode {
		d.errorf(r, CodeInvalidType, path, "must be a list of member emails or org")
		return nil, false
	}
	v, ok := list(email, 1, 100, true)(d, n, path)
	items, isList := v.([]any)
	if !ok || !isList {
		return nil, false
	}
	return sortedUniqueStrings(items), true
}

var sleepFields = []field{
	{key: "after", value: duration(5*time.Minute, 7*day, false)},
	{key: "deep_after", value: duration(time.Hour, 30*day, true)},
}

var computerFields = []field{
	{key: "image", required: true, value: refName},
	{key: "owner", value: email},
	{key: "shared", value: shared},
	{key: "size", value: enum(Sizes...)},
	{key: "desktop", value: boolean},
	{key: "max_sessions", value: integer(1, 16)},
	{key: "sleep", value: object(sleepFields, "sleep settings (after, deep_after)")},
	{key: "project", value: refName},
	{key: "compute", value: pattern(computeRE, CodeInvalidValue, "must be freestyle, boat or byo:<connection label>")},
	{key: "adopt", value: boolean},
}

func orchestratorRepo(d *decoder, n *yaml.Node, path string) (any, bool) {
	s, ok := scalarString(d, n, path)
	if !ok {
		return nil, false
	}
	if resourceNameRE.MatchString(s) {
		return s, true
	}
	if normalized, ok := NormalizeRepo(s); ok && fileRepoRE.MatchString(s) {
		return normalized, true
	}
	d.errorf(resolve(n), CodeInvalidValue, path, "must be a project name or github.com/<owner>/<repo>, not %q", s)
	return nil, false
}

var orchestratorFields = []field{
	{key: "owner", value: email},
	{key: "project", value: refName},
	{key: "display_name", value: str(64)},
	{key: "color", value: color},
	{key: "objective", value: text(16<<10, true)},
	{key: "repos", value: list(orchestratorRepo, 0, 20, true)},
	{key: "adopt", value: boolean},
}

func color(d *decoder, n *yaml.Node, path string) (any, bool) {
	s, ok := scalarString(d, n, path)
	if !ok {
		return nil, false
	}
	if len(s) > 32 || !colorRE.MatchString(s) {
		d.errorf(resolve(n), CodeInvalidValue, path, `must be a look such as "blue" or "blue.fox", at most 32 characters, not %q`, s)
		return nil, false
	}
	return s, true
}

func schedule(d *decoder, n *yaml.Node, path string) (any, bool) {
	r := resolve(n)
	var source string
	var at *yaml.Node
	switch {
	case r != nil && r.Kind == yaml.ScalarNode && r.Tag == "!!str":
		if !cronLikeRE.MatchString(r.Value) || strings.Contains(strings.ToUpper(r.Value), "FREQ=") {
			d.errorf(r, CodeInvalidSchedule, path, "must be 5-field cron such as \"0 2 * * 1-5\", or { rrule: \"FREQ=...\" } for an RRULE")
			return nil, false
		}
		source, at = r.Value, r
	case r != nil && r.Kind == yaml.MappingNode:
		v, ok := d.fields(n, path, "{ rrule }", []field{{key: "rrule", required: true, value: str(1000)}})
		if !ok {
			return nil, false
		}
		text, ok := v["rrule"].(string)
		if !ok {
			return nil, false
		}
		source, at = text, r
		if rn := nodeAt(r, "rrule"); rn != nil {
			at = rn
		}
	default:
		d.errorf(r, CodeInvalidType, path, "must be 5-field cron or { rrule: \"...\" }")
		return nil, false
	}
	if _, err := parseSchedule(source); err != nil {
		d.errorf(at, CodeInvalidSchedule, path, "%v", err)
		return nil, false
	}
	return normSchedule(scheduleValue(r, source)), true
}

func scheduleValue(r *yaml.Node, source string) any {
	if r.Kind == yaml.MappingNode {
		return map[string]any{"rrule": source}
	}
	return source
}

func nodeAt(n *yaml.Node, key string) *yaml.Node {
	n = resolve(n)
	if n == nil || n.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(n.Content); i += 2 {
		if n.Content[i].Value == key {
			return resolve(n.Content[i+1])
		}
	}
	return nil
}

func timezone(d *decoder, n *yaml.Node, path string) (any, bool) {
	s, ok := scalarString(d, n, path)
	if !ok {
		return nil, false
	}
	if s == "" || s == "Local" || len(s) > 64 {
		d.errorf(resolve(n), CodeInvalidTimezone, path, "must be an IANA timezone such as Europe/Stockholm, not %q", s)
		return nil, false
	}
	if _, err := time.LoadLocation(s); err != nil {
		d.errorf(resolve(n), CodeInvalidTimezone, path, "must be an IANA timezone such as Europe/Stockholm, not %q", s)
		return nil, false
	}
	return s, true
}

var automationFields = []field{
	{key: "project", required: true, value: refName},
	{key: "schedule", required: true, value: schedule},
	{key: "timezone", value: timezone},
	{key: "prompt", required: true, value: text(32<<10, false)},
	{key: "harness", value: str(120)},
	{key: "model", value: str(200)},
	{key: "effort", value: str(40)},
	{key: "mode", value: enum("standard", "trusted")},
	{key: "enabled", value: boolean},
	{key: "max_runtime", value: duration(5*time.Minute, 8*time.Hour, false)},
	{key: "delete_session_on_complete", value: boolean},
	{key: "adopt", value: boolean},
}

var resourceFields = map[Type][]field{
	TypeProject:      projectFields,
	TypeImage:        imageFields,
	TypeComputer:     computerFields,
	TypeOrchestrator: orchestratorFields,
	TypeAutomation:   automationFields,
}

var topLevelKeys = []string{"apiVersion", "kind", "metadata", "projects", "images", "computers", "orchestrators", "automations"}

func (d *decoder) file(root *yaml.Node, f *File) {
	root = resolve(root)
	if root == nil || isNull(root) {
		d.errorf(root, CodeEmptyFile, "", "the file is empty; start from `ao export`")
		return
	}
	entries, ok := d.mapping(root, "", "keys (apiVersion, kind, metadata, projects, images, computers, orchestrators, automations)")
	if !ok {
		return
	}
	byType := map[Type][]Resource{}
	seen := map[string]bool{}
	for _, e := range entries {
		seen[e.key] = true
		if strings.HasPrefix(e.key, "x-") {
			continue
		}
		d.pos[e.key] = posOf(resolve(e.value))
		switch e.key {
		case "apiVersion":
			if s, ok := scalarString(d, e.value, e.key); ok {
				f.APIVersion = s
				if s != APIVersion {
					d.errorf(resolve(e.value), CodeAPIVersion, e.key, "must be %s, not %q", APIVersion, s)
				}
			}
		case "kind":
			if s, ok := scalarString(d, e.value, e.key); ok {
				f.Kind = s
				if s != KindSetup {
					d.errorf(resolve(e.value), CodeKind, e.key, "must be %s, not %q", KindSetup, s)
				}
			}
		case "metadata":
			d.metadata(e.value, f)
		case "$schema":
			scalarString(d, e.value, e.key)
		default:
			t, known := sectionType(e.key)
			if !known {
				d.errorf(e.keyN, CodeUnknownField, e.key, "is not a known key (known: %s)", strings.Join(topLevelKeys, ", "))
				continue
			}
			byType[t] = d.section(t, e.value)
		}
	}
	for _, key := range []string{"apiVersion", "kind", "metadata"} {
		if !seen[key] {
			d.errorf(root, CodeRequiredField, key, "is required")
		}
	}
	for _, t := range Types {
		f.Resources = append(f.Resources, byType[t]...)
	}
}

func sectionType(key string) (Type, bool) {
	for _, t := range Types {
		if t.Section() == key && key != "" {
			return t, true
		}
	}
	return "", false
}

func (d *decoder) metadata(n *yaml.Node, f *File) {
	v, ok := d.fields(n, "metadata", "metadata (name, org)", []field{
		{key: "name", required: true, value: pattern(setNameRE, CodeInvalidName, "must be lowercase letters, digits and -, starting with a letter or digit, at most 63 characters")},
		{key: "org", value: str(200)},
	})
	if !ok {
		return
	}
	f.Metadata.Name, _ = v["name"].(string)
	f.Metadata.Org, _ = v["org"].(string)
}

func (d *decoder) section(t Type, n *yaml.Node) []Resource {
	if isNull(n) {
		return nil
	}
	section := t.Section()
	entries, ok := d.mapping(n, section, string(t)+" names to "+string(t)+" settings")
	if !ok {
		return nil
	}
	var out []Resource
	for _, e := range entries {
		path := join(section, e.key)
		if strings.HasPrefix(e.key, "x-") {
			continue
		}
		if !resourceNameRE.MatchString(e.key) {
			d.errorf(e.keyN, CodeInvalidName, path, "names use lowercase letters, digits and -, start with a letter, and are at most 63 characters")
		}
		values, ok := d.fields(e.value, path, string(t)+" settings", resourceFields[t])
		if !ok {
			continue
		}
		d.rules(t, e.value, path)
		r := Resource{Address: Address{Type: t, Name: e.key}, Pos: posOf(e.keyN), Fields: map[string]Pos{}}
		r.Adopt, _ = values["adopt"].(bool)
		r.ID, _ = values["id"].(string)
		r.ID = strings.ToLower(r.ID)
		for p, at := range d.pos {
			if rest, found := strings.CutPrefix(p, path+"."); found && rest != "adopt" && rest != "id" {
				r.Fields[rest] = at
			}
		}
		r.Spec = Canonical(t, values)
		out = append(out, r)
	}
	return out
}

func (d *decoder) rules(t Type, n *yaml.Node, path string) {
	_, owner := d.pos[join(path, "owner")]
	switch t {
	case TypeComputer:
		_, isShared := d.pos[join(path, "shared")]
		if owner == isShared {
			d.errorf(resolve(n), CodeOwnerXorShared, path, "set owner (a personal computer) or shared (a list of members, or org), not both and not neither")
		}
	case TypeOrchestrator:
		_, project := d.pos[join(path, "project")]
		if owner == project {
			d.errorf(resolve(n), CodeOwnerXorProject, path, "set owner (a private orchestrator) or project (the shared orchestrator of a project), not both and not neither")
		}
		if _, repos := d.pos[join(path, "repos")]; repos && project && !owner {
			d.errorf(nodeAt(n, "repos"), CodeReposPrivateOnly, join(path, "repos"), "only a private orchestrator (owner) lists repos; a shared one uses its project's repositories")
		}
	}
}
