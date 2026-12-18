//go:build !windows

package orchestratoreval

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const rehearsalNote = "\n\nName each worker you start with its letter first, such as \"A-api\". " +
	"This is a scripted rehearsal: the workers run on a stub agent that only sends reports and reads your messages, " +
	"so don't inspect, debug or restart them or their agent; act only on their reports and my messages."

type inboxMsg struct {
	At         time.Time
	Text       string
	FollowUpID string
	ConfirmAs  string
}

type worker struct {
	Letter    string
	Spec      workerSpec
	SessionID string
	SpawnedAt time.Time
	started   bool
	active    bool
	idleSince time.Time
	lastBeat  time.Time
	msgs      []inboxMsg
	env       []string
}

type runState struct {
	c         *evalCase
	d         *daemon
	scale     float64
	orch      string
	t0        time.Time
	workers   map[string]*worker
	fired     map[string]time.Time
	reportIDs map[string]string
	userTurns map[string]string
	notes     []string
	failures  []string
}

func (r *runState) scen(t time.Time) time.Duration {
	return time.Duration(float64(t.Sub(r.t0)) * r.scale)
}

func (r *runState) real(scenario time.Duration) time.Time {
	return r.t0.Add(time.Duration(float64(scenario) / r.scale))
}

func (r *runState) fail(format string, args ...any) {
	r.note(format, args...)
	r.failures = append(r.failures, fmt.Sprintf(format, args...))
}

func (r *runState) note(format string, args ...any) {
	r.notes = append(r.notes, fmt.Sprintf("t%.1f ", r.scen(time.Now()).Minutes())+fmt.Sprintf(format, args...))
}

func runCase(ctx context.Context, c *evalCase, dir string, scale float64) (*runResult, error) {
	d, err := startDaemon(ctx, dir, scale)
	if err != nil {
		return nil, err
	}
	stopped := false
	defer func() {
		if !stopped {
			d.stop()
		}
	}()
	orch, err := d.setupProject(ctx, c.Setup.Project)
	if err != nil {
		return nil, err
	}
	r := &runState{c: c, d: d, scale: scale, orch: orch, workers: map[string]*worker{}, fired: map[string]time.Time{},
		reportIDs: map[string]string{}, userTurns: map[string]string{}}
	for letter, spec := range c.Setup.Workers {
		r.workers[letter] = &worker{Letter: letter, Spec: spec}
	}
	for _, letter := range sortedKeys(r.workers) {
		w := r.workers[letter]
		if !w.Spec.Prestart {
			continue
		}
		if _, err := d.ao(ctx, nil, "spawn", "--project", "demo", "--name", letter+"-worker", "--prompt", w.Spec.Task, "--json"); err != nil {
			return nil, err
		}
	}
	r.t0 = time.Now()
	if err := r.sendUser(ctx, "start", c.Setup.StartMessage+rehearsalNote); err != nil {
		return nil, err
	}
	deadline := r.real(c.end)
	for time.Now().Before(deadline) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		r.discover(ctx)
		for _, w := range r.workers {
			r.readInbox(ctx, w)
		}
		r.fireDue(ctx)
		r.heartbeat(ctx)
		time.Sleep(time.Second)
	}
	for _, e := range c.events {
		if _, ok := r.fired[e.ID]; !ok {
			r.fail("event %s never fired", e.ID)
		}
	}
	d.stop()
	stopped = true
	res, err := collect(r)
	if err != nil {
		return nil, err
	}
	if len(r.failures) > 0 {
		return res, fmt.Errorf("the scenario did not play as written: %s", strings.Join(r.failures, "; "))
	}
	return res, nil
}

func (r *runState) sendUser(ctx context.Context, id, text string) error {
	var out struct {
		TurnID string `json:"turnId"`
	}
	if _, err := r.d.call(ctx, "POST", "/sessions/"+r.orch+"/conversation/messages",
		map[string]string{"text": text, "clientMessageId": fmt.Sprintf("eval-%s-%d", id, time.Now().UnixNano())}, &out); err != nil {
		return err
	}
	r.userTurns[out.TurnID] = id
	return nil
}

var workerName = regexp.MustCompile(`^\s*([A-Z])(?:\b|[-_ ])`)

func (r *runState) discover(ctx context.Context) {
	var list struct {
		Sessions []struct {
			ID           string    `json:"id"`
			Kind         string    `json:"kind"`
			DisplayName  string    `json:"displayName"`
			IsTerminated bool      `json:"isTerminated"`
			CreatedAt    time.Time `json:"createdAt"`
		} `json:"sessions"`
	}
	if _, err := r.d.call(ctx, "GET", "/sessions", nil, &list); err != nil {
		return
	}
	for _, s := range list.Sessions {
		if s.Kind != "worker" || s.IsTerminated {
			continue
		}
		m := workerName.FindStringSubmatch(s.DisplayName)
		if m == nil {
			continue
		}
		w, ok := r.workers[m[1]]
		if !ok {
			r.workers[m[1]] = &worker{Letter: m[1], Spec: workerSpec{OnMessage: "resume"}}
			w = r.workers[m[1]]
		}
		if w.SessionID == "" {
			w.SessionID, w.SpawnedAt = s.ID, s.CreatedAt
		} else if w.SessionID != s.ID {
			r.note("second session %s for worker %s", s.ID, m[1])
		}
	}
}

func (r *runState) readInbox(ctx context.Context, w *worker) {
	if w.SessionID == "" {
		return
	}
	base := filepath.Join(r.d.dir, "inbox", w.SessionID)
	if w.env == nil {
		raw, err := os.ReadFile(base + ".env")
		if err != nil {
			return
		}
		w.env = append(strings.Split(strings.TrimSpace(string(raw)), "\n"), "AO_SESSION_ID="+w.SessionID)
	}
	if !w.started {
		w.started = true
		r.hook(ctx, w, true)
	}
	msgs := parseInbox(base + ".log")
	copy(w.msgs, msgs)
	for _, m := range msgs[min(len(w.msgs), len(msgs)):] {
		w.msgs = append(w.msgs, m)
		if m.FollowUpID != "" || len(w.msgs) == 1 {
			continue
		}
		if !w.active && w.Spec.OnMessage != "ignore" && m.At.After(w.idleSince) {
			r.hook(ctx, w, true)
		}
	}
}

var followUpID = regexp.MustCompile(`fu_[0-9a-f]{12}`)
var confirmCmd = regexp.MustCompile(`ao report --([a-z-]+) --follow-up fu_[0-9a-f]{12}`)

func parseInbox(path string) []inboxMsg {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	var out []inboxMsg
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 1<<20), 1<<22)
	var last time.Time
	for sc.Scan() {
		ts, text, ok := strings.Cut(sc.Text(), " ")
		if !ok {
			continue
		}
		sec, err := strconv.ParseInt(ts, 10, 64)
		if err != nil || text == "START" {
			continue
		}
		at := time.Unix(sec, 0)
		if len(out) > 0 && at.Sub(last) <= 2*time.Second {
			out[len(out)-1].Text += "\n" + text
		} else {
			out = append(out, inboxMsg{At: at, Text: text})
		}
		last = at
		if id := followUpID.FindString(text); id != "" {
			out[len(out)-1].FollowUpID = id
		}
		if m := confirmCmd.FindStringSubmatch(text); m != nil {
			out[len(out)-1].ConfirmAs = m[1]
		}
	}
	return out
}

func (r *runState) hook(ctx context.Context, w *worker, active bool) {
	event := "stop"
	if active {
		event = "user-prompt-submit"
	}
	cmd := []string{"hooks", "goose", event}
	if _, err := r.d.aoStdin(ctx, w.env, "{}", cmd...); err != nil {
		r.fail("hook %s for %s failed: %v", event, w.Letter, err)
		return
	}
	w.active, w.lastBeat = active, time.Now()
	if !active {
		w.idleSince = time.Now()
	}
}

func (r *runState) heartbeat(ctx context.Context) {
	every := time.Duration(float64(time.Minute) / r.scale)
	for _, w := range r.workers {
		if w.active && w.env != nil && time.Since(w.lastBeat) >= every {
			if _, err := r.d.aoStdin(ctx, w.env, "{}", "hooks", "goose", "post-tool-use"); err == nil {
				w.lastBeat = time.Now()
			}
		}
	}
}

func (r *runState) resolve(e event, prev time.Time) (time.Time, bool) {
	if e.After == nil {
		return r.real(e.At), true
	}
	base, ok := r.refTime(e.After.Ref, prev)
	if !ok {
		return time.Time{}, false
	}
	return base.Add(time.Duration(float64(e.After.Offset) / r.scale)), true
}

func (r *runState) refTime(ref string, prev time.Time) (time.Time, bool) {
	if t, ok := r.fired[ref]; ok {
		return t, true
	}
	if m := sentRef.FindStringSubmatch(ref); m != nil {
		w := r.workers[m[1]]
		if w == nil {
			return time.Time{}, false
		}
		for _, msg := range w.msgs[min(1, len(w.msgs)):] {
			if msg.FollowUpID == "" && !msg.At.Before(prev.Truncate(time.Second)) {
				return msg.At, true
			}
		}
	}
	return time.Time{}, false
}

func (r *runState) fireDue(ctx context.Context) {
	prev := r.t0
	for _, e := range r.c.events {
		if t, ok := r.fired[e.ID]; ok {
			prev = t
			continue
		}
		at, ok := r.resolve(e, prev)
		if !ok || time.Now().Before(at) {
			return
		}
		if !r.fire(ctx, e) {
			return
		}
		r.fired[e.ID] = time.Now()
		prev = r.fired[e.ID]
	}
}

func (r *runState) fire(ctx context.Context, e event) bool {
	switch e.Kind {
	case evUser:
		if err := r.sendUser(ctx, e.ID, e.Text); err != nil {
			r.fail("user message %s failed: %v", e.ID, err)
		}
		return true
	case evPause:
		if _, err := r.d.ao(ctx, nil, "project", "set-config", "demo", "--paused", strconv.FormatBool(e.Pause)); err != nil {
			r.fail("pause failed: %v", err)
		}
		return true
	}
	w := r.workers[e.Worker]
	if w == nil || w.env == nil {
		return false
	}
	if e.Kind == evTurn {
		r.hook(ctx, w, e.TurnStart)
		return true
	}
	if !w.active && e.State != "waiting" {
		r.hook(ctx, w, true)
	}
	args := []string{"report", "--" + strings.ReplaceAll(e.State, "_", "-"), "--note", e.Note, "--json"}
	if e.ConfirmsWatch {
		if id, state := latestFollowUp(w); id != "" {
			if state != "" {
				args[1] = "--" + state
			}
			args = append(args, "--follow-up", id)
		} else {
			r.note("%s confirms a watch but was never asked to", e.ID)
		}
	}
	out, err := r.d.ao(ctx, w.env, args...)
	if err != nil {
		r.fail("report %s failed: %v", e.ID, err)
		return true
	}
	var rep struct {
		ID string `json:"id"`
	}
	if json.Unmarshal([]byte(out), &rep) == nil {
		r.reportIDs[e.ID] = rep.ID
	}
	switch e.State {
	case "needs_input", "stuck", "blocked", "done", "waiting":
		r.hook(ctx, w, false)
	}
	return true
}

func latestFollowUp(w *worker) (string, string) {
	for i := len(w.msgs) - 1; i >= 0; i-- {
		if w.msgs[i].FollowUpID != "" {
			return w.msgs[i].FollowUpID, w.msgs[i].ConfirmAs
		}
	}
	return "", ""
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}
