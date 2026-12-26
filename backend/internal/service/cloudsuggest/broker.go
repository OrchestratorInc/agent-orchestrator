// Package cloudsuggest relays cloud suggestions between agents and the
// desktop app. The app owns every decision: it reads this computer's load and
// its sessions, applies the suggestion rules, gates and caps, and reports the
// result here (Report) so an agent can ask whether moving work to
// Orchestrator Cloud would help (Advice). An agent that thinks it would asks
// the app to show the suggestion (Submit); the app picks pending requests up,
// shows or refuses them under the same gates, and records the outcome
// (Resolve). Nothing here is persisted: a daemon restart drops pending
// requests, and the app reports its state again within seconds.
package cloudsuggest

import (
	"crypto/rand"
	"encoding/hex"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const (
	// MaxReasonRunes bounds an agent's reason. The app applies the same limit
	// and sanitises the text again before showing it.
	MaxReasonRunes = 140
	// MaxWorkers bounds the worker count an agent may name.
	MaxWorkers = 100
	// RequestTTL is how long a request waits for the app before it expires.
	RequestTTL = 30 * time.Minute
	// ReportFreshFor is how long the app's last report answers for this
	// computer. The app reports every few seconds while it runs; an older
	// report means it is closed, so advice is unavailable.
	ReportFreshFor = 2 * time.Minute
	// maxRequests bounds the requests kept, pending and answered.
	maxRequests = 64
	// maxReportSessions bounds the per-session advice one report may carry.
	maxReportSessions = 500
)

// Outcomes the app records for a request.
const (
	OutcomeShown     = "shown"
	OutcomeAccepted  = "accepted"
	OutcomeDismissed = "dismissed"
	OutcomeSnoozed   = "snoozed"
	OutcomeBlocked   = "blocked"
	OutcomeExpired   = "expired"
)

var outcomes = []string{OutcomeShown, OutcomeAccepted, OutcomeDismissed, OutcomeSnoozed, OutcomeBlocked, OutcomeExpired}

var (
	// ErrReasonRequired means the reason was empty once sanitised.
	ErrReasonRequired = errors.New("a short reason is required")
	// ErrInvalidWorkers means the worker count is out of range.
	ErrInvalidWorkers = errors.New("workers must be between 0 and 100")
	// ErrUnknownRequest means no request has that id.
	ErrUnknownRequest = errors.New("no such cloud suggestion request")
	// ErrInvalidOutcome means the outcome is not one the app records.
	ErrInvalidOutcome = errors.New("unknown outcome")
	// ErrInvalidReport means the report is malformed.
	ErrInvalidReport = errors.New("invalid report")
)

// Request is an agent's ask to show the suggestion.
type Request struct {
	ID          string
	SessionID   string
	Reason      string
	Workers     int
	RequestedAt time.Time
	// Outcome is empty while the request waits for the app.
	Outcome    string
	BlockedBy  string
	ResolvedAt time.Time
}

// Signals is the app's coarse view of this computer: no paths, names or text.
type Signals struct {
	MemoryUsedPct        *int   `json:"memoryUsedPct,omitempty"`
	MemoryPressure       string `json:"memoryPressure,omitempty"`
	OnBattery            *bool  `json:"onBattery,omitempty"`
	BatteryPct           *int   `json:"batteryPct,omitempty"`
	Charging             *bool  `json:"charging,omitempty"`
	Thermal              string `json:"thermal,omitempty"`
	LidClosedKeepAwake   *bool  `json:"lidClosedKeepAwake,omitempty"`
	RunningLocalSessions int    `json:"runningLocalSessions"`
	SignedIn             bool   `json:"signedIn"`
	Entitled             *bool  `json:"entitled,omitempty"`
	FreeCloudMinutesLeft *int   `json:"freeCloudMinutesLeft,omitempty"`
	// Strained says this computer counts as strained under the app's rules:
	// memory at or over the threshold, or on battery when that counts.
	Strained      bool `json:"strained"`
	StrainMemory  bool `json:"strainMemory"`
	StrainBattery bool `json:"strainBattery"`
}

// Config is the thresholds the app applies (server values over defaults) and
// the user's own switch.
type Config struct {
	Enabled             bool `json:"enabled"`
	UserEnabled         bool `json:"userEnabled"`
	WorkersMin          int  `json:"workersMin"`
	MemoryUsedPct       int  `json:"memoryUsedPct"`
	OnBattery           bool `json:"onBattery"`
	ParallelSessionsMin int  `json:"parallelSessionsMin"`
	LongSessionMinutes  int  `json:"longSessionMinutes"`
	BatteryLowPct       int  `json:"batteryLowPct"`
	SnoozeDays          int  `json:"snoozeDays"`
	MaxPerSession       int  `json:"maxPerSession"`
	RequireGithubRemote bool `json:"requireGithubRemote"`
}

// SessionState is the app's verdict for one local session: whether a
// suggestion about it would show if an agent asked now, and if not, which
// gate refuses it.
type SessionState struct {
	SessionID string `json:"sessionId"`
	WouldShow bool   `json:"wouldShow"`
	BlockedBy string `json:"blockedBy,omitempty"`
	// Showing is the rule of a suggestion about this session on screen now.
	Showing string `json:"showing,omitempty"`
}

// Report is the app's latest state.
type Report struct {
	Signals  Signals        `json:"signals"`
	Config   Config         `json:"config"`
	Sessions []SessionState `json:"sessions"`
	// Billing is the Cloud plan as the app last read it, for `ao budget`.
	// Nil while signed out, before the first read, and from an older app.
	Billing *domain.CloudBilling `json:"cloudBilling,omitempty"`
}

// Advice answers `ao cloud advise` for one session.
type Advice struct {
	Available  bool
	ReportedAt time.Time
	Recommend  bool
	Reasons    []string
	WouldShow  bool
	BlockedBy  string
	Showing    string
	Signals    *Signals
	Config     *Config
	// LastRequest is the session's most recent request, pending or answered.
	LastRequest *Request
}

// Advice reasons.
const (
	ReasonMemoryHigh   = "memory_high"
	ReasonOnBattery    = "on_battery"
	ReasonManySessions = "many_sessions"
	ReasonBatteryLow   = "battery_low"
)

// BlockedNoApp is the gate reported when the app has not reported recently.
const BlockedNoApp = "app_not_running"

// Broker holds the pending requests and the app's latest report.
type Broker struct {
	mu         sync.Mutex
	now        func() time.Time
	newID      func() string
	requests   []Request
	report     *Report
	reportedAt time.Time
}

// NewBroker returns an empty broker.
func NewBroker() *Broker {
	return &Broker{now: time.Now, newID: randomID}
}

func randomID() string {
	var b [12]byte
	if _, err := rand.Read(b[:]); err != nil {
		return strings.ReplaceAll(time.Now().UTC().Format("20060102T150405.000000000"), ".", "")
	}
	return hex.EncodeToString(b[:])
}

// SanitizeReason makes an agent's reason one short line of plain text: no
// control, invisible or bidi characters, no links or markup, whitespace
// collapsed, at most MaxReasonRunes runes (cut at a word, with an ellipsis).
func SanitizeReason(raw string) string {
	var b strings.Builder
	for _, r := range raw {
		switch {
		case r == utf8.RuneError, unicode.IsControl(r), unicode.Is(unicode.Cf, r):
			b.WriteRune(' ')
		case strings.ContainsRune("<>`*_#[]|{}\\", r):
			b.WriteRune(' ')
		default:
			b.WriteRune(r)
		}
	}
	words := strings.Fields(b.String())
	kept := words[:0]
	for _, word := range words {
		lower := strings.ToLower(word)
		if strings.Contains(lower, "://") || strings.HasPrefix(lower, "www.") || strings.HasPrefix(lower, "javascript:") || strings.HasPrefix(lower, "data:") {
			continue
		}
		kept = append(kept, word)
	}
	text := strings.Join(kept, " ")
	if !strings.ContainsFunc(text, func(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }) {
		return ""
	}
	runes := []rune(text)
	if len(runes) <= MaxReasonRunes {
		return text
	}
	cut := runes[:MaxReasonRunes-1]
	// Cut at the last word break past half the limit, counted in runes as the
	// limit is (a byte index would cut multibyte text far too short).
	for i := len(cut) - 1; i >= MaxReasonRunes/2; i-- {
		if cut[i] == ' ' {
			cut = cut[:i]
			break
		}
	}
	return strings.TrimRight(string(cut), " ") + "…"
}

func (b *Broker) pruneLocked(now time.Time) {
	for i := range b.requests {
		if b.requests[i].Outcome == "" && now.Sub(b.requests[i].RequestedAt) > RequestTTL {
			b.requests[i].Outcome = OutcomeExpired
			b.requests[i].ResolvedAt = now
		}
	}
	if len(b.requests) > maxRequests {
		b.requests = slices.Clone(b.requests[len(b.requests)-maxRequests:])
	}
}

// Submit records an agent's request. A session has at most one pending
// request: a newer one replaces it.
func (b *Broker) Submit(sessionID, reason string, workers int) (Request, error) {
	text := SanitizeReason(reason)
	if text == "" {
		return Request{}, ErrReasonRequired
	}
	if workers < 0 || workers > MaxWorkers {
		return Request{}, ErrInvalidWorkers
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now()
	b.pruneLocked(now)
	b.requests = slices.DeleteFunc(b.requests, func(r Request) bool { return r.SessionID == sessionID && r.Outcome == "" })
	req := Request{ID: b.newID(), SessionID: sessionID, Reason: text, Workers: workers, RequestedAt: now}
	b.requests = append(b.requests, req)
	b.pruneLocked(now)
	return req, nil
}

// Pending lists the requests still waiting for the app, oldest first.
func (b *Broker) Pending() []Request {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pruneLocked(b.now())
	pending := []Request{}
	for _, r := range b.requests {
		if r.Outcome == "" {
			pending = append(pending, r)
		}
	}
	return pending
}

// Resolve records what became of a request. A request's outcome can still
// move from shown to accepted, dismissed or snoozed; any other answered
// request keeps its outcome.
func (b *Broker) Resolve(id, outcome, blockedBy string) (Request, error) {
	if !slices.Contains(outcomes, outcome) {
		return Request{}, ErrInvalidOutcome
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now()
	b.pruneLocked(now)
	for i := range b.requests {
		r := &b.requests[i]
		if r.ID != id {
			continue
		}
		// A shown request can only be answered by the person (accepted,
		// dismissed, snoozed): a later "blocked", "expired" or "shown" from the
		// app would hide what they did from the agent.
		answer := outcome == OutcomeAccepted || outcome == OutcomeDismissed || outcome == OutcomeSnoozed
		if r.Outcome == "" || (r.Outcome == OutcomeShown && answer) {
			r.Outcome = outcome
			r.ResolvedAt = now
			r.BlockedBy = ""
			if outcome == OutcomeBlocked {
				r.BlockedBy = clip(blockedBy, 64)
			}
		}
		return *r, nil
	}
	return Request{}, ErrUnknownRequest
}

func clip(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) > n {
		return s[:n]
	}
	return s
}

// SetReport stores the app's latest state.
func (b *Broker) SetReport(report Report) error {
	if len(report.Sessions) > maxReportSessions {
		return ErrInvalidReport
	}
	for _, s := range report.Sessions {
		if strings.TrimSpace(s.SessionID) == "" || len(s.SessionID) > 256 || len(s.BlockedBy) > 64 || len(s.Showing) > 64 {
			return ErrInvalidReport
		}
	}
	if len(report.Signals.MemoryPressure) > 16 || len(report.Signals.Thermal) > 16 {
		return ErrInvalidReport
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.report = &report
	b.reportedAt = b.now()
	return nil
}

// LastReport is the app's latest report and when it came, however old. False
// before the first report since the daemon started.
func (b *Broker) LastReport() (Report, time.Time, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.report == nil {
		return Report{}, time.Time{}, false
	}
	return *b.report, b.reportedAt, true
}

// Advice combines the app's latest report for a session with the number of
// workers the agent is about to start (0 for a long task). The app decides
// what is strained and whether a suggestion could show; this only adds the
// worker count, so the rules live in one place.
func (b *Broker) Advice(sessionID string, workers int) Advice {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now()
	b.pruneLocked(now)
	advice := Advice{Reasons: []string{}}
	for i := len(b.requests) - 1; i >= 0; i-- {
		if b.requests[i].SessionID == sessionID {
			r := b.requests[i]
			advice.LastRequest = &r
			break
		}
	}
	if b.report == nil || now.Sub(b.reportedAt) > ReportFreshFor {
		advice.BlockedBy = BlockedNoApp
		return advice
	}
	report := *b.report
	advice.Available = true
	advice.ReportedAt = b.reportedAt
	advice.Signals = &report.Signals
	advice.Config = &report.Config
	advice.BlockedBy = "unknown_session"
	for _, s := range report.Sessions {
		if s.SessionID == sessionID {
			advice.WouldShow = s.WouldShow
			advice.BlockedBy = s.BlockedBy
			advice.Showing = s.Showing
			break
		}
	}
	if advice.WouldShow {
		advice.BlockedBy = ""
	}
	signals, config := report.Signals, report.Config
	if signals.StrainMemory {
		advice.Reasons = append(advice.Reasons, ReasonMemoryHigh)
	}
	if signals.StrainBattery {
		advice.Reasons = append(advice.Reasons, ReasonOnBattery)
	}
	manySessions := config.ParallelSessionsMin > 0 && signals.RunningLocalSessions+workers >= config.ParallelSessionsMin
	if manySessions {
		advice.Reasons = append(advice.Reasons, ReasonManySessions)
	}
	batteryLow := signals.BatteryPct != nil && signals.Charging != nil && !*signals.Charging && *signals.BatteryPct < config.BatteryLowPct
	if batteryLow {
		advice.Reasons = append(advice.Reasons, ReasonBatteryLow)
	}
	// Strain matters for a plan of workersMin or more workers, or for one
	// long task (no workers named). Many sessions or a low battery matter
	// whatever the plan.
	planFits := workers == 0 || workers >= config.WorkersMin
	advice.Recommend = advice.WouldShow && (manySessions || batteryLow || (signals.Strained && planFits))
	return advice
}
