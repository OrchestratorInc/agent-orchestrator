package access

import (
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"testing"
)

func TestRequestSplitsInputIntoPathQueryAndBody(t *testing.T) {
	send := ActionCall{
		ID: "session.send", Method: http.MethodPost, Path: "/api/v1/sessions/{sessionId}/send", HasBody: true,
		Parameters: []map[string]any{{"name": "sessionId", "in": "path"}, {"name": "wait", "in": "query"}, {"name": "tag", "in": "query"}},
	}
	path, body, err := send.Request(map[string]any{
		"sessionId": "api 3", "wait": true, "tag": []any{"a", json.Number("2")}, "message": "Run the tests",
	})
	if err != nil {
		t.Fatal(err)
	}
	if path != "/api/v1/sessions/api%203/send?tag=a&tag=2&wait=true" {
		t.Errorf("path = %s", path)
	}
	if !reflect.DeepEqual(body, map[string]any{"message": "Run the tests"}) {
		t.Errorf("body = %#v", body)
	}
}

func TestRequestRefusesInputThatDoesNotFit(t *testing.T) {
	list := ActionCall{ID: "session.list", Method: http.MethodGet, Path: "/api/v1/sessions", Parameters: []map[string]any{{"name": "project", "in": "query"}}}
	get := ActionCall{ID: "session.get", Method: http.MethodGet, Path: "/api/v1/sessions/{sessionId}", Parameters: []map[string]any{{"name": "sessionId", "in": "path"}}}
	stop := ActionCall{ID: "session.kill", Method: http.MethodPost, Path: "/api/v1/sessions/{sessionId}/kill", Parameters: []map[string]any{{"name": "sessionId", "in": "path"}}}
	for _, tc := range []struct {
		name  string
		call  ActionCall
		input map[string]any
		want  InputError
	}{
		{"a key the action does not take", list, map[string]any{"project": "api", "colour": "red", "age": json.Number("3")}, InputError{Action: "session.list", Unknown: []string{"age", "colour"}}},
		{"a body for an action without one", stop, map[string]any{"sessionId": "api-3", "force": true}, InputError{Action: "session.kill", Unknown: []string{"force"}}},
		{"a missing path parameter", get, map[string]any{}, InputError{Action: "session.get", Missing: "sessionId"}},
		{"a query value that is an object", list, map[string]any{"project": map[string]any{"id": "api"}}, InputError{Action: "session.list", NotScalar: "project"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := tc.call.Request(tc.input)
			var got *InputError
			if !errors.As(err, &got) || !reflect.DeepEqual(*got, tc.want) {
				t.Fatalf("err = %v, want %+v", err, tc.want)
			}
		})
	}
	if path, body, err := stop.Request(map[string]any{"sessionId": "api-3"}); err != nil || path != "/api/v1/sessions/api-3/kill" || body == nil {
		t.Fatalf("an action without a body: path = %s, body = %#v, err = %v", path, body, err)
	}
}
