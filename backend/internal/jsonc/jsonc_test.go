package jsonc

import (
	"errors"
	"testing"
)

func TestUnmarshalObjectAcceptsCommentsAndTrailingCommas(t *testing.T) {
	raw := []byte(`{
		// line comment
		"url": "http://example.test//v1", /* block
		comment */ "glob": "src/**/*.go",
		"list": [1, 2,],
		"nested": {"a": "b",},
	}`)
	var got struct {
		URL    string            `json:"url"`
		Glob   string            `json:"glob"`
		List   []int             `json:"list"`
		Nested map[string]string `json:"nested"`
	}
	if err := UnmarshalObject(raw, &got); err != nil {
		t.Fatalf("UnmarshalObject: %v", err)
	}
	if got.URL != "http://example.test//v1" || got.Glob != "src/**/*.go" || len(got.List) != 2 || got.Nested["a"] != "b" {
		t.Fatalf("decoded %#v", got)
	}
}

func TestUnmarshalObjectEndsLineCommentsAtABareCarriageReturn(t *testing.T) {
	var got map[string]string
	if err := UnmarshalObject([]byte("{ // classic Mac line ending\r\"a\": \"b\" }"), &got); err != nil || got["a"] != "b" {
		t.Fatalf("UnmarshalObject = %#v, %v", got, err)
	}
}

func TestUnmarshalObjectRejectsMalformedInput(t *testing.T) {
	for _, test := range []struct {
		name, raw string
		want      error
	}{
		{name: "unterminated block comment", raw: `{"a": 1} /* cut`},
		{name: "unclosed object", raw: `{"a": 1`},
		{name: "comma with no value", raw: `{"a": [,]}`},
		{name: "doubled comma", raw: `{"a": 1,,}`},
		{name: "comment joins no tokens", raw: `{"a": 1/**/2}`},
		{name: "array", raw: `[1]`, want: ErrNotObject},
		{name: "null", raw: `null`, want: ErrNotObject},
		{name: "only a comment", raw: `// nothing`, want: ErrNotObject},
	} {
		t.Run(test.name, func(t *testing.T) {
			var v map[string]any
			err := UnmarshalObject([]byte(test.raw), &v)
			if err == nil || test.want != nil && !errors.Is(err, test.want) {
				t.Fatalf("UnmarshalObject(%q) error = %v, want %v", test.raw, err, test.want)
			}
		})
	}
}
