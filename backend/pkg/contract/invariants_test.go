package contract

// These tests enumerate the board reducers' whole input space instead of
// sampling it. DeriveKanbanPresentation compares each enum field only with ==
// or != against named constants, so the named constants plus one unnamed one
// cover every value; TestKanbanEnumRepresentativesAreSound fails if kanban.go
// starts naming another. Times collapse to the two classes the reducer tells
// apart. By default sessions are a covering subset of flag sets, and
// AO_CONTRACT_EXHAUSTIVE=1 enumerates every session class. Under -race only a
// smoke sample runs; CI's lint job runs the full default space without it.

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"math/bits"
	"os"
	"runtime"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	exhaustiveEnv   = "AO_CONTRACT_EXHAUSTIVE"
	updateGoldenEnv = "AO_CONTRACT_UPDATE_GOLDEN"
	phraseGolden    = "testdata/kanban_column_phrases.golden"
)

var (
	invNow   = time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	invGrace = 90 * time.Second
)

func exhaustiveRun() bool { return os.Getenv(exhaustiveEnv) != "" }

// smokeRun reports whether the enumerations are thinned: the reducers are
// single-goroutine, so the race detector finds nothing in them and only makes
// the full space about 13 times slower.
func smokeRun() bool { return raceBuild && !exhaustiveRun() }

// smokeSample keeps every stride-th item in a smoke run.
func smokeSample[T any](items []T, stride int) []T {
	if !smokeRun() {
		return items
	}
	out := make([]T, 0, len(items)/stride+1)
	for i := 0; i < len(items); i += stride {
		out = append(out, items[i])
	}
	return out
}

// enumClass lists the constants the reducer names for one enum field, and one it never names.
type enumClass struct {
	named []string
	other string
}

var kanbanEnumClasses = map[string]enumClass{
	"CI":           {named: []string{"CIFailing"}, other: "CIPassing"},
	"Review":       {named: []string{"ReviewApproved"}, other: "ReviewNone"},
	"Mergeability": {named: []string{"MergeMergeable", "MergeConflicting"}, other: "MergeUnknown"},
	"Activity": {
		named: []string{"ActivityActive", "ActivityIdle", "ActivityWaitingInput", "ActivityBlocked", "ActivityExited"},
		other: `""`,
	},
}

var (
	kanbanCIReps       = []CIState{CIFailing, CIPassing}
	kanbanReviewReps   = []ReviewDecision{ReviewApproved, ReviewNone}
	kanbanMergeReps    = []Mergeability{MergeMergeable, MergeConflicting, MergeUnknown}
	kanbanActivityReps = []ActivityState{ActivityActive, ActivityIdle, ActivityWaitingInput, ActivityBlocked, ActivityExited, ""}
)

func TestKanbanEnumRepresentativesAreSound(t *testing.T) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, "kanban.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	compared := map[string]map[string]bool{}
	record := func(field, value ast.Expr) {
		sel, ok := field.(*ast.SelectorExpr)
		if !ok {
			return
		}
		if _, tracked := kanbanEnumClasses[sel.Sel.Name]; !tracked {
			return
		}
		var name string
		switch v := value.(type) {
		case *ast.Ident:
			name = v.Name
		case *ast.BasicLit:
			name = v.Value
		case *ast.SelectorExpr:
			if _, tracked := kanbanEnumClasses[v.Sel.Name]; tracked {
				t.Errorf("%s: %s is compared with another enum field; extend the enumeration", fset.Position(sel.Pos()), sel.Sel.Name)
			}
			return
		default:
			t.Errorf("%s: %s is compared with a non-constant; the enumeration cannot cover it", fset.Position(sel.Pos()), sel.Sel.Name)
			return
		}
		if compared[sel.Sel.Name] == nil {
			compared[sel.Sel.Name] = map[string]bool{}
		}
		compared[sel.Sel.Name][name] = true
	}
	ast.Inspect(file, func(n ast.Node) bool {
		switch x := n.(type) {
		case *ast.BinaryExpr:
			if x.Op == token.EQL || x.Op == token.NEQ {
				record(x.X, x.Y)
				record(x.Y, x.X)
			}
		case *ast.SwitchStmt:
			if x.Tag == nil {
				return true
			}
			for _, stmt := range x.Body.List {
				for _, value := range stmt.(*ast.CaseClause).List {
					record(x.Tag, value)
				}
			}
		}
		return true
	})
	for field, class := range kanbanEnumClasses {
		named := map[string]bool{}
		for _, c := range class.named {
			named[c] = true
		}
		for c := range compared[field] {
			if !named[c] {
				t.Errorf("kanban.go compares %s with %s, which the enumeration does not represent; add it to kanbanEnumClasses and the matching representatives", field, c)
			}
		}
		if compared[field][class.other] {
			t.Errorf("kanban.go names %s, so it cannot stand in for the %s values the reducer never names", class.other, field)
		}
	}
}

const (
	sesInterrupted = 1 << iota
	sesAutoReview
	sesAutoInjectReview
	sesAutoInjectCI
	sesSilent
	sesResumed
	sesArtifacts
	sesTerminated
	sesFlagCount = iota
)

type sessionClass struct {
	activity ActivityState
	flags    int
}

func (c sessionClass) has(flag int) bool { return c.flags&flag != 0 }

func (c sessionClass) facts() KanbanSessionFacts {
	s := KanbanSessionFacts{
		SessionFacts: SessionFacts{
			Activity: c.activity, IsTerminated: c.has(sesTerminated),
			LastActivityAt: invNow, HasSignal: true,
		},
		Interrupted:       c.has(sesInterrupted),
		HasArtifactOutput: c.has(sesArtifacts),
		AutoReview:        c.has(sesAutoReview),
		AutoInjectReview:  c.has(sesAutoInjectReview),
		AutoInjectCI:      c.has(sesAutoInjectCI),
	}
	if c.has(sesSilent) {
		s.SignalExpected, s.HasSignal, s.LastActivityAt = true, false, invNow.Add(-2*invGrace)
	}
	if c.has(sesResumed) {
		// After every settled PR's SettledAt (see prClass.facts).
		s.HumanPromptAt = invNow.Add(-time.Minute)
	}
	return s
}

func (c sessionClass) String() string {
	names := []string{"interrupted", "autoReview", "autoInjectReview", "autoInjectCI", "silent", "resumed", "artifacts", "terminated"}
	var set []string
	for i, name := range names {
		if c.flags&(1<<i) != 0 {
			set = append(set, name)
		}
	}
	return fmt.Sprintf("activity=%q %v", c.activity, set)
}

func sessionClasses() []sessionClass {
	var flagSets []int
	if exhaustiveRun() {
		for flags := 0; flags < 1<<sesFlagCount; flags++ {
			flagSets = append(flagSets, flags)
		}
	} else {
		// Every set of at most two flags, plus the AO-loop flags together: the
		// exhaustive run checks this reaches the same golden lane phrases.
		flagSets = []int{sesAutoReview | sesAutoInjectReview | sesAutoInjectCI}
		for flags := 0; flags < 1<<sesFlagCount; flags++ {
			if bits.OnesCount(uint(flags)) <= 2 {
				flagSets = append(flagSets, flags)
			}
		}
	}
	out := make([]sessionClass, 0, len(kanbanActivityReps)*len(flagSets))
	for _, activity := range kanbanActivityReps {
		for _, flags := range flagSets {
			out = append(out, sessionClass{activity: activity, flags: flags})
		}
	}
	return out
}

const (
	prDraft = 1 << iota
	prMerged
	prClosed
	prStacked
	prRunRunning
	prRunChangesRequested
	prRunOutcome
	prRunFailed
	prRunCancelled
	prRunRetryExhausted
	prExtApproved
	prExtChangesRequested
	prExtComments
	prFlagCount = iota
)

type prClass struct {
	flags  int
	ci     CIState
	review ReviewDecision
	merge  Mergeability
}

func (c prClass) has(flag int) bool { return c.flags&flag != 0 }

// facts builds the PR. A stacked PR targets an open PR the session does not
// own. KanbanReviewRunFacts.Present is not enumerated: the reducer never reads it.
func (c prClass) facts() KanbanPRFacts {
	pr := KanbanPRFacts{
		URL: "https://github.com/o/r/pull/1", Host: "github.com", Repo: "o/r", Number: 1,
		Draft: c.has(prDraft), Merged: c.has(prMerged), Closed: c.has(prClosed),
		CI: c.ci, Review: c.review, Mergeability: c.merge,
		UpdatedAt: invNow.Add(-time.Hour),
		ReviewRun: KanbanReviewRunFacts{
			Running: c.has(prRunRunning), ChangesRequested: c.has(prRunChangesRequested),
			Outcome: c.has(prRunOutcome), Failed: c.has(prRunFailed),
			Cancelled: c.has(prRunCancelled), RetryExhausted: c.has(prRunRetryExhausted),
		},
		ExternalReview: KanbanExternalReviewFacts{
			Approved: c.has(prExtApproved), ChangesRequested: c.has(prExtChangesRequested), Comments: c.has(prExtComments),
		},
	}
	if pr.Merged || pr.Closed {
		pr.SettledAt = invNow.Add(-2 * time.Minute)
	}
	if c.has(prStacked) {
		pr.StackParent = 2
	}
	return pr
}

func prClasses() []prClass {
	out := make([]prClass, 0, (1<<prFlagCount)*len(kanbanCIReps)*len(kanbanReviewReps)*len(kanbanMergeReps))
	for flags := 0; flags < 1<<prFlagCount; flags++ {
		for _, ci := range kanbanCIReps {
			for _, review := range kanbanReviewReps {
				for _, merge := range kanbanMergeReps {
					out = append(out, prClass{flags: flags, ci: ci, review: review, merge: merge})
				}
			}
		}
	}
	return out
}

var (
	kanbanLanes   = []KanbanColumn{KanbanBuilding, KanbanValidating, KanbanNeedsReview, KanbanReady, KanbanArchive}
	kanbanPhrases = []DisplayStatus{
		DisplayWorking, DisplayBlocked, DisplayNeedsInput, DisplayExited, DisplayNoSignal, DisplayInterrupted, DisplayIdle,
		DisplayFixingCI, DisplayAddressingComments, DisplayReviewScheduled, DisplayReviewing, DisplayRetryingReview, DisplayDraft,
		DisplayAwaitingReview, DisplayReviewFailed, DisplayReviewCancelled, DisplayCIFailing, DisplayMergeConflicts,
		DisplayCommented, DisplayChangesRequested, DisplayWaitingOnBasePR,
		DisplayMergeable, DisplayApproved, DisplayMerged, DisplayClosed,
		DisplayTerminated,
	}
	laneIndex   = indexOf(kanbanLanes)
	phraseIndex = indexOf(kanbanPhrases)
)

func indexOf[T comparable](values []T) map[T]int {
	out := make(map[T]int, len(values))
	for i, v := range values {
		out[v] = i
	}
	return out
}

type kanbanCase struct {
	session sessionClass
	hasPR   bool
	pr      KanbanPRFacts
	got     KanbanPresentation
}

func (c kanbanCase) livePR() bool { return c.hasPR && !c.pr.Merged && !c.pr.Closed }

func (c kanbanCase) terminated() bool { return c.session.has(sesTerminated) }

var kanbanProperties = []struct {
	name  string
	holds func(kanbanCase) bool
}{
	{"every placement is one of the five lanes with a declared phrase", func(c kanbanCase) bool {
		_, lane := laneIndex[c.got.Column]
		_, phrase := phraseIndex[c.got.DisplayStatus]
		return lane && phrase
	}},
	{"a session is archived, reading Terminated, exactly when it is terminated", func(c kanbanCase) bool {
		archived := c.got.Column == KanbanArchive
		return archived == c.terminated() && (!archived || c.got.DisplayStatus == DisplayTerminated)
	}},
	{"a session without PRs is building, or validating once it wrote artifacts", func(c kanbanCase) bool {
		if c.hasPR || c.terminated() {
			return true
		}
		if c.session.has(sesArtifacts) {
			return c.got.Column == KanbanValidating
		}
		return c.got.Column == KanbanBuilding
	}},
	{"a live PR with failing CI is never ready", func(c kanbanCase) bool {
		return !c.livePR() || c.pr.CI != CIFailing || c.got.Column != KanbanReady
	}},
	{"a live PR with merge conflicts is never ready", func(c kanbanCase) bool {
		return !c.livePR() || c.pr.Mergeability != MergeConflicting || c.got.Column != KanbanReady
	}},
	{"a live draft PR is never ready", func(c kanbanCase) bool {
		return !c.livePR() || !c.pr.Draft || c.got.Column != KanbanReady
	}},
	{"a live PR stacked on an open PR the session does not own is never ready", func(c kanbanCase) bool {
		return !c.livePR() || c.pr.StackParent == 0 || c.got.Column != KanbanReady
	}},
	{"a blocked worker reads Blocked unless its PR already merged or closed", func(c kanbanCase) bool {
		if c.terminated() || c.session.activity != ActivityBlocked {
			return true
		}
		if c.got.Column == KanbanReady && c.hasPR && !c.livePR() {
			return true
		}
		return c.got.DisplayStatus == DisplayBlocked
	}},
}

type kanbanTally struct {
	cases     int64
	failures  []int64
	examples  []string
	reachable [8]uint64 // per lane, a bit per phrase index
}

func newKanbanTally() *kanbanTally {
	return &kanbanTally{failures: make([]int64, len(kanbanProperties)), examples: make([]string, len(kanbanProperties))}
}

func (k *kanbanTally) observe(c kanbanCase) {
	k.cases++
	for i, property := range kanbanProperties {
		if property.holds(c) {
			continue
		}
		k.failures[i]++
		if k.examples[i] == "" {
			k.examples[i] = fmt.Sprintf("session %s, pr %+v -> %+v", c.session, c.pr, c.got)
		}
	}
	lane, okLane := laneIndex[c.got.Column]
	phrase, okPhrase := phraseIndex[c.got.DisplayStatus]
	if okLane && okPhrase {
		k.reachable[lane] |= 1 << phrase
	}
}

func (k *kanbanTally) merge(o *kanbanTally) {
	k.cases += o.cases
	for i := range k.failures {
		k.failures[i] += o.failures[i]
		if k.examples[i] == "" {
			k.examples[i] = o.examples[i]
		}
	}
	for i := range k.reachable {
		k.reachable[i] |= o.reachable[i]
	}
}

// forEachParallel runs fn over items on every CPU with one state per worker.
func forEachParallel[T, S any](items []T, newState func() S, fn func(S, T)) []S {
	workers := runtime.GOMAXPROCS(0)
	states := make([]S, workers)
	next := make(chan T)
	var wg sync.WaitGroup
	for w := range states {
		states[w] = newState()
		wg.Add(1)
		go func(state S) {
			defer wg.Done()
			for item := range next {
				fn(state, item)
			}
		}(states[w])
	}
	for _, item := range items {
		next <- item
	}
	close(next)
	wg.Wait()
	return states
}

func TestKanbanReducerInvariants(t *testing.T) {
	sessions := smokeSample(sessionClasses(), 5)
	prs := smokeSample(prClasses(), 97)
	start := time.Now()
	states := forEachParallel(sessions, newKanbanTally, func(tally *kanbanTally, s sessionClass) {
		facts := s.facts()
		got := DeriveKanbanPresentation(facts, nil, invNow, invGrace)
		tally.observe(kanbanCase{session: s, got: got})
		one := make([]KanbanPRFacts, 1)
		for _, class := range prs {
			one[0] = class.facts()
			got := DeriveKanbanPresentation(facts, one, invNow, invGrace)
			tally.observe(kanbanCase{session: s, hasPR: true, pr: one[0], got: got})
		}
	})
	total := newKanbanTally()
	for _, state := range states {
		total.merge(state)
	}
	t.Logf("%d cases (%d session classes x (%d PR classes + no PR)) in %s", total.cases, len(sessions), len(prs), time.Since(start).Round(time.Millisecond))
	for i, property := range kanbanProperties {
		if total.failures[i] > 0 {
			t.Errorf("%q fails in %d cases; first: %s", property.name, total.failures[i], total.examples[i])
		}
	}
	if smokeRun() {
		t.Log("smoke sample under -race: the lane phrase golden is checked without -race")
		return
	}
	checkPhraseGolden(t, total.reachable)
}

// checkPhraseGolden compares the reachable (lane, phrase) table with the golden
// file, which is the reviewed specification of what each lane can show.
func checkPhraseGolden(t *testing.T, reachable [8]uint64) {
	t.Helper()
	var b strings.Builder
	b.WriteString("# Phrases DeriveKanbanPresentation can show in each lane, for a session with\n")
	b.WriteString("# no PR or one PR. Generated by TestKanbanReducerInvariants; regenerate with\n")
	b.WriteString("# AO_CONTRACT_UPDATE_GOLDEN=1 go test ./pkg/contract -run TestKanbanReducerInvariants\n")
	for lane, column := range kanbanLanes {
		var phrases []string
		for i, phrase := range kanbanPhrases {
			if reachable[lane]&(1<<i) != 0 {
				phrases = append(phrases, string(phrase))
			}
		}
		sort.Strings(phrases)
		fmt.Fprintf(&b, "%s (%d): %s\n", column, bits.OnesCount64(reachable[lane]), strings.Join(phrases, " | "))
	}
	got := b.String()
	if os.Getenv(updateGoldenEnv) != "" {
		if err := os.MkdirAll("testdata", 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(phraseGolden, []byte(got), 0o600); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(phraseGolden)
	if err != nil {
		t.Fatalf("read %s: %v (set %s=1 to create it)", phraseGolden, err, updateGoldenEnv)
	}
	if got != string(want) {
		t.Errorf("reachable lane phrases changed; review the difference and regenerate with %s=1\n--- want\n%s--- got\n%s", updateGoldenEnv, want, got)
	}
}

// pairPRs are representative PRs for the two-PR checks: every lifecycle state
// and the facts that decide a lane or a tie-break.
func pairPRs() []KanbanPRFacts {
	runs := []KanbanReviewRunFacts{{}, {Running: true}, {ChangesRequested: true, Outcome: true}, {Outcome: true}, {Failed: true}}
	drafts := []bool{false, true}
	changes := []bool{false, true}
	if !exhaustiveRun() {
		runs = runs[:3]
		drafts, changes = drafts[:1], changes[:1]
	}
	var out []KanbanPRFacts
	for state := 0; state < 3; state++ {
		for _, draft := range drafts {
			for _, ci := range kanbanCIReps {
				for _, merge := range kanbanMergeReps {
					for _, approved := range []bool{false, true} {
						for _, changesRequested := range changes {
							for _, run := range runs {
								for stack := 0; stack < 3; stack++ {
									for _, newer := range []bool{false, true} {
										pr := KanbanPRFacts{
											Host: "github.com", Repo: "o/r", Draft: draft, CI: ci, Mergeability: merge, ReviewRun: run,
											Merged: state == 1, Closed: state == 2,
											ExternalReview: KanbanExternalReviewFacts{Approved: approved, ChangesRequested: changesRequested},
											StackParent:    -stack, // resolved per pair: 0 none, -1 the other PR, -2 a PR the session does not own
											UpdatedAt:      invNow.Add(-time.Hour),
										}
										if approved {
											pr.Review = ReviewApproved
										}
										if newer {
											pr.UpdatedAt = invNow
										}
										if pr.Merged || pr.Closed {
											pr.SettledAt = invNow.Add(-2 * time.Minute)
										}
										out = append(out, pr)
									}
								}
							}
						}
					}
				}
			}
		}
	}
	return out
}

func placePair(pr KanbanPRFacts, url string, number, other int) KanbanPRFacts {
	pr.URL, pr.Number = url, number
	switch pr.StackParent {
	case -1:
		pr.StackParent = other
	case -2:
		pr.StackParent = 99
	}
	return pr
}

func TestKanbanPlacementIgnoresPROrder(t *testing.T) {
	sessions := []KanbanSessionFacts{
		{SessionFacts: SessionFacts{Activity: ActivityIdle, HasSignal: true, LastActivityAt: invNow}},
		{SessionFacts: SessionFacts{Activity: ActivityActive, HasSignal: true, LastActivityAt: invNow}, AutoInjectCI: true},
		{SessionFacts: SessionFacts{Activity: ActivityIdle, HasSignal: true, LastActivityAt: invNow}, AutoReview: true},
		{SessionFacts: SessionFacts{Activity: ActivityBlocked, HasSignal: true, LastActivityAt: invNow}, AutoInjectReview: true},
		{SessionFacts: SessionFacts{Activity: ActivityIdle, HasSignal: true, LastActivityAt: invNow}, HumanPromptAt: invNow.Add(-time.Minute)},
	}
	base := smokeSample(pairPRs(), 7)
	type tally struct {
		pairs, differ int64
		example       string
	}
	start := time.Now()
	indexes := make([]int, len(base))
	for i := range indexes {
		indexes[i] = i
	}
	states := forEachParallel(indexes, func() *tally { return &tally{} }, func(tl *tally, i int) {
		a := placePair(base[i], "https://github.com/o/r/pull/1", 1, 2)
		ab, ba := make([]KanbanPRFacts, 2), make([]KanbanPRFacts, 2)
		for _, other := range base {
			b := placePair(other, "https://github.com/o/r/pull/2", 2, 1)
			ab[0], ab[1], ba[0], ba[1] = a, b, b, a
			for _, s := range sessions {
				x := DeriveKanbanPresentation(s, ab, invNow, invGrace)
				y := DeriveKanbanPresentation(s, ba, invNow, invGrace)
				tl.pairs++
				if x != y {
					tl.differ++
					if tl.example == "" {
						tl.example = fmt.Sprintf("a=%+v b=%+v: [a,b]=%+v [b,a]=%+v", a, b, x, y)
					}
				}
			}
		}
	})
	var pairs, differ int64
	example := ""
	for _, s := range states {
		pairs += s.pairs
		differ += s.differ
		if example == "" {
			example = s.example
		}
	}
	t.Logf("%d ordered PR pairs x session shapes in %s", pairs, time.Since(start).Round(time.Millisecond))
	if differ > 0 {
		t.Errorf("placement depends on PR order in %d cases; first: %s", differ, example)
	}
}

func scmPRClasses() []PRFacts {
	comments := []bool{false, true}
	if !exhaustiveRun() {
		comments = comments[:1]
	}
	var out []PRFacts
	for flags := 0; flags < 8; flags++ {
		for _, ci := range []CIState{CIFailing, CIPassing, CIPending, CIUnknown} {
			for _, review := range []ReviewDecision{ReviewApproved, ReviewNone, ReviewChangesRequest, ReviewRequired} {
				for _, merge := range []Mergeability{MergeMergeable, MergeConflicting, MergeBlocked, MergeUnstable, MergeUnknown} {
					for _, comment := range comments {
						out = append(out, PRFacts{
							Draft: flags&1 != 0, Merged: flags&2 != 0, Closed: flags&4 != 0,
							CI: ci, Review: review, Mergeability: merge, ReviewComments: comment,
						})
					}
				}
			}
		}
	}
	return out
}

func TestSCMStatusIsTotalAndIgnoresPROrder(t *testing.T) {
	declared := map[SessionStatus]bool{
		"": true, StatusCIFailed: true, StatusChangesRequested: true, StatusCommented: true, StatusDraft: true,
		StatusReviewPending: true, StatusPROpen: true, StatusApproved: true, StatusMergeable: true, StatusMerged: true,
	}
	prs := scmPRClasses()
	for _, pr := range prs {
		pr.URL = "https://github.com/o/r/pull/1"
		if got := DeriveSCMStatus([]PRFacts{pr}); !declared[got] {
			t.Fatalf("DeriveSCMStatus(%+v) = %q, not a PR status", pr, got)
		}
		live := !pr.Merged && !pr.Closed
		if live && pr.CI == CIFailing {
			idle := SessionFacts{Activity: ActivityIdle, HasSignal: true, LastActivityAt: invNow}
			if got := DeriveStatus(idle, []PRFacts{pr}, invNow, invGrace); got != StatusCIFailed {
				t.Fatalf("an idle worker with one live failing PR reads %q, want ci_failed: %+v", got, pr)
			}
		}
	}
	// Shapes: independent PRs, b stacked on a, and a cycle.
	shapes := [][4]string{{"a", "main", "b", "main"}, {"a", "main", "b", "a"}, {"a", "b", "b", "a"}}
	type tally struct {
		pairs, differ int64
		example       string
	}
	start := time.Now()
	paired := smokeSample(prs, 7)
	indexes := make([]int, len(paired))
	for i := range indexes {
		indexes[i] = i
	}
	states := forEachParallel(indexes, func() *tally { return &tally{} }, func(tl *tally, i int) {
		ab, ba := make([]PRFacts, 2), make([]PRFacts, 2)
		for _, shape := range shapes {
			a := paired[i]
			a.URL, a.SourceBranch, a.TargetBranch = "https://github.com/o/r/pull/1", shape[0], shape[1]
			for _, other := range paired {
				b := other
				b.URL, b.SourceBranch, b.TargetBranch = "https://github.com/o/r/pull/2", shape[2], shape[3]
				ab[0], ab[1], ba[0], ba[1] = a, b, b, a
				x, y := DeriveSCMStatus(ab), DeriveSCMStatus(ba)
				tl.pairs++
				if x != y {
					tl.differ++
					if tl.example == "" {
						tl.example = fmt.Sprintf("a=%+v b=%+v: %q vs %q", a, b, x, y)
					}
				}
			}
		}
	})
	var pairs, differ int64
	example := ""
	for _, s := range states {
		pairs += s.pairs
		differ += s.differ
		if example == "" {
			example = s.example
		}
	}
	t.Logf("%d ordered PR pairs in %s", pairs, time.Since(start).Round(time.Millisecond))
	if differ > 0 {
		t.Errorf("DeriveSCMStatus depends on PR order in %d cases; first: %s", differ, example)
	}
}
