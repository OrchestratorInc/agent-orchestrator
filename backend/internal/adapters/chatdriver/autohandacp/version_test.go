package autohandacp

import (
	"strings"
	"testing"
)

func TestValidateVersionOutput(t *testing.T) {
	for _, output := range []string{"0.9.8", "0.9.14 (9516cb5f)\n", "autohand 1.0.0"} {
		if err := validateVersionOutput(output); err != nil {
			t.Fatalf("validateVersionOutput(%q) = %v, want nil", output, err)
		}
	}
	for output, want := range map[string]string{
		"0.9.7":       "older than",
		"0.8.0 (abc)": "older than",
		"autohand":    "unrecognized",
		"":            "unrecognized",
		"version 0.9": "unrecognized",
	} {
		err := validateVersionOutput(output)
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("validateVersionOutput(%q) = %v, want %q", output, err, want)
		}
	}
}
