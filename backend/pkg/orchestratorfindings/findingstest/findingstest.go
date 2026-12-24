// Package findingstest checks a host of orchestratorfindings against recorded cases, so the desktop daemon and AO Cloud
// find, keep and print the same things.
//
// Each case is a .json file beside its .golden file. Run the tests of this package with UPDATE_GOLDEN=1 to write the
// golden files, and read what changed in them.
package findingstest

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

//go:embed inbox scans
var files embed.FS

// step is one command on an inbox. Dismiss, Accept, Done and Show name a finding by its fingerprint.
type step struct {
	At     time.Time
	Record *struct {
		Source  string
		Reports []orchestratorfindings.Report
		Gaps    []orchestratorfindings.Gap
	}
	Add             *orchestratorfindings.AddRequest
	Accept, Worker  string
	WorkerHost      string
	Dismiss, Reason string
	Done            string
	Show            string
	List            string
	Propose         string
	Observe         string
	Kinds           bool
	// Fill adds this many findings with a status to a full or nearly full inbox, the first closed a day before the next.
	Fill *struct {
		Status orchestratorfindings.Status
		Count  int
	}
}

// Inbox runs the recorded inbox cases through a host's store. open returns how the host changes the inbox of a new
// project: it loads the inbox, calls change and saves the inbox, unless change returns an error.
func Inbox(t *testing.T, open func(t *testing.T) func(change func(*orchestratorfindings.Inbox) error) error) {
	each(t, "inbox", func(t *testing.T, in []byte) string {
		var c struct {
			Zone  string
			Steps []step
		}
		decode(t, in, &c)
		zone, err := time.LoadLocation(c.Zone)
		if err != nil {
			t.Fatal(err)
		}
		update := open(t)
		ids := 0
		var out bytes.Buffer
		for _, s := range c.Steps {
			now := s.At.In(zone)
			fmt.Fprintf(&out, "== %s %s\n", now.Format("2006-01-02 15:04"), s.name())
			err := update(func(b *orchestratorfindings.Inbox) error {
				b.NewID = func() string { ids++; return fmt.Sprintf("fnd_%d", ids) }
				return s.run(b, now, &out)
			})
			var refused *orchestratorfindings.Error
			if errors.As(err, &refused) {
				fmt.Fprintf(&out, "refused with %s: %s\n", refused.Code, refused.Message)
			} else if err != nil {
				t.Fatal(err)
			}
		}
		return out.String()
	})
}

func (s step) name() string {
	switch {
	case s.Record != nil:
		return "record " + s.Record.Source
	case s.Add != nil:
		return "add " + s.Add.Title
	case s.Accept != "":
		return "accept " + s.Accept
	case s.Dismiss != "":
		return "dismiss " + s.Dismiss
	case s.Done != "":
		return "done " + s.Done
	case s.Show != "":
		return "show " + s.Show
	case s.Propose != "":
		return "propose " + s.Propose
	case s.Observe != "":
		return "observe " + s.Observe
	case s.Kinds:
		return "kinds"
	case s.Fill != nil:
		return fmt.Sprintf("fill with %d %s", s.Fill.Count, s.Fill.Status)
	}
	return "list " + s.List
}

func (s step) run(b *orchestratorfindings.Inbox, now time.Time, w io.Writer) error {
	id := func(fingerprint string) string {
		for _, f := range b.Findings {
			if f.Fingerprint() == fingerprint {
				return f.ID
			}
		}
		return ""
	}
	changed := func(f interface{ WriteChange(io.Writer) error }, err error) error {
		if err != nil {
			return err
		}
		return f.WriteChange(w)
	}
	setKind := func(kind string, mode orchestratorfindings.Mode) error {
		k, err := b.SetKind(now, kind, mode)
		if err != nil {
			return err
		}
		return orchestratorfindings.KindList{Kinds: []orchestratorfindings.KindStatus{k}}.WriteText(w)
	}
	switch {
	case s.Fill != nil:
		s.fill(b, now)
		return nil
	case s.Record != nil:
		got := b.Record(now, orchestratorfindings.Look{Source: s.Record.Source, At: now, Reports: s.Record.Reports, Gaps: s.Record.Gaps})
		_, err := fmt.Fprintf(w, "%d new, %d back again, %d closed, %d refused\n", got.New, got.Returned, got.Closed, got.Refused)
		return err
	case s.Add != nil:
		f, err := b.Add(now, *s.Add)
		return changed(f, err)
	case s.Accept != "":
		f, err := b.Accept(now, id(s.Accept), orchestratorfindings.AcceptRequest{WorkerID: s.Worker, WorkerHost: s.WorkerHost})
		return changed(f, err)
	case s.Dismiss != "":
		d, err := b.Dismiss(now, id(s.Dismiss), "user", s.Reason)
		return changed(d, err)
	case s.Done != "":
		f, err := b.Done(now, id(s.Done), "user", s.Reason)
		return changed(f, err)
	case s.Show != "":
		f, err := b.Get(now, id(s.Show))
		if err != nil {
			return err
		}
		return f.WriteText(w, now.Location())
	case s.Propose != "":
		return setKind(s.Propose, orchestratorfindings.Propose)
	case s.Observe != "":
		return setKind(s.Observe, orchestratorfindings.Observe)
	case s.Kinds:
		return b.KindList(now).WriteText(w)
	}
	list, err := b.List(now, s.List)
	if err != nil {
		return err
	}
	return list.WriteText(w, s.List)
}

func (s step) fill(b *orchestratorfindings.Inbox, now time.Time) {
	for i := range s.Fill.Count {
		at := now.UTC().AddDate(0, 0, i-s.Fill.Count)
		f := orchestratorfindings.Finding{
			ID: b.NewID(), Source: "prs", Status: s.Fill.Status, FirstSeenAt: at, LastSeenAt: at, TimesSeen: 1,
			Report: orchestratorfindings.Report{
				Key: fmt.Sprintf("%s-%d", s.Fill.Status, i+1), Kinds: []string{"pr.inactive"}, Facts: []string{},
				Title: fmt.Sprintf("Number %d", i+1), Severity: orchestratorfindings.Low,
			},
		}
		if s.Fill.Status == orchestratorfindings.Dismissed || s.Fill.Status == orchestratorfindings.Done {
			f.ProposedAt, f.ClosedAt, f.ClosedBy, f.ClosedReason = at, at, "user", "Before"
		}
		b.Findings = append(b.Findings, f)
	}
}

// answer is what GitHub says to the next request for On: the name of a GraphQL query, or "GET /path?query".
type answer struct {
	On string
	// Owner is whose repositories a GraphQL query must be about.
	Owner string
	// With is text the GraphQL query or its variables must have.
	With    string
	Status  int
	Headers map[string]string
	Body    json.RawMessage
	// Size pads the body with spaces to this many bytes, for an answer that is too large for every host.
	Size int
}

// Scans runs the recorded scan cases through a host's GitHub reader. open returns a signed-in reader of the GitHub
// whose REST API is at baseURL and whose GraphQL API is at baseURL + "/graphql".
func Scans(t *testing.T, open func(t *testing.T, baseURL string) orchestratorfindings.GitHub) {
	each(t, "scans", func(t *testing.T, in []byte) string {
		var c struct {
			Scan    string
			Now     time.Time
			Login   string
			App     string
			Repos   []orchestratorfindings.Repo
			Answers []answer
			// Inbox is what happened in the project's inbox before the scan. With it, the scan is recorded there.
			Inbox []step
		}
		decode(t, in, &c)
		github := &recorded{t: t, answers: c.Answers}
		server := httptest.NewServer(github)
		t.Cleanup(server.Close)
		report, err := orchestratorfindings.RunScan(t.Context(), c.Scan, orchestratorfindings.Env{
			Repos: c.Repos, GitHub: &ownedQueries{open(t, server.URL), github}, Login: c.Login, App: c.App, SignIn: "Sign in again.", Now: c.Now,
			Wait: func(context.Context, time.Duration) error { return nil },
		})
		for _, left := range github.answers {
			t.Errorf("the scan never asked for %s", left.On)
		}
		var refused *orchestratorfindings.Error
		if errors.As(err, &refused) {
			return fmt.Sprintf("refused with %s: %s\n", refused.Code, refused.Message)
		} else if err != nil {
			t.Fatal(err)
		}
		if len(c.Inbox) > 0 {
			ids := 0
			inbox := &orchestratorfindings.Inbox{NewID: func() string { ids++; return fmt.Sprintf("fnd_%d", ids) }}
			for _, s := range c.Inbox {
				if err := s.run(inbox, s.At, io.Discard); err != nil {
					t.Fatalf("%s: %v", s.name(), err)
				}
			}
			report.SetRecorded(inbox.Record(c.Now, report.Look()))
		}
		var out bytes.Buffer
		if err := report.WriteText(&out); err != nil {
			t.Fatal(err)
		}
		out.WriteString("\n== json\n")
		encoder := json.NewEncoder(&out)
		encoder.SetEscapeHTML(false)
		encoder.SetIndent("", "  ")
		if err := encoder.Encode(report); err != nil {
			t.Fatal(err)
		}
		return out.String()
	})
}

type recorded struct {
	t       *testing.T
	mu      sync.Mutex
	answers []answer
	// owner is whose repositories the GraphQL query that runs now is about.
	owner string
}

// ownedQueries tells the recorded GitHub about the owner of a query, which GitHub itself never hears.
type ownedQueries struct {
	orchestratorfindings.GitHub
	recorded *recorded
}

func (q *ownedQueries) Query(ctx context.Context, owner, query string, variables map[string]any, out any) error {
	q.recorded.mu.Lock()
	q.recorded.owner = owner
	q.recorded.mu.Unlock()
	return q.GitHub.Query(ctx, owner, query, variables, out)
}

var queryName = regexp.MustCompile(`^\s*query\s+(\w+)`)

func (g *recorded) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	defer g.mu.Unlock()
	on, asked := r.Method+" "+r.URL.RequestURI(), ""
	if r.URL.Path == "/graphql" {
		var body struct {
			Query     string
			Variables json.RawMessage
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			g.t.Errorf("a GraphQL request without JSON: %v", err)
		}
		if m := queryName.FindStringSubmatch(body.Query); m != nil {
			on = m[1]
		}
		asked = body.Query + string(body.Variables)
		if strings.Contains(asked, "viewer") {
			g.t.Errorf("%s asks for the viewer, which differs between hosts", on)
		}
	}
	// Queries can run at the same time, so the first answer that fits counts.
	fits := func(a answer) bool {
		return a.On == on && (asked == "" || (a.Owner == g.owner && strings.Contains(asked, a.With)))
	}
	i := slices.IndexFunc(g.answers, fits)
	if i < 0 {
		i = slices.IndexFunc(g.answers, func(a answer) bool { return a.On == on })
	}
	if i >= 0 {
		a := g.answers[i]
		if !fits(a) {
			g.t.Errorf("%s was asked about %q, want %q and %q in:\n%s", on, g.owner, a.Owner, a.With, asked)
		}
		g.answers = append(g.answers[:i:i], g.answers[i+1:]...)
		for k, v := range a.Headers {
			w.Header().Set(k, v)
		}
		w.Header().Set("Content-Type", "application/json")
		if a.Status != 0 {
			w.WriteHeader(a.Status)
		}
		_, _ = w.Write(a.Body)
		_, _ = w.Write(bytes.Repeat([]byte(" "), max(0, a.Size-len(a.Body))))
		return
	}
	g.t.Errorf("no recorded answer left for %s", on)
	w.WriteHeader(http.StatusTeapot)
}

func each(t *testing.T, dir string, run func(t *testing.T, in []byte) string) {
	cases, err := files.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range cases {
		name, isCase := strings.CutSuffix(file.Name(), ".json")
		if !isCase {
			continue
		}
		t.Run(name, func(t *testing.T) {
			in, err := files.ReadFile(path.Join(dir, file.Name()))
			if err != nil {
				t.Fatal(err)
			}
			got := run(t, in)
			golden := path.Join(dir, name+".golden")
			if os.Getenv("UPDATE_GOLDEN") != "" {
				if err := os.WriteFile(golden, []byte(got), 0o600); err != nil {
					t.Fatal(err)
				}
				return
			}
			want, err := files.ReadFile(golden)
			if err != nil {
				t.Fatal(err)
			}
			if got != string(want) {
				t.Errorf("not what %s says. Got:\n%s", golden, got)
			}
		})
	}
}

func decode(t *testing.T, in []byte, into any) {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(in))
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		t.Fatal(err)
	}
}
