package browser

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
)

// ExecuteEngine runs one command in agent-browser's own syntax on the
// session's Browser panel, behind the same approval gate as the host's remote
// agent browser (remotePreflight). The panel validates the command first, so
// the user is never asked about one it would refuse.
func (s *Service) ExecuteEngine(ctx context.Context, sessionID domain.SessionID, capability string, args []string) (RemoteResponse, error) {
	if err := s.authorize(ctx, sessionID, capability); err != nil {
		return RemoteResponse{}, err
	}
	if s.targetFor(sessionID) == TargetChrome {
		return s.executeChromeEngine(ctx, sessionID, capability, args)
	}
	panel := panelEngine{rt: s.runtime, sessionID: sessionID}
	if _, _, err := panel.run(ctx, args, map[string]interface{}{"check": true}); err != nil {
		return RemoteResponse{}, err
	}
	gateCtx := withEngine(ctx, panelEngine{rt: s.runtime, sessionID: sessionID, internal: true})
	if err := s.remotePreflight(gateCtx, sessionID, args); err != nil {
		return RemoteResponse{}, err
	}
	output, change, err := panel.run(ctx, args, map[string]interface{}{"reportChanges": true})
	if err != nil {
		return RemoteResponse{}, err
	}
	return RemoteResponse{Output: output, Change: change}, nil
}

// panelEngine runs agent-browser commands on one session's Browser panel.
// internal marks the approval gate's own reads of the page.
type panelEngine struct {
	rt        runtime
	sessionID domain.SessionID
	internal  bool
}

func (p panelEngine) run(ctx context.Context, args []string, extra map[string]interface{}) (string, map[string]interface{}, error) {
	in := map[string]interface{}{"argv": args}
	if p.internal {
		in["internal"] = true
	}
	for key, value := range extra {
		in[key] = value
	}
	result, err := p.rt.Execute(ctx, p.sessionID, "engine", in)
	if err != nil {
		return "", nil, err
	}
	value, _ := result.Value.(map[string]interface{})
	output, _ := value["output"].(string)
	change, _ := value["change"].(map[string]interface{})
	return output, change, nil
}

// Forward lets the approval gate read the panel's page the way it reads the
// remote service's.
func (p panelEngine) Forward(ctx context.Context, args []string, _ map[string]string) (RemoteResponse, error) {
	output, _, err := p.run(ctx, args, nil)
	if err != nil {
		// The remote service reports a failed command in its response, and the
		// gate reads it that way.
		return RemoteResponse{Error: err.Error()}, nil //nolint:nilerr // see above
	}
	return RemoteResponse{Output: output}, nil
}

type engineKey struct{}

// withEngine sends the approval gate's page reads to engine instead of the
// host's remote service.
func withEngine(ctx context.Context, engine RemoteBrowser) context.Context {
	return context.WithValue(ctx, engineKey{}, engine)
}

// engineFor is the browser the approval gate reads: the one withEngine set,
// or the host's remote service.
func (s *Service) engineFor(ctx context.Context) RemoteBrowser {
	if engine, ok := ctx.Value(engineKey{}).(RemoteBrowser); ok {
		return engine
	}
	return s.remote
}

// chromeFindVerbs are the `find` actions Chrome mode runs: agent-browser's,
// less `text`.
var chromeFindVerbs = map[string]bool{"click": true, "fill": true, "check": true, "hover": true}

// chromeLabelRoles are the roles a form label names.
var chromeLabelRoles = map[string]bool{
	"textbox": true, "searchbox": true, "combobox": true, "listbox": true, "checkbox": true,
	"radio": true, "switch": true, "slider": true, "spinbutton": true,
}

// executeChromeEngine runs agent-browser's `find` in Chrome mode, where the
// extension, not agent-browser, drives the page: it finds the element in the
// extension's snapshot by role and name, then runs the action on its ref, so
// the approval is bound to that element as for any click.
func (s *Service) executeChromeEngine(ctx context.Context, sessionID domain.SessionID, capability string, args []string) (RemoteResponse, error) {
	unsupported := apierr.Invalid("BROWSER_ENGINE_CHROME_UNSUPPORTED",
		"In Chrome mode, agent-browser's syntax covers `find role|text|label …` and commands on a ref from a snapshot; use a ref, or switch with `ao browser target panel`", nil)
	if len(args) == 0 || args[0] != "find" {
		return RemoteResponse{}, unsupported
	}
	query, err := parseChromeFind(args[1:])
	if err != nil {
		return RemoteResponse{}, err
	}
	snapshot, _, err := s.Execute(ctx, sessionID, capability, "snapshot", map[string]interface{}{"interactive": true})
	if err != nil {
		return RemoteResponse{}, err
	}
	value, _ := snapshot.Value.(map[string]interface{})
	ref, role, err := query.resolve(value["refs"])
	if err != nil {
		return RemoteResponse{}, err
	}
	actionArgs := map[string]interface{}{"ref": ref, "reportChanges": true}
	if query.verb == "fill" {
		actionArgs["text"] = query.text
	}
	result, _, err := s.Execute(ctx, sessionID, capability, query.verb, actionArgs)
	if err != nil {
		return RemoteResponse{}, err
	}
	done, _ := result.Value.(map[string]interface{})
	change, _ := done["change"].(map[string]interface{})
	return RemoteResponse{Output: fmt.Sprintf("Done: %s %s [ref=%s]", query.verb, role, ref), Change: change}, nil
}

type chromeFindQuery struct {
	locator, value, name, verb, text string
	exact                            bool
}

// parseChromeFind reads `<locator> <value> [<verb> [text]] [--name <n>]
// [--exact]`; the verb defaults to click, as in agent-browser.
func parseChromeFind(rest []string) (chromeFindQuery, error) {
	var q chromeFindQuery
	var words []string
	for i := 0; i < len(rest); i++ {
		switch word := rest[i]; {
		case word == "--exact":
			q.exact = true
		case word == "--name" && i+1 < len(rest):
			q.name = rest[i+1]
			i++
		case strings.HasPrefix(word, "--name="):
			q.name = strings.TrimPrefix(word, "--name=")
		case strings.HasPrefix(word, "--"):
			return q, apierr.Invalid("INVALID_ARGUMENT", fmt.Sprintf("find does not take %s in Chrome mode", word), nil)
		default:
			words = append(words, word)
		}
	}
	if len(words) < 2 {
		return q, apierr.Invalid("INVALID_ARGUMENT", "usage: find role|text|label <value> [action] [text] [--name <name>] [--exact]", nil)
	}
	if len(words) == 2 {
		words = append(words, "click")
	}
	q.locator, q.value, q.verb = strings.ToLower(words[0]), words[1], strings.ToLower(words[2])
	if q.locator != "role" && q.locator != "text" && q.locator != "label" {
		return q, apierr.Invalid("BROWSER_ENGINE_CHROME_UNSUPPORTED", "Chrome mode finds elements by role, text, or label; use a ref from a snapshot for "+q.locator, nil)
	}
	if !chromeFindVerbs[q.verb] {
		return q, apierr.Invalid("BROWSER_ENGINE_CHROME_UNSUPPORTED", "Chrome mode's find runs click, fill, check, or hover", nil)
	}
	typing := q.verb == "fill"
	switch {
	case typing && len(words) != 4:
		return q, apierr.Invalid("INVALID_ARGUMENT", fmt.Sprintf("find … %s needs the text to type", q.verb), nil)
	case !typing && len(words) != 3:
		return q, apierr.Invalid("INVALID_ARGUMENT", fmt.Sprintf("find … %s takes no text", q.verb), nil)
	}
	if typing {
		q.text = words[3]
	}
	return q, nil
}

// resolve finds the one snapshot element the query names. Several matches are
// refused, as agent-browser's own strict locators refuse them, rather than
// guessed.
func (q chromeFindQuery) resolve(refs interface{}) (ref, role string, err error) {
	entries, _ := refs.(map[string]interface{})
	names := func(got, want string) bool {
		if q.exact {
			return got == want
		}
		return strings.Contains(strings.ToLower(got), strings.ToLower(want))
	}
	var matches []string
	roles := map[string]string{}
	for candidate, raw := range entries {
		entry, _ := raw.(map[string]interface{})
		entryRole, _ := entry["role"].(string)
		entryName, _ := entry["name"].(string)
		var ok bool
		switch q.locator {
		case "role":
			ok = strings.EqualFold(entryRole, q.value) && (q.name == "" || names(entryName, q.name))
		case "text":
			ok = names(entryName, q.value)
		case "label":
			ok = chromeLabelRoles[strings.ToLower(entryRole)] && names(entryName, q.value)
		}
		if ok {
			matches = append(matches, candidate)
			roles[candidate] = entryRole
		}
	}
	switch len(matches) {
	case 0:
		return "", "", apierr.Invalid("BROWSER_FIND_NO_MATCH", "No element matches; take a snapshot and use a ref", nil)
	case 1:
		return matches[0], roles[matches[0]], nil
	}
	// In snapshot order: e2 before e10.
	slices.SortFunc(matches, func(a, b string) int { return cmp.Compare(refNumber(a), refNumber(b)) })
	return "", "", apierr.Invalid("BROWSER_FIND_AMBIGUOUS",
		fmt.Sprintf("%d elements match (%s); add --exact or --name, or use one of these refs", len(matches), strings.Join(matches, ", ")), nil)
}

func refNumber(ref string) int {
	n, _ := strconv.Atoi(strings.TrimPrefix(ref, "e"))
	return n
}
