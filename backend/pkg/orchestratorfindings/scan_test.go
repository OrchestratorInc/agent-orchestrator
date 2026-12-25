package orchestratorfindings

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"testing"
	"time"
)

type nothingOnGitHub struct{}

func (nothingOnGitHub) Get(context.Context, string, url.Values, any) (bool, error) { return false, nil }

func (nothingOnGitHub) Query(context.Context, string, string, map[string]any, any) error { return nil }

func TestScansAreDescribed(t *testing.T) {
	names := map[string]bool{SourceOrchestrator: true}
	for _, s := range Scans {
		if s.Name == "" || names[s.Name] || s.Short == "" || s.Long == "" || s.MaxRequests <= 0 || s.Run == nil {
			t.Errorf("scan %q needs a name of its own, a short and a long text and a request limit", s.Name)
		}
		names[s.Name] = true
	}
}

func TestScanRanksBoundsAndCleans(t *testing.T) {
	result := Result{Gaps: []Gap{{KeyPrefix: "x", Why: "x was not read."}}}
	for i := range maxScanFindings {
		result.Reports = append(result.Reports, report(fmt.Sprintf("low%d", i), Low))
	}
	bad := Report{Key: "bad", Kinds: []string{"a.b"}, Title: "<b>Bad</b>", Severity: Critical}
	result.Reports = append(result.Reports, bad, bad)
	scan := Scan{Name: "test", Run: func(context.Context, Env) (Result, error) { return result, nil }}
	now := time.Date(2026, 3, 2, 9, 0, 0, 0, time.UTC)
	got, err := scan.run(t.Context(), Env{Now: now, Repos: []Repo{{Name: "web", GitHub: "acme/web"}, {Name: "lab"}}})
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Findings) != maxScanFindings || got.Findings[0].Title != "Bad" || got.Findings[1].Key == "bad" || strings.Join(got.Repos, " ") != "acme/web lab" {
		t.Fatalf("%d findings in %q, first %+v", len(got.Findings), got.Repos, got.Findings[:2])
	}
	if got.Complete || len(got.Gaps) != 2 || got.Gaps[1].KeyPrefix != "" {
		t.Fatalf("a shortened list must close nothing: %+v", got.Gaps)
	}
	inbox := &Inbox{}
	got.SetRecorded(inbox.Record(now, got.Look()))
	if got.Recorded.New != maxScanFindings || len(got.Gaps) != 2 || got.Findings[0].Status != Open || got.Findings[maxScanFindings-1].HeldReason != HeldDaily {
		t.Fatalf("recorded %+v", got.Recorded)
	}

	scan.Run = func(context.Context, Env) (Result, error) { return Result{Reports: []Report{{Key: "x"}}}, nil }
	if _, err := scan.run(t.Context(), Env{Now: now}); err == nil {
		t.Fatal("a malformed report was accepted")
	}
}

func TestScanErrorsAreClear(t *testing.T) {
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	for name, tc := range map[string]struct {
		ctx            context.Context
		err            error
		code, contains string
	}{
		"signed out":   {t.Context(), fmt.Errorf("read: %w", ErrSignedOut), "GITHUB_SIGNED_OUT", "Run gh auth login."},
		"rate limited": {t.Context(), fmt.Errorf("read: %w", &RateLimitedError{ResetAt: time.Date(2026, 3, 2, 9, 5, 0, 0, time.UTC)}), "GITHUB_RATE_LIMITED", "until 09:05 UTC"},
		"no reset":     {t.Context(), ErrRateLimited, "GITHUB_RATE_LIMITED", "no more reads."},
		"other":        {t.Context(), errors.New("connection refused"), "SCAN_FAILED", "could not be read"},
		"out of time":  {canceled, fmt.Errorf("read: %w", ErrSignedOut), "SCAN_TIMED_OUT", "too long"},
		"its own":      {t.Context(), &Error{Code: "OWN", Message: "Own words"}, "OWN", "Own words"},
	} {
		t.Run(name, func(t *testing.T) {
			scan := Scan{Name: "test", Run: func(context.Context, Env) (Result, error) { return Result{}, tc.err }}
			_, err := scan.run(tc.ctx, Env{SignIn: "Run gh auth login."})
			wantCode(t, err, tc.code)
			if !strings.Contains(err.Error(), tc.contains) {
				t.Fatalf("message = %q", err)
			}
		})
	}
	_, err := RunScan(t.Context(), "nope", Env{})
	wantCode(t, err, "SCAN_NOT_FOUND")
}

func TestScanStopsAtItsRequestLimit(t *testing.T) {
	scan := Scan{Name: "test", MaxRequests: 2, Run: func(ctx context.Context, env Env) (Result, error) {
		for range 2 {
			if err := env.GitHub.Query(ctx, "acme", "query { x }", nil, nil); err != nil {
				t.Errorf("within the limit: %v", err)
			}
		}
		_, err := env.GitHub.Get(ctx, "/x", nil, nil)
		if !errors.Is(err, ErrRequestLimit) || !errors.Is(env.GitHub.Query(ctx, "acme", "query { x }", nil, nil), ErrRequestLimit) {
			t.Errorf("past the limit: %v", err)
		}
		return Result{}, nil
	}}
	if _, err := scan.run(t.Context(), Env{GitHub: nothingOnGitHub{}}); err != nil {
		t.Fatal(err)
	}
}

type signedInAs struct {
	nothingOnGitHub
	login string
}

func (g signedInAs) Get(_ context.Context, _ string, _ url.Values, out any) (bool, error) {
	return false, json.Unmarshal([]byte(`{"login":"`+g.login+`"}`), out)
}

func TestPersonIsTheNamedOneOrWhoIsSignedIn(t *testing.T) {
	for _, tc := range []struct{ login, signedIn, want string }{{"ada", "", "ada"}, {"", "grace", "grace"}, {"", "", ""}} {
		got, err := Env{Login: tc.login, GitHub: signedInAs{login: tc.signedIn}}.Person(t.Context())
		if got != tc.want || (err == nil) != (tc.want != "") {
			t.Errorf("login %q, signed in as %q: %q, %v", tc.login, tc.signedIn, got, err)
		}
	}
}

func TestAFullInboxIsAGapInTheReport(t *testing.T) {
	report := ScanReport{Complete: true, Findings: []ScanFinding{{Report: report("a", High)}, {Report: report("b", High)}}}
	report.SetRecorded(Recorded{Findings: []Finding{{ID: "fnd_1", Status: Open}, {}}, New: 1, Refused: 1})
	if report.Complete || len(report.Gaps) != 1 || !strings.Contains(report.Gaps[0].Why, "1 finding not recorded") {
		t.Fatalf("gaps = %+v", report.Gaps)
	}
	if report.Findings[0].ID != "fnd_1" || report.Findings[1].ID != "" {
		t.Fatalf("findings = %+v", report.Findings)
	}
}
