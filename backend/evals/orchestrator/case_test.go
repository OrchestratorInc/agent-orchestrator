//go:build !windows

package orchestratoreval

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

type evalCase struct {
	ID       string     `yaml:"id"`
	Group    string     `yaml:"group"`
	Category string     `yaml:"category"`
	Why      string     `yaml:"why"`
	Setup    caseSetup  `yaml:"setup"`
	Events   []rawEvent `yaml:"events"`
	End      string     `yaml:"end"`
	Expect   []check    `yaml:"expect"`
	Judge    []string   `yaml:"judge"`

	events []event
	end    time.Duration
	file   string
}

type caseSetup struct {
	Project      map[string]string     `yaml:"project"`
	Workers      map[string]workerSpec `yaml:"workers"`
	StartMessage string                `yaml:"start_message"`
}

type workerSpec struct {
	Task      string `yaml:"task"`
	OnMessage string `yaml:"on_message"`
	Prestart  bool   `yaml:"prestart"`
}

type rawEvent struct {
	At            string   `yaml:"at"`
	After         string   `yaml:"after"`
	Worker        string   `yaml:"worker"`
	Report        string   `yaml:"report"`
	Note          string   `yaml:"note"`
	ConfirmsWatch bool     `yaml:"confirms_watch"`
	Turn          string   `yaml:"turn"`
	User          string   `yaml:"user"`
	Pause         *bool    `yaml:"pause"`
	Every         string   `yaml:"every"`
	From          string   `yaml:"from"`
	To            string   `yaml:"to"`
	Workers       []string `yaml:"workers"`
	RepeatEvery   int      `yaml:"repeat_every"`
}

type eventKind string

const (
	evReport eventKind = "report"
	evTurn   eventKind = "turn"
	evUser   eventKind = "user"
	evPause  eventKind = "pause"
)

type event struct {
	ID            string
	Kind          eventKind
	At            time.Duration
	After         *timeRef
	Worker        string
	State         string
	Note          string
	ConfirmsWatch bool
	TurnStart     bool
	Text          string
	Pause         bool
}

type timeRef struct {
	Ref    string
	Offset time.Duration
}

type check struct {
	Kind string
	Args map[string]any
}

func (c *check) UnmarshalYAML(n *yaml.Node) error {
	switch n.Kind {
	case yaml.ScalarNode:
		c.Kind = n.Value
		return nil
	case yaml.MappingNode:
		if len(n.Content) != 2 {
			return fmt.Errorf("line %d: an expect entry has exactly one check name", n.Line)
		}
		c.Kind = n.Content[0].Value
		if n.Content[1].Kind == yaml.ScalarNode {
			c.Args = map[string]any{"value": n.Content[1].Value}
			return nil
		}
		return n.Content[1].Decode(&c.Args)
	}
	return fmt.Errorf("line %d: unexpected expect entry", n.Line)
}

func (c check) String() string {
	if len(c.Args) == 0 {
		return c.Kind
	}
	keys := make([]string, 0, len(c.Args))
	for k := range c.Args {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s: %v", k, c.Args[k]))
	}
	return c.Kind + " {" + strings.Join(parts, ", ") + "}"
}

func (c check) str(key string) string {
	v, ok := c.Args[key]
	if !ok || v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

func (c check) num(key string) (int, bool) {
	s := c.str(key)
	if s == "" {
		return 0, false
	}
	n, err := strconv.Atoi(s)
	return n, err == nil
}

func (c check) strs(key string) []string {
	switch v := c.Args[key].(type) {
	case []any:
		out := make([]string, 0, len(v))
		for _, x := range v {
			out = append(out, fmt.Sprint(x))
		}
		return out
	case nil:
		return nil
	default:
		return []string{fmt.Sprint(v)}
	}
}

var validGroups = map[string]bool{"must-pass": true, "improving": true}
var validCategories = map[string]bool{"respond": true, "anticipate": true, "follow-through": true, "recover": true, "restrain": true, "context": true}
var validStates = map[string]bool{"checkpoint": true, "needs_input": true, "stuck": true, "blocked": true, "done": true, "waiting": true}

func loadCases(dir string) ([]*evalCase, error) {
	files, err := filepath.Glob(filepath.Join(dir, "*.yaml"))
	if err != nil {
		return nil, err
	}
	sort.Strings(files)
	var out []*evalCase
	seen := map[string]bool{}
	for _, f := range files {
		c, err := loadCase(f)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", filepath.Base(f), err)
		}
		if seen[c.ID] {
			return nil, fmt.Errorf("%s: duplicate case id %q", filepath.Base(f), c.ID)
		}
		seen[c.ID] = true
		out = append(out, c)
	}
	return out, nil
}

func loadCase(path string) (*evalCase, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var c evalCase
	dec := yaml.NewDecoder(strings.NewReader(string(raw)))
	dec.KnownFields(true)
	if err := dec.Decode(&c); err != nil {
		return nil, err
	}
	c.file = path
	if want := strings.TrimSuffix(filepath.Base(path), ".yaml"); c.ID != want {
		return nil, fmt.Errorf("id %q must match the file name %q", c.ID, want)
	}
	if !validGroups[c.Group] {
		return nil, fmt.Errorf("group must be must-pass or improving, not %q", c.Group)
	}
	if !validCategories[c.Category] {
		return nil, fmt.Errorf("unknown category %q", c.Category)
	}
	if strings.TrimSpace(c.Setup.StartMessage) == "" || len(c.Setup.Workers) == 0 {
		return nil, fmt.Errorf("setup needs a start_message and at least one worker")
	}
	for name, w := range c.Setup.Workers {
		if !regexp.MustCompile(`^[A-Z]$`).MatchString(name) {
			return nil, fmt.Errorf("worker names are single capital letters, not %q", name)
		}
		if w.OnMessage != "" && w.OnMessage != "resume" && w.OnMessage != "ignore" {
			return nil, fmt.Errorf("worker %s: on_message must be resume or ignore", name)
		}
	}
	if c.end, err = parseDur(c.End); err != nil {
		return nil, fmt.Errorf("end: %w", err)
	}
	if c.end <= 0 {
		return nil, fmt.Errorf("end must be positive")
	}
	if c.events, err = expandEvents(c.Events, c.Setup.Workers); err != nil {
		return nil, err
	}
	known := map[string]bool{}
	for _, e := range c.events {
		known[e.ID] = true
	}
	for _, e := range c.events {
		if e.After != nil && !refKnown(e.After.Ref, known) {
			return nil, fmt.Errorf("event %s: after refers to unknown %q", e.ID, e.After.Ref)
		}
	}
	for _, ck := range c.Expect {
		if _, ok := checkFuncs[ck.Kind]; !ok {
			return nil, fmt.Errorf("unknown check %q", ck.Kind)
		}
		for _, key := range []string{"event", "of", "from", "to"} {
			if v := ck.str(key); v != "" && !isDuration(v) && !refKnown(splitRef(v).Ref, known) {
				return nil, fmt.Errorf("check %s: %s refers to unknown %q", ck.Kind, key, v)
			}
		}
	}
	return &c, nil
}

func expandEvents(raw []rawEvent, workers map[string]workerSpec) ([]event, error) {
	var out []event
	count := map[string]int{}
	add := func(e event, base string) {
		count[base]++
		e.ID = base
		if count[base] > 1 {
			e.ID = fmt.Sprintf("%s#%d", base, count[base])
		}
		out = append(out, e)
	}
	for i, r := range raw {
		var e event
		var err error
		if r.Every != "" {
			if err := expandEvery(r, workers, add); err != nil {
				return nil, fmt.Errorf("event %d: %w", i+1, err)
			}
			continue
		}
		switch {
		case r.At != "" && r.After != "":
			return nil, fmt.Errorf("event %d: set at or after, not both", i+1)
		case r.At != "":
			if e.At, err = parseDur(r.At); err != nil {
				return nil, fmt.Errorf("event %d: %w", i+1, err)
			}
		case r.After != "":
			ref := splitRef(r.After)
			if ref.Ref == "" {
				return nil, fmt.Errorf("event %d: bad after %q", i+1, r.After)
			}
			e.After = &ref
		default:
			return nil, fmt.Errorf("event %d: needs at or after", i+1)
		}
		switch {
		case r.Report != "":
			if !validStates[r.Report] {
				return nil, fmt.Errorf("event %d: unknown report state %q", i+1, r.Report)
			}
			if _, ok := workers[r.Worker]; !ok {
				return nil, fmt.Errorf("event %d: unknown worker %q", i+1, r.Worker)
			}
			e.Kind, e.Worker, e.State, e.Note, e.ConfirmsWatch = evReport, r.Worker, r.Report, r.Note, r.ConfirmsWatch
			add(e, r.Worker+"."+r.Report)
		case r.Turn != "":
			if _, ok := workers[r.Worker]; !ok {
				return nil, fmt.Errorf("event %d: unknown worker %q", i+1, r.Worker)
			}
			if r.Turn != "start" && r.Turn != "end" {
				return nil, fmt.Errorf("event %d: turn must be start or end", i+1)
			}
			e.Kind, e.Worker, e.TurnStart = evTurn, r.Worker, r.Turn == "start"
			add(e, r.Worker+".turn_"+r.Turn)
		case r.User != "":
			e.Kind, e.Text = evUser, r.User
			add(e, "user")
		case r.Pause != nil:
			e.Kind, e.Pause = evPause, *r.Pause
			if e.Pause {
				add(e, "pause")
			} else {
				add(e, "unpause")
			}
		default:
			return nil, fmt.Errorf("event %d: needs report, turn, user or pause", i+1)
		}
	}
	return out, nil
}

func expandEvery(r rawEvent, workers map[string]workerSpec, add func(event, string)) error {
	every, err := parseDur(r.Every)
	if err != nil {
		return err
	}
	from, err := parseDur(r.From)
	if err != nil {
		return err
	}
	to, err := parseDur(r.To)
	if err != nil {
		return err
	}
	if r.Report != "checkpoint" || every <= 0 || len(r.Workers) == 0 {
		return fmt.Errorf("every: only checkpoints, with a positive every and a workers list")
	}
	n := 0
	last := map[string]string{}
	for at := from; at <= to; at += every {
		step := int((at-from)/every) + 1
		for _, w := range r.Workers {
			if _, ok := workers[w]; !ok {
				return fmt.Errorf("unknown worker %q", w)
			}
			n++
			note := fmt.Sprintf("Progress step %d", step)
			if r.RepeatEvery > 0 && n%r.RepeatEvery == 0 && last[w] != "" {
				note = last[w]
			}
			last[w] = note
			add(event{Kind: evReport, At: at, Worker: w, State: "checkpoint", Note: note}, w+".checkpoint")
		}
	}
	return nil
}

var refPattern = regexp.MustCompile(`^\s*([A-Za-z_.#()0-9]+?)\s*(?:\+\s*(.+))?$`)

func splitRef(s string) timeRef {
	m := refPattern.FindStringSubmatch(s)
	if m == nil {
		return timeRef{}
	}
	r := timeRef{Ref: m[1]}
	if m[2] != "" {
		d, err := parseDur(m[2])
		if err != nil {
			return timeRef{}
		}
		r.Offset = d
	}
	return r
}

var sentRef = regexp.MustCompile(`^orchestrator\.sent\(([A-Z])\)$`)
var silentRef = regexp.MustCompile(`^[A-Z]\.silent(#\d+)?$`)

func refKnown(ref string, known map[string]bool) bool {
	return known[ref] || ref == "end" || ref == "timer.due" || sentRef.MatchString(ref) || silentRef.MatchString(ref)
}

func isDuration(s string) bool {
	_, err := parseDur(s)
	return err == nil
}

func parseDur(s string) (time.Duration, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, fmt.Errorf("missing duration")
	}
	var total time.Duration
	for _, part := range strings.Split(s, "+") {
		d, err := time.ParseDuration(strings.TrimSpace(part))
		if err != nil {
			return 0, fmt.Errorf("bad duration %q", s)
		}
		total += d
	}
	return total, nil
}
