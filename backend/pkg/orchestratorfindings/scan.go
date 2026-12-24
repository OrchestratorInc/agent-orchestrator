package orchestratorfindings

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
)

// Scans are the scans of `ao scan`, in the order its help lists them.
//
// To add one: write it in a file of its own, add it here, and add recorded cases under findingstest/scans.
var Scans = []Scan{prsScan, ciScan, depsScan}

// maxScanFindings is the most findings one scan reports.
const maxScanFindings = 200

// Scan looks at a project's repositories and reports what needs attention.
type Scan struct {
	// Name is the word after `ao scan`, and the source of the findings it records.
	Name  string
	Short string
	Long  string
	// MaxRequests is the most GitHub requests one run makes. Past it the reader returns ErrRequestLimit, which the scan
	// turns into a Gap.
	MaxRequests int
	// Run only reads. What it could not read is a Gap in the result. An error means the scan says nothing about the
	// project, so nothing is recorded: return ErrSignedOut always, and ErrRateLimited unless gaps say what was not read.
	Run func(ctx context.Context, env Env) (Result, error)
}

// Env is what a scan reads with.
type Env struct {
	Repos  []Repo
	GitHub GitHub
	// Login is the person's GitHub login, or empty when the reader is signed in as that person. Scans ask Person.
	Login string
	// App is the login of AO's GitHub App when the reader is signed in as it. Without a Login, the person has then
	// linked no GitHub account, and a scan of one's own work looks at everyone's.
	App string
	// SignIn tells the person how to sign in to GitHub on this host, or how to link an account, in one sentence.
	SignIn string
	Now    time.Time
	// Wait pauses for d, or until ctx ends. Nil waits for real.
	Wait func(ctx context.Context, d time.Duration) error
	// requestsLeft is how many requests the scan can still make.
	requestsLeft func() int
}

// Person returns the GitHub login of the person whose work the scan is about, or "" when only AO's App can read.
func (e Env) Person(ctx context.Context) (string, error) {
	if e.Login != "" || e.App != "" {
		return e.Login, nil
	}
	var user struct{ Login string }
	if _, err := e.GitHub.Get(ctx, "/user", nil, &user); err != nil {
		return "", err
	}
	if user.Login == "" {
		return "", errors.New("GitHub did not say who is signed in")
	}
	return user.Login, nil
}

// Repo is one repository of the project.
type Repo struct {
	Name string
	// GitHub is its full name there, such as "acme/web", or empty when it is not on GitHub.
	GitHub string
	// Path is its checkout on this host, or empty when the host has none.
	Path string
}

// RepoKey is a GitHub repository's name as findings' keys spell it: GitHub ignores case, and two hosts can hold
// different spellings.
func RepoKey(fullName string) string {
	return strings.ToLower(fullName)
}

// Result is what a scan found, in any order.
type Result struct {
	Reports []Report
	Gaps    []Gap
	// Skipped are repositories the scan is not for, each with the reason, such as "lab (not on GitHub)". Unlike a gap,
	// that does not make the list incomplete.
	Skipped []string
	// Notes say what the list is about when it is not what the scan's name promises, or how much of it was read. Each is
	// a sentence.
	Notes []string
}

// ScanRequest starts a scan.
type ScanRequest struct {
	Record bool `json:"record,omitempty" description:"Put what it finds in the project's inbox."`
}

// ScanReport is the outcome of a scan.
type ScanReport struct {
	Scan    string    `json:"scan"`
	At      time.Time `json:"at" description:"When the scan started."`
	Repos   []string  `json:"repos"`
	Skipped []string  `json:"skipped" description:"Repositories the scan is not for, and why."`
	Notes   []string  `json:"notes,omitempty" description:"What the list is about: whose work, when it is not the user's own, or how much was read."`
	// Findings are ranked, the worst first.
	Findings []ScanFinding `json:"findings" description:"The worst first."`
	Complete bool          `json:"complete" description:"False when something could not be read; gaps say what."`
	Gaps     []Gap         `json:"gaps"`
	Recorded *ScanRecorded `json:"recorded,omitempty"`
}

// ScanFinding is one thing a scan found. The rest is set once it is recorded.
type ScanFinding struct {
	Report
	ID         string     `json:"id,omitempty"`
	Status     Status     `json:"status,omitempty"`
	HeldReason HeldReason `json:"heldReason,omitempty"`
	WorkerID   string     `json:"workerId,omitempty" description:"Session that works on it."`
	WorkerHost string     `json:"workerHost,omitempty" description:"Where that session runs, if not here: cloud, or the computer's name."`
	// ClosedReason tells of the last time it was dismissed or done, also after it came back.
	ClosedReason string `json:"closedReason,omitempty" description:"Why it was dismissed or done the last time, also after it came back."`
}

// ScanRecorded counts what a recorded scan changed in the inbox.
type ScanRecorded struct {
	New      int `json:"new"`
	Returned int `json:"returned" description:"Done or dismissed findings that are back."`
	Closed   int `json:"closed" description:"Findings the scan no longer sees."`
}

// RunScan runs the scan called name. Its error is an *Error unless the scan itself is broken.
func RunScan(ctx context.Context, name string, env Env) (ScanReport, error) {
	i := slices.IndexFunc(Scans, func(s Scan) bool { return s.Name == name })
	if i < 0 {
		return ScanReport{}, &Error{Status: http.StatusNotFound, Code: "SCAN_NOT_FOUND", Message: "Unknown scan"}
	}
	return Scans[i].run(ctx, env)
}

func (s Scan) run(ctx context.Context, env Env) (ScanReport, error) {
	env.Now = stamp(env.Now)
	limited := &limitedGitHub{next: env.GitHub, left: s.MaxRequests}
	env.GitHub, env.requestsLeft = limited, limited.requestsLeft
	if env.Wait == nil {
		env.Wait = wait
	}
	result, err := s.Run(ctx, env)
	if err != nil {
		return ScanReport{}, scanError(ctx, env, err)
	}
	out := ScanReport{Scan: s.Name, At: env.Now, Repos: []string{}, Findings: []ScanFinding{}, Gaps: append([]Gap{}, result.Gaps...), Skipped: append([]string{}, result.Skipped...), Notes: result.Notes}
	for _, repo := range env.Repos {
		if repo.GitHub != "" {
			out.Repos = append(out.Repos, repo.GitHub)
		} else {
			out.Repos = append(out.Repos, repo.Name)
		}
	}
	for _, r := range result.Reports {
		clean, err := r.Clean()
		if err != nil {
			return ScanReport{}, fmt.Errorf("scan %s reported %q: %w", s.Name, r.Key, err)
		}
		if !slices.ContainsFunc(out.Findings, func(known ScanFinding) bool { return known.Key == clean.Key }) {
			out.Findings = append(out.Findings, ScanFinding{Report: clean})
		}
	}
	slices.SortStableFunc(out.Findings, func(a, b ScanFinding) int { return a.Severity.Rank() - b.Severity.Rank() })
	if len(out.Findings) > maxScanFindings {
		out.Gaps = append(out.Gaps, Gap{Why: fmt.Sprintf("%d findings are too many to list. These are the %d most severe.", len(out.Findings), maxScanFindings)})
		out.Findings = out.Findings[:maxScanFindings]
	}
	out.Complete = len(out.Gaps) == 0
	return out, nil
}

// Look is what the scan saw, for Inbox.Record.
func (r *ScanReport) Look() Look {
	look := Look{Source: r.Scan, At: r.At, Gaps: r.Gaps, Reports: make([]Report, len(r.Findings))}
	for i, f := range r.Findings {
		look.Reports[i] = f.Report
	}
	return look
}

// SetRecorded adds what Inbox.Record made of the scan's Look.
func (r *ScanReport) SetRecorded(recorded Recorded) {
	r.Recorded = &ScanRecorded{New: recorded.New, Returned: recorded.Returned, Closed: recorded.Closed}
	if n := recorded.Refused; n > 0 {
		r.Gaps = append(r.Gaps, Gap{Why: fmt.Sprintf("The inbox is full, leaving %s not recorded: it keeps %d and only done ones make room.", count(n, "finding"), MaxKept)})
		r.Complete = false
	}
	for i, f := range recorded.Findings {
		out := &r.Findings[i]
		out.ID, out.Status, out.HeldReason, out.ClosedReason = f.ID, f.Status, f.HeldReason, f.ClosedReason
		out.WorkerID, out.WorkerHost = f.WorkerID, f.WorkerHost
	}
}

func scanError(ctx context.Context, env Env, err error) error {
	var own *Error
	switch {
	case ctx.Err() != nil:
		return &Error{Status: http.StatusServiceUnavailable, Code: "SCAN_TIMED_OUT", Message: "The scan took too long and was stopped. Nothing was recorded", Err: err}
	case errors.As(err, &own):
		return err
	case errors.Is(err, ErrRateLimited):
		return &Error{Status: http.StatusTooManyRequests, Code: "GITHUB_RATE_LIMITED", Message: rateLimitText(err) + ". Nothing was scanned or recorded", Err: err}
	case errors.Is(err, ErrSignedOut):
		return &Error{Status: http.StatusServiceUnavailable, Code: "GITHUB_SIGNED_OUT", Message: strings.TrimSpace("There is no working GitHub sign-in to read with. Nothing was scanned or recorded. " + env.SignIn), Err: err}
	}
	return &Error{Status: http.StatusServiceUnavailable, Code: "SCAN_FAILED", Message: "GitHub could not be read. Nothing was scanned or recorded. Try again later", Err: err}
}

func wait(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func rateLimitText(err error) string {
	var limited *RateLimitedError
	if errors.As(err, &limited) && !limited.ResetAt.IsZero() {
		return "GitHub allows no more reads until " + limited.ResetAt.UTC().Format("15:04 MST")
	}
	return "GitHub allows no more reads"
}
