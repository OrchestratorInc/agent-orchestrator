package agyacp

import (
	"testing"
)

func TestTrailingNoticeFailure(t *testing.T) {
	const network = "There was a network issue connecting to the server, please try again."
	const executor = `agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": Bad Gateway`
	for _, tc := range []struct {
		name    string
		message string
		want    string // the failure's text, "" for none
	}{
		{"network notice alone", "\n⚠ " + network + "\n", network},
		{"network notice after a partial reply", "Let me check the tests.\n⚠ " + network + "\n", network},
		// Streamed live by agy 1.5.25 when the model API answered 502.
		{"executor error", "\n⚠ " + executor + "\n", executor},
		{"normal reply", "All tests pass.", ""},
		{"empty", "", ""},
		{"quoted in a sentence", "agy said \"⚠ " + network + "\" earlier.", ""},
		{"quoted on a line with other text", "Last time: ⚠ " + network, ""},
		{"notice followed by more text", "⚠ " + network + "\nI retried and it worked.", ""},
		{"other warning line", "Done.\n⚠ Tests were skipped.", ""},
		{"notice without the mark", network, ""},
		{"empty executor error", "\n⚠ agent executor error: \n", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := trailingNoticeFailure(tc.message)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("failure = %q, want none", err)
				}
				return
			}
			if err == nil || err.Error() != tc.want {
				t.Fatalf("failure = %v, want %q", err, tc.want)
			}
		})
	}
}

func TestBuildConfigFailsTurnsEndingOnANotice(t *testing.T) {
	cfg := buildConfig(nil, resolver{}, nil)
	if cfg.FinalMessageFailure == nil {
		t.Fatal("FinalMessageFailure not set")
	}
	if cfg.FinalMessageFailure("\n⚠ There was a network issue connecting to the server, please try again.\n") == nil {
		t.Fatal("network notice did not fail the turn")
	}
}
