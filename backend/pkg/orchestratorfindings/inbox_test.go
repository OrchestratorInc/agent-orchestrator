package orchestratorfindings

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

type fixture struct {
	*Inbox
	t     *testing.T
	clock time.Time
}

func newFixture(t *testing.T) *fixture {
	return &fixture{Inbox: &Inbox{}, t: t, clock: time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC)}
}

func report(key string, severity Severity, kinds ...string) Report {
	if len(kinds) == 0 {
		kinds = []string{"kind.of_" + strings.ToLower(key)}
	}
	return Report{Key: key, Kinds: kinds, Title: "Problem " + key, Severity: severity}
}

func (f *fixture) record(reports ...Report) Recorded {
	return f.Record(f.clock, Look{Source: "prs", At: f.clock, Reports: reports})
}

func (f *fixture) list(status string) List {
	f.t.Helper()
	list, err := f.List(f.clock, status)
	if err != nil {
		f.t.Fatal(err)
	}
	return list
}

func (f *fixture) finding(key string) Finding {
	f.t.Helper()
	all := f.list("all").Findings
	i := slices.IndexFunc(all, func(x Finding) bool { return x.Key == key })
	if i < 0 {
		f.t.Fatalf("no finding %s", key)
	}
	return all[i]
}

func (f *fixture) dismiss(key string) string {
	f.t.Helper()
	d, err := f.Dismiss(f.clock, f.finding(key).ID, "user", "Not now")
	if err != nil {
		f.t.Fatal(err)
	}
	return d.NowObserved
}

func wantCode(t *testing.T, err error, code string) {
	t.Helper()
	var refusal *Error
	if !errors.As(err, &refusal) || refusal.Code != code {
		t.Fatalf("error = %v, want %s", err, code)
	}
}

// TestStateTable is the table in commands/finding.md: what each event does to a finding in each status.
func TestStateTable(t *testing.T) {
	same, worse := report("P", Medium, "pr.conflict"), report("P", High, "pr.conflict")
	newKind, newFact := report("P", Medium, "pr.conflict", "pr.inactive"), same
	newFact.Facts = []string{"CVE-1"}
	seen := func(r Report) func(*fixture, string) error {
		return func(f *fixture, _ string) error { f.record(r); return nil }
	}
	events := map[string]func(*fixture, string) error{
		"same":     seen(same),
		"worse":    seen(worse),
		"new kind": seen(newKind),
		"new fact": seen(newFact),
		"gone":     func(f *fixture, _ string) error { f.record(); return nil },
		"accept": func(f *fixture, id string) error {
			_, err := f.Accept(f.clock, id, AcceptRequest{WorkerID: "acme-2"})
			return err
		},
		"dismiss": func(f *fixture, id string) error {
			_, err := f.Dismiss(f.clock, id, "user", "No")
			return err
		},
		"done": func(f *fixture, id string) error { _, err := f.Done(f.clock, id, "user", ""); return err },
	}
	const refused = Status("refused")
	open, held, accepted, dismissed, done := Open, Held, Accepted, Dismissed, Done
	for from, want := range map[Status]map[string]Status{
		open:      {"same": open, "worse": open, "new kind": open, "new fact": open, "gone": done, "accept": accepted, "dismiss": dismissed, "done": done},
		held:      {"same": held, "worse": held, "new kind": open, "new fact": held, "gone": done, "accept": accepted, "dismiss": dismissed, "done": done},
		accepted:  {"same": accepted, "worse": accepted, "new kind": accepted, "new fact": accepted, "gone": done, "accept": accepted, "dismiss": dismissed, "done": done},
		dismissed: {"same": dismissed, "worse": open, "new kind": open, "new fact": open, "gone": dismissed, "accept": accepted, "dismiss": refused, "done": refused},
		done:      {"same": open, "worse": open, "new kind": open, "new fact": open, "gone": done, "accept": refused, "dismiss": refused, "done": refused},
	} {
		if len(want) != len(events) {
			t.Fatalf("%s: %d events in the table, want %d", from, len(want), len(events))
		}
		for event, status := range want {
			t.Run(string(from)+" "+event, func(t *testing.T) {
				f := newFixture(t)
				f.record(same)
				id := f.finding("P").ID
				var err error
				switch from {
				case held:
					// Only observed, so it stays held whatever room there is.
					_, err = f.SetKind(f.clock, "pr.conflict", Observe)
				case accepted:
					err = events["accept"](f, id)
				case dismissed:
					err = events["dismiss"](f, id)
				case done:
					err = events["done"](f, id)
				}
				if got := f.finding("P").Status; err != nil || got != from {
					t.Fatalf("start = %s, err %v", got, err)
				}
				f.clock = f.clock.Add(time.Hour)
				err = events[event](f, id)
				if status == refused {
					wantCode(t, err, "FINDING_CLOSED")
					status = from
				} else if err != nil {
					t.Fatal(err)
				}
				if got := f.finding("P"); got.Status != status || got.ID != id {
					t.Fatalf("status = %s (%s), want %s", got.Status, got.ID, status)
				}
			})
		}
	}
}

func TestAcceptAWorkerElsewhere(t *testing.T) {
	f := newFixture(t)
	f.record(report("A", Medium))
	id := f.finding("A").ID
	long := strings.Repeat("\u00e9", MaxWorker)
	for name, req := range map[string]AcceptRequest{
		"no worker":              {WorkerHost: "cloud"},
		"a worker of two lines":  {WorkerID: "a\nb", WorkerHost: "cloud"},
		"a worker too long":      {WorkerID: long + "x", WorkerHost: "cloud"},
		"a place of two lines":   {WorkerID: "a", WorkerHost: "cloud\r\nfnd_1 is done"},
		"a Unicode line break":   {WorkerID: "a", WorkerHost: "one\u2028two"},
		"a terminal code":        {WorkerID: "a", WorkerHost: "\x1b[2Jcloud"},
		"a place too long":       {WorkerID: "a", WorkerHost: long + "x"},
		"a place nobody can see": {WorkerID: "a", WorkerHost: "\u200b"},
	} {
		_, err := f.Accept(f.clock, id, req)
		wantCode(t, err, "INVALID_FINDING")
		if got := f.finding("A"); got.Status != Open || got.WorkerID+got.WorkerHost != "" {
			t.Fatalf("%s changed the finding: %+v", name, got)
		}
	}
	for _, tc := range []struct {
		req          AcceptRequest
		worker, host string
	}{
		{AcceptRequest{WorkerID: " 0b9a ", WorkerHost: " cloud\n"}, "0b9a", "cloud"},
		{AcceptRequest{WorkerID: "web-3", WorkerHost: long}, "web-3", long},
		{AcceptRequest{WorkerID: "web-3", WorkerHost: "Ada\u2019s\u00a0Mac"}, "web-3", "Ada\u2019s Mac"},
		{AcceptRequest{WorkerID: "acme-2", WorkerHost: "  "}, "acme-2", ""},
	} {
		if got, err := f.Accept(f.clock, id, tc.req); err != nil || got.Status != Accepted || got.WorkerID != tc.worker || got.WorkerHost != tc.host {
			t.Errorf("%+v: %+v, %v", tc.req, got, err)
		}
	}

	if _, err := f.Accept(f.clock, id, AcceptRequest{WorkerID: "0b9a", WorkerHost: "cloud"}); err != nil {
		t.Fatal(err)
	}
	f.dismiss("A")
	f.clock = f.clock.Add(time.Hour)
	f.record(report("A", High))
	if got := f.finding("A"); got.Status != Open || got.WorkerID+got.WorkerHost != "" {
		t.Fatalf("back again, still with its old worker: %+v", got)
	}
}

func TestAnInboxFromBeforeWorkersElsewhereStillReads(t *testing.T) {
	var f Finding
	if err := json.Unmarshal([]byte(`{"id":"fnd_1","source":"prs","key":"a","kinds":["a.b"],"title":"T","severity":"low","status":"accepted","workerId":"acme-2"}`), &f); err != nil {
		t.Fatal(err)
	}
	if got := f.standing(); got != "accepted, with worker acme-2" {
		t.Fatalf("standing = %q", got)
	}
}

func TestDismissedStaysAsThePersonSawIt(t *testing.T) {
	f := newFixture(t)
	two := report("P", High, "pr.conflict", "pr.checks_failing")
	f.record(two)
	f.dismiss("P")
	f.clock = f.clock.Add(time.Hour)
	f.record(report("P", Medium, "pr.conflict"))
	f.clock = f.clock.Add(time.Hour)
	f.record(two)
	got := f.finding("P")
	if got.Status != Dismissed || got.TimesSeen != 3 || !got.LastSeenAt.Equal(f.clock) {
		t.Fatalf("back to what was dismissed: %+v", got)
	}
	f.clock = f.clock.Add(time.Hour)
	f.record(report("P", Critical, "pr.conflict"))
	got = f.finding("P")
	if got.Status != Open || got.ClosedReason != "Not now" || got.ClosedBy != "user" {
		t.Fatalf("a worse one must come back and tell of the dismissal: %+v", got)
	}
}

func TestDailyLimitHoldsTheRestUntilTomorrow(t *testing.T) {
	f := newFixture(t)
	var reports []Report
	for i := range MaxNewPerDay + 3 {
		reports = append(reports, report(fmt.Sprintf("P%d", i), Low))
	}
	f.record(append(reports, report("BAD", Critical))...)
	list := f.list("open")
	if len(list.Findings) != MaxNewPerDay || list.Findings[0].Key != "BAD" || list.NewToday != MaxNewPerDay {
		t.Fatalf("open = %d, first %s, new today %d", len(list.Findings), list.Findings[0].Key, list.NewToday)
	}
	if want := []HeldGroup{{Reason: HeldDaily, Count: 4, Worst: Low}}; !slices.Equal(list.Held, want) {
		t.Fatalf("held = %+v", list.Held)
	}
	f.dismiss("BAD")
	if got := f.list("all").Counts; got[Open] != MaxNewPerDay-1 || got[Held] != 4 {
		t.Fatalf("a dismissal must not make room for a new one the same day: %v", got)
	}
	f.clock = time.Date(2026, 3, 3, 0, 0, 0, 0, time.UTC)
	if got := f.list("all").Counts; got[Held] != 0 || got[Open] != MaxNewPerDay+3 {
		t.Fatalf("the next day: %v", got)
	}
}

func TestOpenLimitMakesRoomAsFindingsClose(t *testing.T) {
	f := newFixture(t)
	var reports []Report
	for i := range MaxOpen + 2 {
		reports = append(reports, report(fmt.Sprintf("P%d", i), Low))
	}
	for range 3 {
		f.record(reports...)
		f.clock = f.clock.Add(24 * time.Hour)
	}
	list := f.list("open")
	if want := []HeldGroup{{Reason: HeldOpen, Count: 2, Worst: Low}}; len(list.Findings) != MaxOpen || !slices.Equal(list.Held, want) {
		t.Fatalf("open = %d, held %+v", len(list.Findings), list.Held)
	}
	if _, err := f.Done(f.clock, list.Findings[0].ID, "user", ""); err != nil {
		t.Fatal(err)
	}
	if got := f.list("all").Counts; got[Open] != MaxOpen || got[Held] != 1 {
		t.Fatalf("after one is done: %v", got)
	}
}

func TestTwoDismissalsObserveAKind(t *testing.T) {
	f := newFixture(t)
	f.record(report("A", Low, "pr.inactive"), report("B", Low, "pr.inactive"), report("C", Low, "pr.inactive"),
		report("BOTH", Low, "pr.inactive", "pr.conflict"))
	if observed := f.dismiss("A"); observed != "" {
		t.Fatalf("one dismissal observed %s", observed)
	}
	if _, err := f.Dismiss(f.clock, f.finding("A").ID, "user", "Again"); err == nil {
		t.Fatal("the same finding was dismissed twice")
	}
	if got := f.finding("C").Status; got != Open {
		t.Fatalf("C = %s after one dismissal", got)
	}
	if observed := f.dismiss("B"); observed != "pr.inactive" {
		t.Fatalf("observed = %q", observed)
	}
	if got := f.finding("C"); got.Status != Held || got.HeldReason != HeldObserved {
		t.Fatalf("C = %s %s", got.Status, got.HeldReason)
	}
	if got := f.finding("BOTH").Status; got != Open {
		t.Fatalf("a finding with a proposed kind = %s", got)
	}
	if observed := f.dismiss("BOTH"); observed != "" {
		t.Fatalf("observed %s", observed)
	}
	kinds := f.KindList(f.clock).Kinds
	if len(kinds) != 2 || kinds[0].Kind.Kind != "pr.conflict" || kinds[0].Dismissals != 1 || kinds[1].Mode != Observe {
		t.Fatalf("kinds = %+v", kinds)
	}
	if k, err := f.SetKind(f.clock, "pr.inactive", Propose); err != nil || k.Dismissals != 0 || k.Counts[Open] != 1 {
		t.Fatalf("propose again = %+v, err %v", k, err)
	}
	if got := f.finding("C").Status; got != Open {
		t.Fatalf("C = %s after propose again", got)
	}
	_, err := f.SetKind(f.clock, "pr.unknown", Propose)
	wantCode(t, err, "FINDING_KIND_NOT_FOUND")
}

func TestCriticalIsHeldOnlyWhenThePersonAskedForIt(t *testing.T) {
	const kind = "deps.vulnerable"
	f := newFixture(t)
	var reports []Report
	for i := range MaxOpen {
		reports = append(reports, report(fmt.Sprintf("LOW-%02d", i), Low, kind))
	}
	for range 3 {
		f.record(reports...)
		f.clock = f.clock.AddDate(0, 0, 1)
	}
	f.record(append(reports, report("LATE", High, kind), report("BAD", Critical, kind))...)
	if got := f.list(""); got.Counts[Open] != MaxOpen+1 || f.finding("BAD").Status != Open || f.finding("LATE").HeldReason != HeldOpen {
		t.Fatalf("with %d open: %+v, LATE %+v", MaxOpen, got.Counts, f.finding("LATE"))
	}

	f.dismiss("LOW-00")
	if f.dismiss("LOW-01") != kind {
		t.Fatal("two dismissals did not stop the kind")
	}
	if f.finding("BAD").Status != Open || f.finding("LATE").HeldReason != HeldObserved {
		t.Fatalf("after two dismissals: BAD %s, LATE %s", f.finding("BAD").Status, f.finding("LATE").Status)
	}

	if _, err := f.SetKind(f.clock, kind, Observe); err != nil {
		t.Fatal(err)
	}
	if got := f.list("").Held; f.finding("BAD").HeldReason != HeldObserved || len(got) != 1 || got[0].Worst != Critical {
		t.Fatalf("the person observes the kind: BAD %+v, held %+v", f.finding("BAD"), got)
	}

	if _, err := f.SetKind(f.clock, kind, Propose); err != nil {
		t.Fatal(err)
	}
	f.dismiss("BAD")
	f.record(append(reports, report("BAD", Critical, kind))...)
	if got := f.finding("BAD").Status; got != Dismissed {
		t.Fatalf("a dismissed critical finding is %s after the next look", got)
	}
}

func TestScanClosesOnlyWhatItCouldSee(t *testing.T) {
	f := newFixture(t)
	f.record(report("acme/web#1", Low, "pr.conflict"), report("acme/api#1", Low, "pr.conflict"))
	added, err := f.Add(f.clock, AddRequest{Kind: "docs.outdated", Title: "Old README", Severity: Low})
	if err != nil || added.Source != SourceOrchestrator {
		t.Fatalf("add = %+v, err %v", added, err)
	}
	f.clock = f.clock.Add(time.Hour)
	if got := f.Record(f.clock, Look{Source: "prs", At: f.clock, Gaps: []Gap{{KeyPrefix: "acme/api#", Why: "acme/api cannot be read."}}}); got.Closed != 1 {
		t.Fatalf("closed = %d", got.Closed)
	}
	if got := f.Record(f.clock, Look{Source: "prs", At: f.clock, Gaps: []Gap{{Why: "GitHub stopped answering."}}}); got.Closed != 0 {
		t.Fatalf("an incomplete scan closed %d", got.Closed)
	}
	if got := f.finding("acme/web#1"); got.Status != Done || got.ClosedReason != "No longer found" {
		t.Fatalf("web = %+v", got)
	}
	if api, readme := f.finding("acme/api#1").Status, f.finding(added.Key).Status; api != Open || readme != Open {
		t.Fatalf("api = %s, readme = %s", api, readme)
	}
}

func TestAnOlderLookChangesNothing(t *testing.T) {
	f := newFixture(t)
	start := f.clock
	f.record(report("A", Low), report("B", Low))
	f.clock = start.Add(2 * time.Minute)
	f.record(report("A", High), report("B", Low), report("NEW", Low))
	if _, err := f.Done(f.clock, f.finding("B").ID, "user", "Fixed it"); err != nil {
		t.Fatal(err)
	}
	// It started between the two, saw B before the fix, and ends last.
	got := f.Record(f.clock, Look{Source: "prs", At: start.Add(time.Minute), Reports: []Report{report("A", Low), report("B", Low)}})
	if got.Closed != 0 || got.Returned != 0 {
		t.Fatalf("recorded = %+v", got)
	}
	if a, b, fresh := f.finding("A"), f.finding("B"), f.finding("NEW"); a.Severity != High || b.Status != Done || fresh.Status != Open {
		t.Fatalf("A %s, B %s, NEW %s", a.Severity, b.Status, fresh.Status)
	}
}

func TestAddIsTheSameFindingForTheSameLink(t *testing.T) {
	f := newFixture(t)
	add := func(title, link string) Finding {
		got, err := f.Add(f.clock, AddRequest{Kind: "site.down", Title: title, URL: link, Severity: High})
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	first := add("Site is down", "https://status.acme.test/1")
	if again := add("The site is still down", "https://status.acme.test/1"); again.ID != first.ID || again.TimesSeen != 2 || again.Title != "The site is still down" {
		t.Fatalf("again = %+v", again)
	}
	if other := add("Site is down", "https://status.acme.test/2"); other.ID == first.ID {
		t.Fatal("another link is another finding")
	}
	_, err := f.Add(f.clock, AddRequest{Kind: "site.down", Title: "x", URL: "javascript:alert(1)", Severity: High})
	wantCode(t, err, "INVALID_FINDING")
}

func TestOldDoneFindingsAreForgotten(t *testing.T) {
	f := newFixture(t)
	f.record(report("A", Low), report("B", Low))
	f.dismiss("B")
	f.clock = f.clock.Add(time.Hour)
	f.record()
	f.clock = f.clock.Add(keepDone + time.Hour)
	if got := f.list("all").Counts; got[Done] != 0 || got[Dismissed] != 1 {
		t.Fatalf("statuses = %v", got)
	}
}

func TestTheDayStartsAtThePersonsMidnight(t *testing.T) {
	zone := time.FixedZone("UTC-5", -5*60*60)
	f := newFixture(t)
	f.clock = time.Date(2026, 3, 2, 23, 30, 0, 0, zone)
	var reports []Report
	for i := range MaxNewPerDay + 1 {
		reports = append(reports, report(fmt.Sprintf("P%d", i), Low))
	}
	f.record(reports...)
	// Midnight UTC was hours ago; the person's is in half an hour.
	f.clock = time.Date(2026, 3, 2, 23, 59, 0, 0, zone)
	if got := f.list("open"); got.NewToday != MaxNewPerDay || got.Counts[Held] != 1 {
		t.Fatalf("before midnight: %+v", got.Counts)
	}
	f.clock = time.Date(2026, 3, 3, 0, 0, 0, 0, zone)
	if got := f.list("open"); got.NewToday != 1 || got.Counts[Held] != 0 {
		t.Fatalf("after midnight: %+v, new today %d", got.Counts, got.NewToday)
	}
}
