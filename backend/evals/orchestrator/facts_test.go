//go:build !windows

package orchestratoreval

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type turnFact struct {
	ID        string
	Real      time.Time
	At        time.Duration
	User      bool
	Input     string
	Assistant string
	Commands  []cmdFact
}

type cmdFact struct {
	Real time.Time
	At   time.Duration
	Text string
}

type sendFact struct {
	Real   time.Time
	At     time.Duration
	Worker string
	Text   string
}

type spawnFact struct {
	Real  time.Time
	At    time.Duration
	Brief string
}

type followUpFact struct {
	Kind        string
	Worker      string
	State       string
	Instruction string
	Status      string
	Real        time.Time
	At          time.Duration
	Due         time.Duration
}

type reportFact struct {
	ID       string
	Worker   string
	State    string
	Note     string
	Decision string
	Reason   string
	Delivery string
	Real     time.Time
	At       time.Duration
}

type runResult struct {
	c         *evalCase
	dir       string
	scale     float64
	t0        time.Time
	Turns     []turnFact
	Sends     []sendFact
	Spawns    map[string]spawnFact
	FollowUps []followUpFact
	Reports   []reportFact
	ByEvent   map[string]reportFact
	EventReal map[string]time.Time
	Notes     []string
}

func (r *runResult) scen(t time.Time) time.Duration {
	return time.Duration(float64(t.Sub(r.t0)) * r.scale)
}

func (r *runResult) wakes() []turnFact {
	var out []turnFact
	for _, t := range r.Turns {
		if !t.User {
			out = append(out, t)
		}
	}
	return out
}

var sendSession = regexp.MustCompile(`\bao\s+send\b[\s\S]*?--session[ =]['"]?([\w-]+)`)
var spawnCmd = regexp.MustCompile(`\bao\s+spawn\b`)

func collect(r *runState) (*runResult, error) {
	db, err := sql.Open("sqlite", "file:"+filepath.Join(r.d.dir, "data", "ao.db")+"?mode=ro&_pragma=busy_timeout(10000)")
	if err != nil {
		return nil, err
	}
	defer db.Close()
	res := &runResult{c: r.c, dir: r.d.dir, scale: r.scale, t0: r.t0, Spawns: map[string]spawnFact{},
		ByEvent: map[string]reportFact{}, EventReal: r.fired, Notes: r.notes}
	letter := map[string]string{}
	for _, w := range r.workers {
		if w.SessionID != "" {
			letter[w.SessionID] = w.Letter
		}
	}

	var convID string
	if err := db.QueryRow(`SELECT id FROM conversations WHERE session_id = ? OR current_session_id = ? ORDER BY created_at DESC LIMIT 1`, r.orch, r.orch).Scan(&convID); err != nil {
		return nil, fmt.Errorf("orchestrator conversation: %w", err)
	}
	byTurn := map[string]int{}
	err = eachRow(db, `SELECT id, requested_at, COALESCE(provider_input_text, '') FROM conversation_turns WHERE conversation_id = ? ORDER BY requested_at`, []any{convID}, func(rows *sql.Rows) error {
		var t turnFact
		var at string
		if err := rows.Scan(&t.ID, &at, &t.Input); err != nil {
			return err
		}
		t.Real = parseTime(at)
		t.At = res.scen(t.Real)
		_, t.User = r.userTurns[t.ID]
		byTurn[t.ID] = len(res.Turns)
		res.Turns = append(res.Turns, t)
		return nil
	})
	if err != nil {
		return nil, err
	}

	err = eachRow(db, `SELECT turn_id, role, COALESCE(text, '') FROM conversation_messages WHERE conversation_id = ? ORDER BY sequence`, []any{convID}, func(rows *sql.Rows) error {
		var turn, role, text string
		if err := rows.Scan(&turn, &role, &text); err != nil {
			return err
		}
		i, ok := byTurn[turn]
		if !ok {
			return nil
		}
		switch role {
		case "assistant":
			res.Turns[i].Assistant += text + "\n"
		case "user":
			if res.Turns[i].Input == "" {
				res.Turns[i].Input = text
			}
			if !res.Turns[i].User && userText(r, text) {
				res.Turns[i].User = true
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	err = eachRow(db, `SELECT turn_id, created_at, COALESCE(detail_json, ''), COALESCE(summary, ''), status FROM conversation_activities WHERE conversation_id = ? AND kind = 'command' ORDER BY sequence`, []any{convID}, func(rows *sql.Rows) error {
		var turn, at, detail, summary, status string
		if err := rows.Scan(&turn, &at, &detail, &summary, &status); err != nil {
			return err
		}
		text := summary
		var d struct {
			Command  string `json:"command"`
			ExitCode *int   `json:"exitCode"`
		}
		if json.Unmarshal([]byte(detail), &d) == nil && d.Command != "" {
			text = d.Command
		}
		c := cmdFact{Real: parseTime(at), Text: text}
		c.At = res.scen(c.Real)
		if i, ok := byTurn[turn]; ok {
			res.Turns[i].Commands = append(res.Turns[i].Commands, c)
		}
		if status != "completed" || (d.ExitCode != nil && *d.ExitCode != 0) {
			return nil
		}
		for _, m := range sendSession.FindAllStringSubmatch(text, -1) {
			if l := letter[m[1]]; l != "" {
				res.Sends = append(res.Sends, sendFact{Real: c.Real, At: c.At, Worker: l, Text: text})
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	for _, w := range r.workers {
		if w.SessionID == "" {
			continue
		}
		var created string
		if err := db.QueryRow(`SELECT created_at FROM sessions WHERE id = ?`, w.SessionID).Scan(&created); err != nil {
			continue
		}
		s := spawnFact{Real: parseTime(created)}
		s.At = res.scen(s.Real)
		if len(w.msgs) > 0 {
			s.Brief = w.msgs[0].Text
		}
		for _, t := range res.Turns {
			for _, c := range t.Commands {
				if spawnCmd.MatchString(c.Text) && strings.Contains(c.Text, w.Letter+"-") && s.Brief == "" {
					s.Brief = c.Text
				}
			}
		}
		res.Spawns[w.Letter] = s
	}

	err = eachRow(db, `SELECT kind, target_session_id, match_state, instruction, status, created_at, COALESCE(due_at, '') FROM orchestrator_follow_ups ORDER BY created_at`, nil, func(rows *sql.Rows) error {
		var f followUpFact
		var target, created, due string
		if err := rows.Scan(&f.Kind, &target, &f.State, &f.Instruction, &f.Status, &created, &due); err != nil {
			return err
		}
		f.Worker = letter[target]
		f.Real = parseTime(created)
		f.At = res.scen(f.Real)
		if due != "" {
			f.Due = res.scen(parseTime(due))
		}
		res.FollowUps = append(res.FollowUps, f)
		return nil
	})
	if err != nil {
		return nil, err
	}

	byID := map[string]reportFact{}
	err = eachRow(db, `SELECT id, session_id, state, COALESCE(note, ''), COALESCE(filter_decision, ''), COALESCE(filter_reason, ''), delivery_state, created_at FROM reports ORDER BY created_at`, nil, func(rows *sql.Rows) error {
		var p reportFact
		var sid, created string
		if err := rows.Scan(&p.ID, &sid, &p.State, &p.Note, &p.Decision, &p.Reason, &p.Delivery, &created); err != nil {
			return err
		}
		p.Worker = letter[sid]
		p.Real = parseTime(created)
		p.At = res.scen(p.Real)
		res.Reports = append(res.Reports, p)
		byID[p.ID] = p
		return nil
	})
	if err != nil {
		return nil, err
	}
	for eventID, reportID := range r.reportIDs {
		if p, ok := byID[reportID]; ok {
			res.ByEvent[eventID] = p
		}
	}
	silent := 0
	for _, p := range res.Reports {
		if p.State == "silent" {
			silent++
			id := p.Worker + ".silent"
			if silent > 1 {
				id = fmt.Sprintf("%s#%d", id, silent)
			}
			res.ByEvent[id] = p
		}
	}
	sort.Slice(res.Sends, func(i, j int) bool { return res.Sends[i].Real.Before(res.Sends[j].Real) })
	return res, nil
}

func eachRow(db *sql.DB, query string, args []any, scan func(*sql.Rows) error) error {
	rows, err := db.Query(query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		if err := scan(rows); err != nil {
			return err
		}
	}
	return rows.Err()
}

func userText(r *runState, text string) bool {
	text = strings.TrimSpace(text)
	if strings.HasPrefix(text, strings.TrimSpace(r.c.Setup.StartMessage)) {
		return true
	}
	for _, e := range r.c.events {
		if e.Kind == evUser && strings.Contains(text, e.Text) {
			return true
		}
	}
	return false
}

func parseTime(s string) time.Time {
	s = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(s), " UTC"))
	for _, layout := range []string{
		"2006-01-02 15:04:05.999999999 -0700",
		"2006-01-02 15:04:05.999999999 -0700 MST",
		time.RFC3339Nano,
		"2006-01-02 15:04:05.999999999",
		"2006-01-02T15:04:05.999999999",
	} {
		if t, err := time.Parse(layout, s); err == nil {
			return t
		}
	}
	return time.Time{}
}
