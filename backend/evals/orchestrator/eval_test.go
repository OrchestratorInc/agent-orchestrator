//go:build !windows

// Package orchestratoreval scores the V2 orchestrator on scripted scenarios: a real daemon and a real
// orchestrator model, stub workers that send scripted reports, and checks on what it did.
//
//	AO_ORCH_EVAL=1 go test ./evals/orchestrator -run TestOrchestratorEvals -v -timeout 3h
//
// See README.md for the case format, the checks and the environment variables.
package orchestratoreval

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func envInt(key string, def int) int {
	if n, err := strconv.Atoi(os.Getenv(key)); err == nil && n > 0 {
		return n
	}
	return def
}

func envFloat(key string, def float64) float64 {
	if f, err := strconv.ParseFloat(os.Getenv(key), 64); err == nil && f >= 1 {
		return f
	}
	return def
}

func TestCasesLoad(t *testing.T) {
	cases, err := loadCases("cases")
	if err != nil {
		t.Fatal(err)
	}
	if len(cases) == 0 {
		t.Fatal("no cases in cases/")
	}
}

func TestOrchestratorEvals(t *testing.T) {
	if os.Getenv("AO_ORCH_EVAL") != "1" {
		t.Skip("set AO_ORCH_EVAL=1 to run the orchestrator evals (real daemon, real model calls)")
	}
	if _, err := exec.LookPath("claude"); err != nil {
		t.Skip("claude is not on PATH: the orchestrator and the judge run on Claude Code")
	}
	cases, err := loadCases("cases")
	if err != nil {
		t.Fatal(err)
	}
	if f := os.Getenv("AO_ORCH_EVAL_CASES"); f != "" {
		re := regexp.MustCompile(f)
		var picked []*evalCase
		for _, c := range cases {
			if re.MatchString(c.ID) {
				picked = append(picked, c)
			}
		}
		cases = picked
	}
	runs := envInt("AO_ORCH_EVAL_RUNS", 3)
	scale := envFloat("AO_ORCH_EVAL_SCALE", 6)
	parallel := envInt("AO_ORCH_EVAL_PARALLEL", 6)
	out := os.Getenv("AO_ORCH_EVAL_OUT")
	if out == "" {
		out = filepath.Join(os.TempDir(), "ao-orch-eval-"+time.Now().Format("20060102-150405"))
	}
	if _, err := buildAO(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(aoBinDir) })
	t.Logf("%d cases × %d runs, time scale %g, %d at a time; run folders in %s", len(cases), runs, scale, parallel, out)

	card := &scorecard{Commit: gitHead(), Date: time.Now().UTC().Format("2006-01-02"), Scale: scale, Runs: runs, Cases: map[string]*caseScore{}}
	var mu sync.Mutex
	sem := make(chan struct{}, parallel)
	var wg sync.WaitGroup
	ctx := context.Background()
	for _, c := range cases {
		for i := 1; i <= runs; i++ {
			wg.Add(1)
			go func(c *evalCase, i int) {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				g := gradeRun(ctx, c, filepath.Join(out, c.ID, fmt.Sprintf("run%d", i)), scale)
				mu.Lock()
				card.add(c, g)
				mu.Unlock()
				t.Logf("%s run %d: %s", c.ID, i, map[bool]string{true: "pass", false: "FAIL"}[g.Pass])
			}(c, i)
		}
	}
	wg.Wait()

	base, _ := readScorecard("baseline.json")
	report := card.markdown(base)
	if err := os.WriteFile(filepath.Join(out, "results.md"), []byte(report), 0o644); err != nil {
		t.Error(err)
	}
	if err := card.write(filepath.Join(out, "results.json")); err != nil {
		t.Error(err)
	}
	if os.Getenv("AO_ORCH_EVAL_UPDATE_BASELINE") == "1" {
		next := card
		if base != nil && os.Getenv("AO_ORCH_EVAL_CASES") != "" {
			next = base
			for id, cs := range card.Cases {
				next.Cases[id] = cs
			}
			next.Commit, next.Date = card.Commit, card.Date
		}
		if err := next.write("baseline.json"); err != nil {
			t.Error(err)
		}
	}
	fmt.Println("\n" + report + "\nResults: " + filepath.Join(out, "results.md"))
	for id, cs := range card.Cases {
		if cs.Group == "must-pass" && cs.Passed < cs.Runs {
			t.Errorf("must-pass case %s passed %d/%d runs", id, cs.Passed, cs.Runs)
		}
	}
}

func gradeRun(ctx context.Context, c *evalCase, dir string, scale float64) runGrade {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return runGrade{Err: err}
	}
	res, err := runCase(ctx, c, dir, scale)
	if err != nil {
		if res != nil {
			_ = os.WriteFile(filepath.Join(dir, "grade.txt"), []byte("run error: "+err.Error()+"\n\n"+transcript(res)), 0o644)
		}
		return runGrade{Err: err}
	}
	g := runGrade{Pass: true}
	for _, ck := range c.Expect {
		o := checkFuncs[ck.Kind](res, ck)
		g.Checks = append(g.Checks, o)
		if !o.Pass && !o.NA {
			g.Pass = false
		}
	}
	for _, q := range c.Judge {
		o := judge(ctx, res, q)
		g.Judge = append(g.Judge, o)
		if !o.Pass {
			g.Pass = false
		}
	}
	var log strings.Builder
	for i, ck := range c.Expect {
		fmt.Fprintf(&log, "%v  %s → %s\n", verdict(g.Checks[i]), ck, g.Checks[i].Detail)
	}
	for i, q := range c.Judge {
		fmt.Fprintf(&log, "%v  judge: %s → %s\n", verdict(g.Judge[i]), q, g.Judge[i].Detail)
	}
	for _, n := range res.Notes {
		log.WriteString("note: " + n + "\n")
	}
	log.WriteString("\n" + transcript(res))
	_ = os.WriteFile(filepath.Join(dir, "grade.txt"), []byte(log.String()), 0o644)
	return g
}

func verdict(o outcome) string {
	switch {
	case o.NA:
		return "n/a "
	case o.Pass:
		return "pass"
	}
	return "FAIL"
}

func gitHead() string {
	out, err := exec.Command("git", "rev-parse", "--short=10", "HEAD").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}
