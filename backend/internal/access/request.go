package access

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// ActionCall is what a caller needs from one catalog action to build its request.
type ActionCall struct {
	ID         string
	Method     string
	Path       string
	Parameters []map[string]any
	HasBody    bool
}

// InputError says how a caller's input does not fit an action. One field is set.
type InputError struct {
	Action string
	// Missing is a path parameter the input does not give.
	Missing string
	// NotScalar is a query parameter whose value is not a string, a number or a boolean.
	NotScalar string
	// Unknown lists keys the action does not take.
	Unknown []string
}

func (e *InputError) Error() string {
	switch {
	case e.Missing != "":
		return fmt.Sprintf("%s needs %q in its input", e.Action, e.Missing)
	case e.NotScalar != "":
		return fmt.Sprintf("%s: %q must be a string, a number or a boolean", e.Action, e.NotScalar)
	}
	return fmt.Sprintf("%s takes no %s", e.Action, strings.Join(e.Unknown, ", "))
}

func scalarString(value any) (string, bool) {
	switch v := value.(type) {
	case string:
		return v, true
	case bool:
		return strconv.FormatBool(v), true
	case json.Number:
		return v.String(), true
	}
	return "", false
}

// Request builds the route path, with its query, and the JSON body of one call.
// Keys of input that name a path or query parameter go there, and the rest form
// the body. It removes the keys it uses from input.
func (a ActionCall) Request(input map[string]any) (path string, body any, err error) {
	path = a.Path
	query := url.Values{}
	for _, parameter := range a.Parameters {
		name, _ := parameter["name"].(string)
		value, given := input[name]
		delete(input, name)
		switch parameter["in"] {
		case "path":
			text, ok := scalarString(value)
			if !given || !ok || text == "" {
				return "", nil, &InputError{Action: a.ID, Missing: name}
			}
			path = strings.ReplaceAll(path, "{"+name+"}", url.PathEscape(text))
		case "query":
			if !given {
				continue
			}
			values, isList := value.([]any)
			if !isList {
				values = []any{value}
			}
			for _, item := range values {
				text, ok := scalarString(item)
				if !ok {
					return "", nil, &InputError{Action: a.ID, NotScalar: name}
				}
				query.Add(name, text)
			}
		}
	}
	if strings.Contains(path, "{") {
		return "", nil, errors.Errorf("%s: the catalog path %s has a parameter the daemon did not describe", a.ID, a.Path)
	}
	if encoded := query.Encode(); encoded != "" {
		path += "?" + encoded
	}
	if a.Method == http.MethodGet || a.Method == http.MethodDelete || !a.HasBody {
		if len(input) > 0 {
			unknown := make([]string, 0, len(input))
			for name := range input {
				unknown = append(unknown, name)
			}
			sort.Strings(unknown)
			return "", nil, &InputError{Action: a.ID, Unknown: unknown}
		}
		if a.Method == http.MethodGet || a.Method == http.MethodDelete {
			return path, nil, nil
		}
	}
	return path, input, nil
}
