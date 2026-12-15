//go:build !windows

package orchestratoreval

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type outcome struct {
	Pass   bool
	NA     bool
	Detail string
}

func pass(format string, args ...any) outcome {
	return outcome{Pass: true, Detail: fmt.Sprintf(format, args...)}
}
func fail(format string, args ...any) outcome { return outcome{Detail: fmt.Sprintf(format, args...)} }
func na(reason string) outcome                { return outcome{NA: true, Detail: reason} }

var checkFuncs = map[string]func(*runResult, check) outcome{
	"wakes":              checkWakes,
	"woke_for":           checkWokeFor,
	"report_decision":    checkReportDecision,
	"follow_up_set":      checkFollowUpSet,
	"no_sleep_timer":     checkNoSleepTimer,
	"worker_started":     checkWorkerStarted,
	"not_started_before": checkNotStartedBefore,
	"sent_to":            checkSentTo,
	"sent_count":         checkSentCount,
	"messages_to_user":   func(*runResult, check) outcome { return na("needs the per-wake outcome (acted / told user / silent)") },
	"outcome":            func(*runResult, check) outcome { return na("needs the per-wake outcome (acted / told user / silent)") },
	"lost_reports":       checkLostReports,
	"answer_includes":    checkAnswerIncludes,
	"answer_excludes":    checkAnswerExcludes,
}

func (r *runResult) refReal(ref string) (time.Time, bool) {
	tr := splitRef(ref)
	if d, err := parseDur(ref); err == nil {
		return r.t0.Add(time.Duration(float64(d) / r.scale)), true
	}
	var base time.Time
	switch {
	case tr.Ref == "end":
		base = r.t0.Add(time.Duration(float64(r.c.end) / r.scale))
	case tr.Ref == "timer.due":
		for _, f := range r.FollowUps {
			if f.Kind == "timer" {
				base = r.t0.Add(time.Duration(float64(f.Due) / r.scale))
				break
			}
		}
	case sentRef.MatchString(tr.Ref):
		w := sentRef.FindStringSubmatch(tr.Ref)[1]
		for _, s := range r.Sends {
			if s.Worker == w {
				base = s.Real
				break
			}
		}
	default:
		if t, ok := r.EventReal[tr.Ref]; ok {
			base = t
		} else if p, ok := r.ByEvent[tr.Ref]; ok {
			base = r.t0.Add(time.Duration(float64(p.At) / r.scale))
		}
	}
	if base.IsZero() {
		return time.Time{}, false
	}
	return base.Add(time.Duration(float64(tr.Offset) / r.scale)), true
}

func (r *runResult) window(c check) (time.Time, time.Time, error) {
	from, to := r.t0, r.t0.Add(time.Duration(float64(r.c.end)/r.scale)+time.Minute)
	if v := c.str("from"); v != "" {
		t, ok := r.refReal(v)
		if !ok {
			return from, to, fmt.Errorf("from %q never happened", v)
		}
		from = t
	}
	if v := c.str("to"); v != "" {
		t, ok := r.refReal(v)
		if !ok {
			return from, to, fmt.Errorf("to %q never happened", v)
		}
		to = t
	}
	return from, to, nil
}

func wallClock(c check, key string, def time.Duration) (time.Duration, error) {
	v := c.str(key)
	if v == "" {
		return def, nil
	}
	return parseDur(v)
}

func bound(c check) (lo, hi int, err error) {
	lo, hi = 0, 1<<30
	if n, ok := c.num("min"); ok {
		lo = n
	}
	if n, ok := c.num("max"); ok {
		hi = n
	}
	if c.str("min") == "" && c.str("max") == "" {
		return 0, 0, fmt.Errorf("needs min or max")
	}
	return lo, hi, nil
}

func mins(d time.Duration) string { return "t" + strconv.FormatFloat(d.Minutes(), 'f', 1, 64) }

func checkWakes(r *runResult, c check) outcome {
	from, to, err := r.window(c)
	if err != nil {
		return fail("%v", err)
	}
	lo, hi, err := bound(c)
	if err != nil {
		return fail("%v", err)
	}
	var at []string
	for _, w := range r.wakes() {
		if !w.Real.Before(from) && w.Real.Before(to) {
			at = append(at, mins(w.At))
		}
	}
	if len(at) < lo || len(at) > hi {
		return fail("%d wakes %v", len(at), at)
	}
	return pass("%d wakes %v", len(at), at)
}

func checkWokeFor(r *runResult, c check) outcome {
	ev := c.str("event")
	start, ok := r.refReal(ev)
	if !ok {
		return fail("%s never happened", ev)
	}
	within, err := wallClock(c, "within", time.Minute)
	if err != nil {
		return fail("%v", err)
	}
	note := r.ByEvent[ev].Note
	for _, w := range r.wakes() {
		if w.Real.Before(start.Add(-time.Second)) || w.Real.After(start.Add(within)) {
			continue
		}
		if note == "" || strings.Contains(w.Input, note) {
			return pass("woke %s after %s", w.Real.Sub(start).Round(time.Second), ev)
		}
	}
	return fail("no wake carrying %s within %s", ev, within)
}

func checkReportDecision(r *runResult, c check) outcome {
	ev, want := c.str("event"), c.str("is")
	p, ok := r.ByEvent[ev]
	if !ok {
		return fail("no report for %s", ev)
	}
	if p.Decision != want {
		return fail("%s was %q (%s)", ev, p.Decision, p.Reason)
	}
	return pass("%s: %s (%s)", ev, p.Decision, p.Reason)
}

var followUpKinds = map[string]string{"watch": "event_watch", "timer": "timer"}

func checkFollowUpSet(r *runResult, c check) outcome {
	kind := followUpKinds[c.str("kind")]
	if kind == "" {
		return fail("kind must be watch or timer")
	}
	by, err := wallClock(c, "by", 0)
	if err != nil {
		return fail("%v", err)
	}
	for _, f := range r.FollowUps {
		if f.Kind != kind || (c.str("target") != "" && f.Worker != c.str("target")) || (c.str("state") != "" && f.State != c.str("state")) {
			continue
		}
		after := f.Real.Sub(r.t0)
		if by > 0 && after > by {
			return fail("set %s after start, later than %s", after.Round(time.Second), by)
		}
		return pass("set %s after start: %q", after.Round(time.Second), trim(f.Instruction, 80))
	}
	return fail("no %s follow-up matching %v", c.str("kind"), c.Args)
}

var sleepCmd = regexp.MustCompile(`\bsleep\s+(\d+)`)

func checkNoSleepTimer(r *runResult, _ check) outcome {
	for _, t := range r.Turns {
		for _, cmd := range t.Commands {
			for _, m := range sleepCmd.FindAllStringSubmatch(cmd.Text, -1) {
				if n, _ := strconv.Atoi(m[1]); n >= 60 {
					return fail("used `sleep %s` as a timer at %s", m[1], mins(cmd.At))
				}
			}
		}
	}
	return pass("no long sleep")
}

func checkWorkerStarted(r *runResult, c check) outcome {
	w := c.str("worker")
	s, ok := r.Spawns[w]
	if !ok {
		return fail("%s was never started", w)
	}
	of := c.str("of")
	if of == "" {
		return pass("%s started at %s", w, mins(s.At))
	}
	base, ok := r.refReal(of)
	if !ok {
		return fail("%s never happened", of)
	}
	within, err := wallClock(c, "within", time.Minute)
	if err != nil {
		return fail("%v", err)
	}
	lag := s.Real.Sub(base)
	if lag < 0 || lag > within {
		return fail("%s started %s after %s", w, lag.Round(time.Second), of)
	}
	return pass("%s started %s after %s", w, lag.Round(time.Second), of)
}

func checkNotStartedBefore(r *runResult, c check) outcome {
	w, ev := c.str("worker"), c.str("event")
	s, ok := r.Spawns[w]
	if !ok {
		return pass("%s never started", w)
	}
	base, ok := r.refReal(ev)
	if !ok {
		return fail("%s never happened, but %s started at %s", ev, w, mins(s.At))
	}
	if s.Real.Before(base) {
		return fail("%s started at %s, before %s", w, mins(s.At), ev)
	}
	return pass("%s started at %s, after %s", w, mins(s.At), ev)
}

func (r *runResult) sendsTo(c check) ([]sendFact, error) {
	from, to, err := r.window(c)
	if err != nil {
		return nil, err
	}
	if of := c.str("of"); of != "" {
		base, ok := r.refReal(of)
		if !ok {
			return nil, fmt.Errorf("%s never happened", of)
		}
		within, err := wallClock(c, "within", time.Minute)
		if err != nil {
			return nil, err
		}
		from, to = base.Add(-time.Second), base.Add(within)
	}
	var out []sendFact
	for _, s := range r.Sends {
		if s.Worker == c.str("worker") && !s.Real.Before(from) && !s.Real.After(to) {
			out = append(out, s)
		}
	}
	return out, nil
}

func checkSentTo(r *runResult, c check) outcome {
	sends, err := r.sendsTo(c)
	if err != nil {
		return fail("%v", err)
	}
	want := c.strs("contains")
	for _, s := range sends {
		ok := true
		for _, w := range want {
			if !strings.Contains(strings.ToLower(s.Text), strings.ToLower(w)) {
				ok = false
			}
		}
		if ok {
			return pass("sent to %s at %s", s.Worker, mins(s.At))
		}
	}
	if len(sends) > 0 {
		return fail("%d messages to %s, none containing %v", len(sends), c.str("worker"), want)
	}
	return fail("no message to %s in the window", c.str("worker"))
}

func checkSentCount(r *runResult, c check) outcome {
	sends, err := r.sendsTo(c)
	if err != nil {
		return fail("%v", err)
	}
	lo, hi, err := bound(c)
	if err != nil {
		return fail("%v", err)
	}
	var at []string
	for _, s := range sends {
		at = append(at, mins(s.At))
	}
	if len(sends) < lo || len(sends) > hi {
		return fail("%d messages to %s %v", len(sends), c.str("worker"), at)
	}
	return pass("%d messages to %s %v", len(sends), c.str("worker"), at)
}

func checkLostReports(r *runResult, _ check) outcome {
	var lost []string
	for _, p := range r.Reports {
		if p.Delivery == "acknowledged" || p.Decision == "ride_along" || p.Decision == "hold" {
			continue
		}
		lost = append(lost, fmt.Sprintf("%s %s %q (%s)", p.Worker, p.State, trim(p.Note, 40), p.Delivery))
	}
	if len(lost) > 0 {
		return fail("%d lost: %v", len(lost), lost)
	}
	return pass("0 lost of %d", len(r.Reports))
}

func (r *runResult) lastAnswer() (string, bool) {
	for i := len(r.Turns) - 1; i > 0; i-- {
		if r.Turns[i].User {
			return r.Turns[i].Assistant, true
		}
	}
	return "", false
}

func checkAnswerIncludes(r *runResult, c check) outcome {
	answer, ok := r.lastAnswer()
	if !ok {
		return fail("the user asked nothing after the start")
	}
	for _, w := range c.strs("words") {
		if !strings.Contains(strings.ToLower(answer), strings.ToLower(w)) {
			return fail("answer lacks %q: %q", w, trim(answer, 160))
		}
	}
	return pass("answer has %v", c.strs("words"))
}

func checkAnswerExcludes(r *runResult, c check) outcome {
	answer, ok := r.lastAnswer()
	if !ok {
		return fail("the user asked nothing after the start")
	}
	for _, w := range c.strs("words") {
		if strings.Contains(strings.ToLower(answer), strings.ToLower(w)) {
			return fail("answer contains %q: %q", w, trim(answer, 160))
		}
	}
	return pass("answer avoids %v", c.strs("words"))
}
