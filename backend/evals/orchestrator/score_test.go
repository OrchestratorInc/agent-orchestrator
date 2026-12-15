//go:build !windows

package orchestratoreval

import (
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strings"
)

type checkTally struct {
	Name   string `json:"name"`
	Passed int    `json:"passed"`
	NA     bool   `json:"na,omitempty"`
}

type caseScore struct {
	Group    string       `json:"group"`
	Category string       `json:"category"`
	Passed   int          `json:"passed"`
	Runs     int          `json:"runs"`
	Checks   []checkTally `json:"checks,omitempty"`
	Failures []string     `json:"failures,omitempty"`
}

type scorecard struct {
	Commit string                `json:"commit"`
	Date   string                `json:"date"`
	Scale  float64               `json:"timeScale"`
	Runs   int                   `json:"runs"`
	Cases  map[string]*caseScore `json:"cases"`
}

type runGrade struct {
	Pass   bool
	Checks []outcome
	Judge  []outcome
	Err    error
}

var categoryOrder = []string{"respond", "anticipate", "follow-through", "recover", "restrain", "context"}

func (s *scorecard) add(c *evalCase, g runGrade) {
	cs := s.Cases[c.ID]
	if cs == nil {
		cs = &caseScore{Group: c.Group, Category: c.Category}
		for _, ck := range c.Expect {
			cs.Checks = append(cs.Checks, checkTally{Name: ck.String()})
		}
		for _, q := range c.Judge {
			cs.Checks = append(cs.Checks, checkTally{Name: "judge: " + q})
		}
		s.Cases[c.ID] = cs
	}
	cs.Runs++
	if g.Pass {
		cs.Passed++
	}
	if g.Err != nil {
		cs.Failures = append(cs.Failures, "run error: "+trim(g.Err.Error(), 200))
		return
	}
	all := append(append([]outcome{}, g.Checks...), g.Judge...)
	for i, o := range all {
		if i >= len(cs.Checks) {
			break
		}
		if o.NA {
			cs.Checks[i].NA = true
		}
		if o.Pass || o.NA {
			cs.Checks[i].Passed++
		} else {
			cs.Failures = append(cs.Failures, cs.Checks[i].Name+" → "+o.Detail)
		}
	}
}

func (s *scorecard) category(name string) (passed, runs int) {
	for _, cs := range s.Cases {
		if cs.Category == name {
			passed += cs.Passed
			runs += cs.Runs
		}
	}
	return
}

func readScorecard(path string) (*scorecard, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var s scorecard
	return &s, json.Unmarshal(raw, &s)
}

func (s *scorecard) write(path string) error {
	for _, cs := range s.Cases {
		cs.Failures = nil
	}
	raw, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(path, append(raw, '\n'), 0o644)
}

func rate(passed, runs int) string {
	if runs == 0 {
		return "—"
	}
	return fmt.Sprintf("%d/%d (%d%%)", passed, runs, passed*100/runs)
}

func trend(now, base float64, hasBase bool) string {
	switch {
	case !hasBase:
		return "new"
	case now > base+1e-9:
		return "▲"
	case now < base-1e-9:
		return "▼"
	}
	return "="
}

func frac(p, r int) float64 {
	if r == 0 {
		return 0
	}
	return float64(p) / float64(r)
}

func (s *scorecard) markdown(base *scorecard) string {
	var b strings.Builder
	fmt.Fprintf(&b, "### Orchestrator V2 evals (%d runs per case, time scale %g)\n\n", s.Runs, s.Scale)
	b.WriteString("| Category | Baseline | Now | Trend |\n|---|---|---|---|\n")
	for _, cat := range categoryOrder {
		p, r := s.category(cat)
		if r == 0 {
			continue
		}
		bp, br := 0, 0
		if base != nil {
			bp, br = base.category(cat)
		}
		fmt.Fprintf(&b, "| %s | %s | %s | %s |\n", cat, rate(bp, br), rate(p, r), trend(frac(p, r), frac(bp, br), br > 0))
	}
	b.WriteString("\n| Case | Group | Baseline | Now | Trend |\n|---|---|---|---|---|\n")
	ids := sortedKeys(s.Cases)
	sort.SliceStable(ids, func(i, j int) bool { return s.Cases[ids[i]].Group > s.Cases[ids[j]].Group })
	for _, id := range ids {
		cs := s.Cases[id]
		baseCell, tr := "—", "new"
		if base != nil {
			if bc, ok := base.Cases[id]; ok {
				baseCell = fmt.Sprintf("%d/%d", bc.Passed, bc.Runs)
				tr = trend(frac(cs.Passed, cs.Runs), frac(bc.Passed, bc.Runs), true)
			}
		}
		fmt.Fprintf(&b, "| %s | %s | %s | %d/%d | %s |\n", id, cs.Group, baseCell, cs.Passed, cs.Runs, tr)
	}
	var notes []string
	for _, id := range ids {
		for _, ck := range s.Cases[id].Checks {
			if ck.NA {
				notes = append(notes, fmt.Sprintf("%s: `%s` not scored yet (needs the per-wake outcome)", id, ck.Name))
			}
		}
	}
	if len(notes) > 0 {
		b.WriteString("\n" + strings.Join(dedupe(notes), "\n") + "\n")
	}
	var fails []string
	for _, id := range ids {
		for _, f := range dedupe(s.Cases[id].Failures) {
			fails = append(fails, fmt.Sprintf("- **%s**: %s", id, f))
		}
	}
	if len(fails) > 0 {
		b.WriteString("\n<details><summary>Failed checks</summary>\n\n" + strings.Join(fails, "\n") + "\n\n</details>\n")
	}
	return b.String()
}

func dedupe(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}
