package orchestratorfindings

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
)

const (
	// MaxOpen is how many findings of a project may be open at once. Critical ones open past it.
	MaxOpen = 25
	// MaxNewPerDay is how many findings a project proposes in one day. Critical ones are proposed past it.
	MaxNewPerDay = 10
	// MaxKept is how many findings of a project are kept. Only done ones make room for more: a dismissed one that was
	// forgotten would be proposed again.
	MaxKept = 1000
	// dismissalsToObserve is how many dismissals of one kind stop it from being proposed, unless it is critical.
	dismissalsToObserve = 2
	// keepDone is how long a done finding is kept.
	keepDone = 90 * 24 * time.Hour
)

// Inbox is everything a project's inbox remembers. A host loads it, calls one method and saves it, all in one
// transaction, also for a method that only reads: time passing makes room for held findings.
//
// Each method takes the time in the person's time zone, now.In(zone): that zone's midnight starts a new day.
type Inbox struct {
	Findings []Finding
	Kinds    []Kind
	// NewID returns the id of a new finding. Nil makes a random one.
	NewID func() string
}

// Look is one look at a project and everything it saw.
type Look struct {
	Source string
	// At is when the look started.
	At time.Time
	// Reports are clean.
	Reports []Report
	Gaps    []Gap
}

// Gap is something a look could not read: findings whose key starts with KeyPrefix may still be there, so not seeing
// them proves nothing. An empty KeyPrefix covers the whole look, and "acme/web#1" does not cover "acme/web#12".
type Gap struct {
	KeyPrefix string `json:"keyPrefix,omitempty" description:"Start of the keys it covers. Empty for the whole scan."`
	Why       string `json:"why" description:"What was not read, in one sentence."`
}

func (g Gap) covers(key string) bool {
	rest, ok := strings.CutPrefix(key, g.KeyPrefix)
	digit := func(b byte) bool { return b >= '0' && b <= '9' }
	return ok && (g.KeyPrefix == "" || rest == "" || !digit(g.KeyPrefix[len(g.KeyPrefix)-1]) || !digit(rest[0]))
}

// Recorded is what a look changed in the inbox.
type Recorded struct {
	// Findings answers each report, in order, with an empty one where the inbox was full.
	Findings []Finding
	New      int
	// Returned counts findings that were done or dismissed and are back.
	Returned int
	// Closed counts findings the look no longer saw.
	Closed int
	// Refused counts reports that were not recorded because the inbox was full.
	Refused int
}

// Record takes in a look: what it saw, and that the other findings of its source are gone.
func (b *Inbox) Record(now time.Time, look Look) Recorded {
	var out Recorded
	at := stamp(look.At)
	ids := make([]string, len(look.Reports))
	for i, r := range look.Reports {
		if f := b.known(look.Source, r); f != nil {
			ids[i] = f.ID
			if f.see(r, at) {
				out.Returned++
			}
		}
	}
	for i := range b.Findings {
		f := &b.Findings[i]
		live := f.Status == Open || f.Status == Held || f.Status == Accepted
		unread := slices.ContainsFunc(look.Gaps, func(g Gap) bool { return g.covers(f.Key) })
		if f.Source == look.Source && live && !unread && f.LastSeenAt.Before(at) {
			f.close(now, Done, "ao scan "+look.Source, "No longer found")
			out.Closed++
		}
	}
	// New ones come last, so none makes room by removing a finding this look still sees.
	for i, r := range look.Reports {
		if ids[i] != "" {
			continue
		}
		if ids[i] = b.keep(look.Source, r, at); ids[i] == "" {
			out.Refused++
		} else {
			out.New++
		}
	}
	b.settle(now)
	out.Findings = make([]Finding, len(ids))
	for i, id := range ids {
		if f := b.find(id); f != nil {
			out.Findings[i] = *f
		}
	}
	return out
}

func (b *Inbox) known(source string, r Report) *Finding {
	fingerprint := Finding{Source: source, Report: r}.Fingerprint()
	i := slices.IndexFunc(b.Findings, func(f Finding) bool { return f.Fingerprint() == fingerprint })
	if i < 0 {
		return nil
	}
	return &b.Findings[i]
}

// keep adds a new finding, on hold for settle to decide on, and returns its id, or "" when the inbox is full.
func (b *Inbox) keep(source string, r Report, at time.Time) string {
	if len(b.Findings) >= MaxKept {
		oldest := -1
		for i, f := range b.Findings {
			if f.Status == Done && (oldest < 0 || closedBefore(f, b.Findings[oldest])) {
				oldest = i
			}
		}
		if oldest < 0 {
			return ""
		}
		b.Findings = slices.Delete(b.Findings, oldest, oldest+1)
	}
	f := Finding{ID: b.newID(), Source: source, Report: r, Status: Held, FirstSeenAt: at, LastSeenAt: at, TimesSeen: 1}
	b.Findings = append(b.Findings, f)
	return f.ID
}

func closedBefore(a, b Finding) bool {
	if d := a.ClosedAt.Compare(b.ClosedAt); d != 0 {
		return d < 0
	}
	return a.Fingerprint() < b.Fingerprint()
}

// see takes in another sighting and reports whether it brought a closed finding back. A finding that may be proposed
// is put on hold for settle to decide on.
func (f *Finding) see(r Report, at time.Time) (returned bool) {
	// A look that started before the newest one, or before the finding was closed as done, knows less than the inbox.
	if at.Before(f.LastSeenAt) || (f.Status == Done && at.Before(f.ClosedAt)) {
		return false
	}
	f.LastSeenAt = at
	f.TimesSeen++
	// What the person dismissed is kept as it was, so the next sighting is compared with that.
	if f.Status == Dismissed && !r.worseThan(f.Report) {
		return false
	}
	f.Report = r
	if f.Status != Dismissed && f.Status != Done {
		return false
	}
	f.Status, f.WorkerID, f.WorkerHost = Held, "", ""
	return true
}

// AddRequest is a problem the orchestrator found by itself.
type AddRequest struct {
	Kind     string   `json:"kind" description:"Kind of problem, such as docs.outdated."`
	Key      string   `json:"key,omitempty" description:"Stable name of the problem, by default its kind with its link or title. The same key is the same finding."`
	Title    string   `json:"title"`
	Detail   string   `json:"detail,omitempty"`
	Severity Severity `json:"severity" description:"critical, high, medium or low."`
	URL      string   `json:"url,omitempty"`
	Action   string   `json:"action,omitempty"`
}

// Add records one problem and leaves the others alone.
func (b *Inbox) Add(now time.Time, req AddRequest) (Finding, error) {
	r := Report{Key: req.Key, Kinds: []string{req.Kind}, Title: req.Title, Detail: req.Detail, Severity: req.Severity, URL: req.URL, Action: req.Action}
	subject := strings.ToLower(CleanText(req.Title, MaxTitle))
	if req.URL != "" {
		r.Facts = []string{req.URL}
		subject = CleanText(req.URL, MaxURL)
	}
	if r.Key == "" && subject != "" {
		r.Key = req.Kind + ":" + subject
	}
	r, err := r.Clean()
	if err != nil {
		return Finding{}, invalid(err.Error())
	}
	if req.URL != "" && r.URL == "" {
		return Finding{}, invalid("The evidence must be an http or https link")
	}
	var id string
	if f := b.known(SourceOrchestrator, r); f != nil {
		id = f.ID
		f.see(r, stamp(now))
	} else if id = b.keep(SourceOrchestrator, r, stamp(now)); id == "" {
		return Finding{}, &Error{Status: http.StatusConflict, Code: "FINDINGS_FULL", Details: map[string]any{"maxKept": MaxKept},
			Message: fmt.Sprintf("The inbox is full: it keeps %d findings and none of them is done. Close what is fixed, then add this one again", MaxKept)}
	}
	b.settle(now)
	return *b.find(id), nil
}

// AcceptRequest names the worker that started on a finding.
type AcceptRequest struct {
	WorkerID   string `json:"workerId"`
	WorkerHost string `json:"workerHost,omitempty" description:"Where the worker runs, if not here: cloud, or the computer's name. The worker is then not looked up."`
}

// Elsewhere reports whether the worker runs in another place than the inbox. The host cannot look it up then: that
// computer may be asleep, or not reachable from here.
func (r AcceptRequest) Elsewhere() bool { return strings.TrimSpace(r.WorkerHost) != "" }

// Accept marks work on a finding as started. The host has checked that the worker is one of the project, unless it is
// Elsewhere.
func (b *Inbox) Accept(now time.Time, id string, req AcceptRequest) (Finding, error) {
	worker, where := req.WorkerID, ""
	if req.Elsewhere() {
		var err error
		if worker, err = oneLine("The worker's session id", req.WorkerID); err != nil {
			return Finding{}, err
		}
		if where, err = oneLine("The name of where the worker runs", req.WorkerHost); err != nil {
			return Finding{}, err
		}
	}
	return b.decide(now, id, func(f *Finding) error {
		if f.Status == Done {
			return alreadyClosed(f)
		}
		f.Status, f.HeldReason, f.WorkerID, f.WorkerHost = Accepted, "", worker, where
		return nil
	})
}

// CloseRequest says why a finding is closed. Dismissing one needs the person's reason.
type CloseRequest struct {
	Reason string `json:"reason,omitempty"`
}

// Dismissal is a dismissed finding and what else it changed.
type Dismissal struct {
	Finding
	NowObserved string `json:"nowObserved,omitempty" description:"Kind that this dismissal stopped from being proposed."`
}

// Dismiss records that the person turned a finding down, and why. by names who passed that on.
func (b *Inbox) Dismiss(now time.Time, id, by, reason string) (Dismissal, error) {
	if reason = CleanText(reason, MaxReason); reason == "" {
		return Dismissal{}, invalid("A reason is required: what the user said")
	}
	observed := ""
	f, err := b.decide(now, id, func(f *Finding) error {
		if f.Status == Dismissed || f.Status == Done {
			return alreadyClosed(f)
		}
		f.close(now, Dismissed, by, reason)
		i := slices.IndexFunc(f.Kinds, func(kind string) bool { return b.mode(kind) == Propose })
		if i < 0 {
			return nil
		}
		k := b.kind(now, f.Kinds[i])
		k.Dismissals++
		k.ChangedAt = stamp(now)
		if k.Dismissals >= dismissalsToObserve {
			k.Mode, observed = Observe, k.Kind
		}
		return nil
	})
	return Dismissal{Finding: f, NowObserved: observed}, err
}

// Done closes a finding that was fixed.
func (b *Inbox) Done(now time.Time, id, by, reason string) (Finding, error) {
	if reason = CleanText(reason, MaxReason); reason == "" {
		reason = "Fixed"
	}
	return b.decide(now, id, func(f *Finding) error {
		if f.Status == Dismissed || f.Status == Done {
			return alreadyClosed(f)
		}
		f.close(now, Done, by, reason)
		return nil
	})
}

// Get returns one finding.
func (b *Inbox) Get(now time.Time, id string) (Finding, error) {
	return b.decide(now, id, func(*Finding) error { return nil })
}

func (b *Inbox) decide(now time.Time, id string, change func(*Finding) error) (Finding, error) {
	b.settle(now)
	f := b.find(id)
	if f == nil {
		return Finding{}, &Error{Status: http.StatusNotFound, Code: "FINDING_NOT_FOUND", Message: "Unknown finding"}
	}
	if err := change(f); err != nil {
		return Finding{}, err
	}
	b.settle(now)
	return *b.find(id), nil
}

func alreadyClosed(f *Finding) error {
	return &Error{Status: http.StatusConflict, Code: "FINDING_CLOSED", Message: "That finding is already " + string(f.Status) + ": " + f.ClosedReason,
		Details: map[string]any{"status": f.Status}}
}

func (f *Finding) close(now time.Time, status Status, by, reason string) {
	f.Status, f.HeldReason = status, ""
	f.ClosedAt, f.ClosedBy, f.ClosedReason = stamp(now), by, reason
}

// HeldGroup counts the findings held for one reason.
type HeldGroup struct {
	Reason HeldReason `json:"reason" description:"daily_limit, open_limit or observed."`
	Count  int        `json:"count"`
	Worst  Severity   `json:"worst" description:"Highest severity among them."`
}

// List is a view of the inbox, the most important first.
type List struct {
	Findings     []Finding      `json:"findings"`
	Held         []HeldGroup    `json:"held"`
	Counts       map[Status]int `json:"counts" description:"Findings by status."`
	NewToday     int            `json:"newToday"`
	MaxOpen      int            `json:"maxOpen"`
	MaxNewPerDay int            `json:"maxNewPerDay"`
}

// List returns the findings with a status, open ones for "" and every one for "all", and how the rest stand.
func (b *Inbox) List(now time.Time, status string) (List, error) {
	if status == "" {
		status = string(Open)
	}
	if status != "all" && !slices.Contains(Statuses, Status(status)) {
		return List{}, invalid("Status must be open, held, accepted, dismissed, done or all")
	}
	b.settle(now)
	out := List{Findings: []Finding{}, Held: []HeldGroup{}, Counts: map[Status]int{}, NewToday: b.newToday(now), MaxOpen: MaxOpen, MaxNewPerDay: MaxNewPerDay}
	for _, f := range b.Findings {
		out.Counts[f.Status]++
		if status == "all" || f.Status == Status(status) {
			out.Findings = append(out.Findings, f)
		}
	}
	for _, reason := range []HeldReason{HeldDaily, HeldOpen, HeldObserved} {
		group := HeldGroup{Reason: reason}
		for _, f := range b.Findings {
			if f.HeldReason != reason {
				continue
			}
			group.Count++
			if group.Worst == "" || f.Severity.Rank() < group.Worst.Rank() {
				group.Worst = f.Severity
			}
		}
		if group.Count > 0 {
			out.Held = append(out.Held, group)
		}
	}
	slices.SortStableFunc(out.Findings, func(a, b Finding) int {
		if d := slices.Index(Statuses, a.Status) - slices.Index(Statuses, b.Status); d != 0 {
			return d
		}
		return compareRank(a, b)
	})
	return out, nil
}

// KindStatus is a kind with how its findings stand.
type KindStatus struct {
	Kind
	Counts map[Status]int `json:"counts" description:"Findings by status."`
}

// KindList lists the kinds a project has seen.
type KindList struct {
	Kinds []KindStatus `json:"kinds"`
}

// KindList lists every kind the project has seen, by name.
func (b *Inbox) KindList(now time.Time) KindList {
	b.settle(now)
	out := KindList{Kinds: []KindStatus{}}
	at := map[string]int{}
	add := func(k Kind) {
		at[k.Kind] = len(out.Kinds)
		out.Kinds = append(out.Kinds, KindStatus{Kind: k, Counts: map[Status]int{}})
	}
	for _, k := range b.Kinds {
		add(k)
	}
	for _, f := range b.Findings {
		for _, kind := range f.Kinds {
			if _, known := at[kind]; !known {
				add(Kind{Kind: kind, Mode: Propose})
			}
			out.Kinds[at[kind]].Counts[f.Status]++
		}
	}
	slices.SortFunc(out.Kinds, func(a, b KindStatus) int { return strings.Compare(a.Kind.Kind, b.Kind.Kind) })
	return out
}

// KindRequest sets whether findings of a kind are proposed.
type KindRequest struct {
	Mode Mode `json:"mode" description:"propose or observe."`
}

// SetKind records that the person wants findings of a kind proposed again, or only observed.
func (b *Inbox) SetKind(now time.Time, kind string, mode Mode) (KindStatus, error) {
	if mode != Propose && mode != Observe {
		return KindStatus{}, invalid("Mode must be propose or observe")
	}
	is := func(k KindStatus) bool { return k.Kind.Kind == kind }
	if !slices.ContainsFunc(b.KindList(now).Kinds, is) {
		return KindStatus{}, &Error{Status: http.StatusNotFound, Code: "FINDING_KIND_NOT_FOUND", Message: "This project has no findings of that kind yet"}
	}
	k := b.kind(now, kind)
	k.Mode, k.Dismissals, k.ChangedAt = mode, 0, stamp(now)
	kinds := b.KindList(now).Kinds
	return kinds[slices.IndexFunc(kinds, is)], nil
}

func (b *Inbox) mode(kind string) Mode {
	for _, k := range b.Kinds {
		if k.Kind == kind {
			return k.Mode
		}
	}
	return Propose
}

// proposes reports whether the person wants to hear of f. Dismissals of its kind do not hold back a critical finding;
// only the person's own wish to observe the kind, which has no dismissals, does.
func (b *Inbox) proposes(f *Finding) bool {
	return slices.ContainsFunc(f.Kinds, func(kind string) bool {
		if b.mode(kind) == Propose {
			return true
		}
		return f.Severity == Critical && slices.ContainsFunc(b.Kinds, func(k Kind) bool { return k.Kind == kind && k.Dismissals > 0 })
	})
}

func (b *Inbox) kind(now time.Time, kind string) *Kind {
	i := slices.IndexFunc(b.Kinds, func(k Kind) bool { return k.Kind == kind })
	if i < 0 {
		b.Kinds = append(b.Kinds, Kind{Kind: kind, Mode: Propose, ChangedAt: stamp(now)})
		i = len(b.Kinds) - 1
	}
	return &b.Kinds[i]
}

func (b *Inbox) find(id string) *Finding {
	i := slices.IndexFunc(b.Findings, func(f Finding) bool { return f.ID == id })
	if i < 0 {
		return nil
	}
	return &b.Findings[i]
}

// newToday counts the findings proposed today, whatever became of them.
func (b *Inbox) newToday(now time.Time) int {
	n := 0
	for _, f := range b.Findings {
		if proposedToday(now, f) {
			n++
		}
	}
	return n
}

func proposedToday(now time.Time, f Finding) bool {
	midnight := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, now.Location())
	return !f.ProposedAt.IsZero() && !f.ProposedAt.Before(midnight)
}

// settle holds back what is only observed, opens held findings, the worst first, while the limits have room or they are
// critical, and forgets findings that have been done for long.
func (b *Inbox) settle(now time.Time) {
	b.Findings = slices.DeleteFunc(b.Findings, func(f Finding) bool {
		return f.Status == Done && f.ClosedAt.Before(now.Add(-keepDone))
	})
	open, today := 0, b.newToday(now)
	var waiting []*Finding
	for i := range b.Findings {
		f := &b.Findings[i]
		if f.Status != Open && f.Status != Held {
			continue
		}
		switch {
		case !b.proposes(f):
			f.Status, f.HeldReason = Held, HeldObserved
		case f.Status == Open:
			open++
		default:
			waiting = append(waiting, f)
		}
	}
	slices.SortStableFunc(waiting, func(a, b *Finding) int { return compareRank(*a, *b) })
	for _, f := range waiting {
		isNew := !proposedToday(now, *f)
		switch {
		case open >= MaxOpen && f.Severity != Critical:
			f.HeldReason = HeldOpen
		case isNew && today >= MaxNewPerDay && f.Severity != Critical:
			f.HeldReason = HeldDaily
		default:
			f.Status, f.HeldReason = Open, ""
			open++
			if isNew {
				f.ProposedAt = stamp(now)
				today++
			}
		}
	}
}

// compareRank orders findings the worst first, then the longest known, then by key so every host agrees.
func compareRank(a, b Finding) int {
	if d := a.Severity.Rank() - b.Severity.Rank(); d != 0 {
		return d
	}
	if d := a.FirstSeenAt.Compare(b.FirstSeenAt); d != 0 {
		return d
	}
	return strings.Compare(a.Fingerprint(), b.Fingerprint())
}

// stamp is t as every host's database keeps it.
func stamp(t time.Time) time.Time {
	return t.UTC().Truncate(time.Microsecond)
}

func (b *Inbox) newID() string {
	if b.NewID != nil {
		return b.NewID()
	}
	random := make([]byte, 6)
	_, _ = rand.Read(random)
	return "fnd_" + hex.EncodeToString(random)
}
