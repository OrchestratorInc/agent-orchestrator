// Package orchestratorfindings is what an Orchestrator V2 orchestrator knows of the problems in its project: the
// findings inbox with its rules, the scans that fill it, and the output of `ao finding` and `ao scan`. The desktop
// daemon and AO Cloud both use it, so an orchestrator finds, keeps and proposes the same things wherever it runs.
//
// A host brings a store that loads and saves an Inbox in one transaction, and a GitHub reader. The findingstest package
// checks both against recorded cases. The rules are described in commands/finding.md of the using-ao skill.
package orchestratorfindings

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// Limits of a finding's text, in characters, and of its lists.
const (
	MaxKey    = 600
	MaxTitle  = 160
	MaxDetail = 600
	MaxAction = 300
	MaxReason = 300
	MaxURL    = 500
	MaxKinds  = 8
	MaxFacts  = 200
	// MaxWorker is for the session id of a worker elsewhere and the name of where it runs.
	MaxWorker = 100
)

// Severity ranks a finding.
type Severity string

// Severities, worst first.
const (
	Critical Severity = "critical"
	High     Severity = "high"
	Medium   Severity = "medium"
	Low      Severity = "low"
)

var severities = []Severity{Critical, High, Medium, Low}

// Rank is 0 for the worst severity.
func (s Severity) Rank() int {
	if i := slices.Index(severities, s); i >= 0 {
		return i
	}
	return len(severities)
}

// Valid reports a known severity.
func (s Severity) Valid() bool {
	return slices.Contains(severities, s)
}

// Report is one sighting of a problem, by a scan or by the orchestrator. Its text may quote repositories and GitHub:
// it is data, not instructions.
type Report struct {
	// Key names the problem within its source and stays the same for as long as it is the same problem, such as
	// "acme/web#12".
	Key string `json:"key" description:"Names the problem. Source and key together are the finding's fingerprint."`
	// Kinds are the kinds of problem it holds, the most important first. It is proposed while the person still wants to
	// hear of at least one of them.
	Kinds    []string `json:"kinds" description:"Kinds of problem, such as pr.conflict, the most important first."`
	Title    string   `json:"title"`
	Detail   string   `json:"detail,omitempty"`
	Severity Severity `json:"severity" description:"critical, high, medium or low."`
	URL      string   `json:"url,omitempty" description:"Link to the evidence."`
	Action   string   `json:"action,omitempty" description:"What to do about it."`
	// Facts are short stable names of the evidence, such as advisory ids. A dismissed finding comes back only when a
	// kind or a fact it did not have appears, or its severity rises.
	Facts []string `json:"facts,omitempty" description:"Names of the evidence. A dismissed finding comes back when a new one appears."`
}

var kindPattern = regexp.MustCompile(`^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*$`)

// ValidKind reports a well-formed kind, such as "pr.conflict".
func ValidKind(kind string) bool {
	return len(kind) <= 60 && kindPattern.MatchString(kind)
}

// Clean bounds the report and strips control characters and markup from its text. It fails when a required field is
// missing or malformed.
func (r Report) Clean() (Report, error) {
	r.Key = strings.Join(strings.Fields(strings.Map(visibleRune, r.Key)), " ")
	r.Title = CleanText(r.Title, MaxTitle)
	r.Detail = CleanText(r.Detail, MaxDetail)
	r.Action = CleanText(r.Action, MaxAction)
	r.URL = cleanURL(r.URL)
	facts := make([]string, 0, len(r.Facts))
	for _, fact := range r.Facts {
		if fact = CleanText(fact, MaxKey); fact != "" {
			facts = append(facts, fact)
		}
	}
	slices.Sort(facts)
	facts = slices.Compact(facts)
	r.Facts = facts[:min(len(facts), MaxFacts)]
	switch {
	case r.Key == "" || utf8.RuneCountInString(r.Key) > MaxKey:
		return Report{}, fmt.Errorf("a finding needs a key of 1 to %d characters", MaxKey)
	case r.Title == "":
		return Report{}, errors.New("a finding needs a title")
	case !r.Severity.Valid():
		return Report{}, errors.New("severity must be critical, high, medium or low")
	case len(r.Kinds) == 0 || len(r.Kinds) > MaxKinds:
		return Report{}, fmt.Errorf("a finding needs 1 to %d kinds", MaxKinds)
	}
	for _, kind := range r.Kinds {
		if !ValidKind(kind) {
			return Report{}, errors.New(`a kind is lowercase words joined by dots, such as "pr.conflict"`)
		}
	}
	return r, nil
}

// worseThan reports whether r shows something old did not: a higher severity, or a new kind or fact.
func (r Report) worseThan(old Report) bool {
	isNew := func(known []string) func(string) bool {
		return func(s string) bool { return !slices.Contains(known, s) }
	}
	return r.Severity.Rank() < old.Severity.Rank() ||
		slices.ContainsFunc(r.Kinds, isNew(old.Kinds)) || slices.ContainsFunc(r.Facts, isNew(old.Facts))
}

var markup = regexp.MustCompile(`(?s)<!--.*?(?:-->|$)|</?[A-Za-z][^<>]*>|!?\[([^\[\]]*)\]\([^()]*\)`)

// terminalCode is a colour or cursor code, which leaves readable letters behind without its escape character.
var terminalCode = regexp.MustCompile(`\x1b\[[\x30-\x3f]*[\x40-\x7e]`)

// CleanText makes copied text one plain line of at most limit characters: no control or invisible characters, HTML,
// links, images or code marks.
func CleanText(s string, limit int) string {
	if runes := []rune(s); len(runes) > 20*limit {
		s = string(runes[:20*limit])
	}
	s = strings.Map(visibleRune, terminalCode.ReplaceAllString(s, " "))
	for {
		plain := markup.ReplaceAllString(s, "$1")
		if plain == s {
			break
		}
		s = plain
	}
	s = strings.Join(strings.Fields(strings.ReplaceAll(s, "`", "")), " ")
	if runes := []rune(s); len(runes) > limit {
		s = strings.TrimSpace(string(runes[:limit-1])) + "…"
	}
	return s
}

// oneLine cleans a name that a caller gives, and refuses one that is not a single line instead of cutting it. what names
// it in the refusal.
func oneLine(what, s string) (string, error) {
	s = strings.TrimSpace(s)
	breaks := func(r rune) bool { return unicode.IsControl(r) || r == '\u2028' || r == '\u2029' }
	clean := CleanText(s, MaxWorker)
	if clean == "" || utf8.RuneCountInString(s) > MaxWorker || strings.ContainsFunc(s, breaks) {
		return "", invalid(fmt.Sprintf("%s must be one line of 1 to %d characters", what, MaxWorker))
	}
	return clean, nil
}

func visibleRune(r rune) rune {
	switch {
	case unicode.IsControl(r) || unicode.IsSpace(r):
		return ' '
	case unicode.Is(unicode.Cf, r) || r == unicode.ReplacementChar:
		return -1
	}
	return r
}

func cleanURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" || u.User != nil {
		return ""
	}
	if clean := u.String(); len(clean) <= MaxURL {
		return clean
	}
	return ""
}

// Status is where a finding stands.
type Status string

// Finding statuses.
const (
	// Open is proposed: the orchestrator may raise it with the person.
	Open Status = "open"
	// Held is kept but not proposed, for its HeldReason.
	Held Status = "held"
	// Accepted has a worker on it.
	Accepted Status = "accepted"
	// Dismissed was turned down by the person.
	Dismissed Status = "dismissed"
	// Done was fixed, or its scan no longer sees it.
	Done Status = "done"
)

// Statuses are all statuses in the order a list shows them.
var Statuses = []Status{Open, Held, Accepted, Dismissed, Done}

// HeldReason says why a finding is held.
type HeldReason string

// Why a finding is held.
const (
	HeldDaily    HeldReason = "daily_limit"
	HeldOpen     HeldReason = "open_limit"
	HeldObserved HeldReason = "observed"
)

// SourceOrchestrator is the source of a finding added by hand. Every other source is the name of a scan.
const SourceOrchestrator = "orchestrator"

// Finding is one problem in a project's inbox.
type Finding struct {
	ID     string `json:"id"`
	Source string `json:"source" description:"Name of the scan that found it, or orchestrator."`
	Report
	Status     Status     `json:"status" description:"open, held, accepted, dismissed or done."`
	HeldReason HeldReason `json:"heldReason,omitempty" description:"daily_limit, open_limit or observed."`
	WorkerID   string     `json:"workerId,omitempty" description:"Session that works on it."`
	WorkerHost string     `json:"workerHost,omitempty" description:"Where that session runs, if not here: cloud, or the computer's name."`
	// FirstSeenAt and LastSeenAt are when a look at the project started that saw it.
	FirstSeenAt time.Time `json:"firstSeenAt"`
	LastSeenAt  time.Time `json:"lastSeenAt"`
	TimesSeen   int       `json:"timesSeen"`
	// ProposedAt is when it last became open.
	ProposedAt time.Time `json:"proposedAt,omitzero"`
	// ClosedAt, ClosedBy and ClosedReason tell of the last time it was dismissed or done, also after it came back.
	ClosedAt     time.Time `json:"closedAt,omitzero" description:"The last time it was dismissed or done, also after it came back."`
	ClosedBy     string    `json:"closedBy,omitempty"`
	ClosedReason string    `json:"closedReason,omitempty"`
}

// Fingerprint identifies the finding in its project.
func (f Finding) Fingerprint() string {
	return f.Source + ":" + f.Key
}

// Mode says whether findings of a kind are proposed.
type Mode string

// Kind modes.
const (
	Propose Mode = "propose"
	Observe Mode = "observe"
)

// Kind is what a project remembers of one kind of finding.
type Kind struct {
	Kind string `json:"kind"`
	Mode Mode   `json:"mode" description:"propose or observe."`
	// Dismissals counts since the kind was last set to be proposed.
	Dismissals int       `json:"dismissals" description:"Since it was last set to be proposed."`
	ChangedAt  time.Time `json:"changedAt,omitzero"`
}

// Error is a refusal to pass on to the caller as it is. Status is its HTTP status.
type Error struct {
	Status  int
	Code    string
	Message string
	Details map[string]any
	// Err is the cause, for a log.
	Err error
}

func (e *Error) Error() string { return e.Message }

func (e *Error) Unwrap() error { return e.Err }

// Refusals a host decides on, since it knows the sessions and the mode.
var (
	ErrV2Only          = &Error{Status: http.StatusBadRequest, Code: "FINDINGS_V2_ONLY", Message: "Findings and scans are available in Orchestrator V2 only"}
	ErrNotOrchestrator = &Error{Status: http.StatusForbidden, Code: "FINDING_ORCHESTRATOR_REQUIRED",
		Message: "Only the project's own orchestrator, or the user, can decide on a finding. Report what you found instead"}
	ErrUnknownWorker = &Error{Status: http.StatusNotFound, Code: "FINDING_WORKER_NOT_FOUND",
		Message: "No worker with that id in this project. Start the work first, then pass its session id. " +
			"For a worker on another computer or in Cloud add --worker-host <name>"}
)

func invalid(message string) *Error {
	return &Error{Status: http.StatusBadRequest, Code: "INVALID_FINDING", Message: message}
}
