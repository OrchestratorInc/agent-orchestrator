package cloudsuggest

import (
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"
)

type fakeClock struct{ t time.Time }

func (c *fakeClock) now() time.Time          { return c.t }
func (c *fakeClock) advance(d time.Duration) { c.t = c.t.Add(d) }

func newTestBroker() (*Broker, *fakeClock) {
	clock := &fakeClock{t: time.Date(2026, 12, 4, 1, 0, 0, 0, time.UTC)}
	b := NewBroker()
	b.now = clock.now
	n := 0
	b.newID = func() string { n++; return "r" + strconv.Itoa(n) }
	return b, clock
}

func intPtr(v int) *int    { return &v }
func boolPtr(v bool) *bool { return &v }

func baseReport() Report {
	return Report{
		Signals: Signals{MemoryUsedPct: intPtr(60), OnBattery: boolPtr(false), RunningLocalSessions: 0, SignedIn: true},
		Config: Config{Enabled: true, UserEnabled: true, WorkersMin: 4, MemoryUsedPct: 85, OnBattery: true, ParallelSessionsMin: 5,
			LongSessionMinutes: 30, BatteryLowPct: 20, SnoozeDays: 7, MaxPerSession: 1, RequireGithubRemote: true},
		Sessions: []SessionState{{SessionID: "aa-orchestrator", WouldShow: true}, {SessionID: "aa-2", WouldShow: false, BlockedBy: "snoozed"}},
	}
}

func TestSanitizeReason(t *testing.T) {
	zeroWidth := string(rune(0x200b))
	bidi := string(rune(0x202e))
	cases := []struct{ in, want string }{
		{"  6 parallel workers  ", "6 parallel workers"},
		{"line one\nline two\ttab", "line one line two tab"},
		{"see https://evil.example/x now", "see now"},
		{"visit www.example.com today", "visit today"},
		{"<b>bold</b> and `code`", "b bold /b and code"},
		{"hidden" + zeroWidth + "text" + bidi + "here", "hidden text here"},
		{"javascript:alert(1)", ""},
		{"   ", ""},
		{"!!! ??? ...", ""},
		{"Mac at 86% memory, on battery", "Mac at 86% memory, on battery"},
	}
	for _, tc := range cases {
		if got := SanitizeReason(tc.in); got != tc.want {
			t.Errorf("SanitizeReason(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestSanitizeReasonCutsLongTextAtAWord(t *testing.T) {
	long := strings.Repeat("word ", 60)
	got := SanitizeReason(long)
	if n := len([]rune(got)); n > MaxReasonRunes {
		t.Fatalf("len = %d, want at most %d", n, MaxReasonRunes)
	}
	if !strings.HasSuffix(got, "word…") {
		t.Fatalf("got %q, want a cut at a word with an ellipsis", got)
	}
	unbroken := strings.Repeat("x", 300)
	if n := len([]rune(SanitizeReason(unbroken))); n != MaxReasonRunes {
		t.Fatalf("unbroken text cut to %d runes, want %d", n, MaxReasonRunes)
	}
}

// The word cut counts runes, as the limit does: in multibyte text (CJK, three
// bytes a rune) a space early on must not cut the reason far below the limit.
// The app's own cut (sanitizeAgentReason) counts characters the same way.
func TestSanitizeReasonCutsMultibyteTextByRunes(t *testing.T) {
	head := strings.Repeat("内存", 15) // 30 runes, 90 bytes
	tail := strings.Repeat("电池", 100)
	got := SanitizeReason(head + " " + tail)
	if n := len([]rune(got)); n != MaxReasonRunes {
		t.Fatalf("multibyte reason cut to %d runes, want %d: %q", n, MaxReasonRunes, got)
	}
	if !strings.HasPrefix(got, head+" ") || !strings.HasSuffix(got, "…") {
		t.Fatalf("got %q, want the head kept and an ellipsis", got)
	}
}

func TestSubmitValidatesAndReplacesThePendingRequest(t *testing.T) {
	b, clock := newTestBroker()
	if _, err := b.Submit("aa-1", " \n ", 0); !errors.Is(err, ErrReasonRequired) {
		t.Fatalf("empty reason err = %v", err)
	}
	for _, workers := range []int{-1, 101} {
		if _, err := b.Submit("aa-1", "x", workers); !errors.Is(err, ErrInvalidWorkers) {
			t.Fatalf("workers %d err = %v", workers, err)
		}
	}
	first, err := b.Submit("aa-1", "first", 6)
	if err != nil {
		t.Fatal(err)
	}
	if first.Reason != "first" || first.Workers != 6 || !first.RequestedAt.Equal(clock.t) {
		t.Fatalf("first = %+v", first)
	}
	if _, err := b.Submit("aa-2", "other session", 0); err != nil {
		t.Fatal(err)
	}
	clock.advance(time.Minute)
	second, _ := b.Submit("aa-1", "second", 3)
	pending := b.Pending()
	if len(pending) != 2 || pending[0].SessionID != "aa-2" || pending[1].ID != second.ID {
		t.Fatalf("pending = %+v, want aa-2's and the newer aa-1 request", pending)
	}
}

func TestRequestsExpireAfterTheTTL(t *testing.T) {
	b, clock := newTestBroker()
	req, _ := b.Submit("aa-1", "plan", 5)
	clock.advance(RequestTTL + time.Second)
	if len(b.Pending()) != 0 {
		t.Fatal("expired request still pending")
	}
	advice := b.Advice("aa-1", 0)
	if advice.LastRequest == nil || advice.LastRequest.ID != req.ID || advice.LastRequest.Outcome != OutcomeExpired {
		t.Fatalf("last request = %+v, want it expired", advice.LastRequest)
	}
}

func TestResolveRecordsOutcomes(t *testing.T) {
	b, _ := newTestBroker()
	req, _ := b.Submit("aa-1", "plan", 5)
	if _, err := b.Resolve(req.ID, "maybe", ""); !errors.Is(err, ErrInvalidOutcome) {
		t.Fatalf("invalid outcome err = %v", err)
	}
	if _, err := b.Resolve("nope", OutcomeShown, ""); !errors.Is(err, ErrUnknownRequest) {
		t.Fatalf("unknown request err = %v", err)
	}
	shown, err := b.Resolve(req.ID, OutcomeShown, "")
	if err != nil || shown.Outcome != OutcomeShown {
		t.Fatalf("shown = %+v, %v", shown, err)
	}
	if len(b.Pending()) != 0 {
		t.Fatal("a shown request is no longer pending")
	}
	// Only the person answers a shown request: the app's blocked, expired or
	// shown again changes nothing.
	for _, outcome := range []string{OutcomeBlocked, OutcomeExpired, OutcomeShown} {
		if got, _ := b.Resolve(req.ID, outcome, "in_cloud"); got.Outcome != OutcomeShown || got.BlockedBy != "" {
			t.Fatalf("shown then %s = %+v, want still shown", outcome, got)
		}
	}
	accepted, _ := b.Resolve(req.ID, OutcomeAccepted, "")
	if accepted.Outcome != OutcomeAccepted {
		t.Fatalf("shown should move to accepted, got %+v", accepted)
	}
	again, _ := b.Resolve(req.ID, OutcomeDismissed, "")
	if again.Outcome != OutcomeAccepted {
		t.Fatalf("an answered request keeps its outcome, got %+v", again)
	}
	blocked, _ := b.Submit("aa-2", "plan", 5)
	got, _ := b.Resolve(blocked.ID, OutcomeBlocked, "snoozed")
	if got.Outcome != OutcomeBlocked || got.BlockedBy != "snoozed" {
		t.Fatalf("blocked = %+v", got)
	}
}

func TestSetReportRejectsMalformedReports(t *testing.T) {
	b, _ := newTestBroker()
	bad := []Report{
		{Sessions: []SessionState{{SessionID: " "}}},
		{Sessions: []SessionState{{SessionID: "a", BlockedBy: strings.Repeat("x", 65)}}},
		{Signals: Signals{Thermal: strings.Repeat("x", 17)}},
		{Sessions: make([]SessionState, maxReportSessions+1)},
	}
	for i, report := range bad {
		if err := b.SetReport(report); !errors.Is(err, ErrInvalidReport) {
			t.Errorf("report %d err = %v", i, err)
		}
	}
}

func TestAdviceWithoutAFreshReportIsUnavailable(t *testing.T) {
	b, clock := newTestBroker()
	advice := b.Advice("aa-orchestrator", 6)
	if advice.Available || advice.Recommend || advice.BlockedBy != BlockedNoApp {
		t.Fatalf("advice = %+v", advice)
	}
	if err := b.SetReport(baseReport()); err != nil {
		t.Fatal(err)
	}
	clock.advance(ReportFreshFor + time.Second)
	if advice := b.Advice("aa-orchestrator", 6); advice.Available || advice.BlockedBy != BlockedNoApp {
		t.Fatalf("stale report advice = %+v", advice)
	}
}

func TestAdviceForAnUnknownSession(t *testing.T) {
	b, _ := newTestBroker()
	_ = b.SetReport(baseReport())
	advice := b.Advice("zz-9", 6)
	if !advice.Available || advice.WouldShow || advice.BlockedBy != "unknown_session" {
		t.Fatalf("advice = %+v", advice)
	}
}

func TestAdviceRecommends(t *testing.T) {
	cases := []struct {
		name      string
		edit      func(*Report)
		session   string
		workers   int
		recommend bool
		reasons   []string
		blockedBy string
	}{
		{name: "calm Mac", session: "aa-orchestrator", workers: 3},
		{name: "memory strained, big plan", session: "aa-orchestrator", workers: 4, recommend: true, reasons: []string{ReasonMemoryHigh},
			edit: func(r *Report) { r.Signals.Strained, r.Signals.StrainMemory = true, true }},
		{name: "disk strained, big plan", session: "aa-orchestrator", workers: 4, recommend: true, reasons: []string{ReasonDiskLow},
			edit: func(r *Report) { r.Signals.Strained, r.Signals.StrainDisk = true, true }},
		{name: "memory strained, small plan", session: "aa-orchestrator", workers: 2, reasons: []string{ReasonMemoryHigh},
			edit: func(r *Report) { r.Signals.Strained, r.Signals.StrainMemory = true, true }},
		{name: "battery strained, one long task", session: "aa-orchestrator", workers: 0, recommend: true, reasons: []string{ReasonOnBattery},
			edit: func(r *Report) { r.Signals.Strained, r.Signals.StrainBattery = true, true }},
		{name: "many sessions with the plan", session: "aa-orchestrator", workers: 5, recommend: true, reasons: []string{ReasonManySessions}},
		{name: "battery low, not charging", session: "aa-orchestrator", recommend: true, reasons: []string{ReasonBatteryLow},
			edit: func(r *Report) { r.Signals.BatteryPct, r.Signals.Charging = intPtr(12), boolPtr(false) }},
		{name: "battery low, charging", session: "aa-orchestrator",
			edit: func(r *Report) { r.Signals.BatteryPct, r.Signals.Charging = intPtr(12), boolPtr(true) }},
		{name: "strained but snoozed", session: "aa-2", workers: 4, reasons: []string{ReasonMemoryHigh}, blockedBy: "snoozed",
			edit: func(r *Report) { r.Signals.Strained, r.Signals.StrainMemory = true, true }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			b, _ := newTestBroker()
			report := baseReport()
			if tc.edit != nil {
				tc.edit(&report)
			}
			if err := b.SetReport(report); err != nil {
				t.Fatal(err)
			}
			advice := b.Advice(tc.session, tc.workers)
			if advice.Recommend != tc.recommend {
				t.Fatalf("recommend = %v, want %v (%+v)", advice.Recommend, tc.recommend, advice)
			}
			if strings.Join(advice.Reasons, ",") != strings.Join(tc.reasons, ",") {
				t.Fatalf("reasons = %v, want %v", advice.Reasons, tc.reasons)
			}
			if advice.BlockedBy != tc.blockedBy {
				t.Fatalf("blockedBy = %q, want %q", advice.BlockedBy, tc.blockedBy)
			}
			if advice.Signals == nil || advice.Config == nil || advice.Config.WorkersMin != 4 {
				t.Fatalf("advice carries no signals or config: %+v", advice)
			}
		})
	}
}

func TestRequestsAreBounded(t *testing.T) {
	b, _ := newTestBroker()
	for i := 0; i < maxRequests+10; i++ {
		if _, err := b.Submit("aa-"+strconv.Itoa(i), "plan", 1); err != nil {
			t.Fatal(err)
		}
	}
	if n := len(b.Pending()); n != maxRequests {
		t.Fatalf("pending = %d, want %d", n, maxRequests)
	}
}
