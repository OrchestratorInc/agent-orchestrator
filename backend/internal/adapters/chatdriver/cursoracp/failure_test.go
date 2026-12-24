package cursoracp

import (
	"testing"

	acpsdk "github.com/coder/acp-go-sdk"
)

func TestCursorChunkError(t *testing.T) {
	const (
		econnreset        = "RetriableError: [aborted] read ECONNRESET"
		pingTimeout       = "RetriableError: [unavailable] PING timed out"
		dnsNotFound       = "RetriableError: [unavailable] getaddrinfo ENOTFOUND agentn.global.api5.cursor.sh"
		resourceExhausted = "RetriableError: [resource_exhausted] Error"
		rawRetriable      = "RetriableError: WebSocket closed unexpectedly"
		permDenied        = "NonRetriableError: [permission_denied] Permission Denied"
		summarization     = "NonRetriableError: Context summarization failed"
		dataMissing       = "NonRetriableError: Conversation data missing"
		multilineProvider = "NonRetriableError: Provider Error We're having trouble connecting to the model provider.\nThis might be temporary - please try again in a moment."
	)
	for _, tc := range []struct {
		name  string
		chunk string
		want  string // expected failure text, "" for none
	}{
		{"retriable ECONNRESET", "\n\nError: " + econnreset, econnreset},
		{"retriable PING timed out", "\n\nError: " + pingTimeout, pingTimeout},
		{"retriable ENOTFOUND", "\n\nError: " + dnsNotFound, dnsNotFound},
		{"retriable resource_exhausted", "\n\nError: " + resourceExhausted, resourceExhausted},
		{"retriable with trailing newline", "\n\nError: " + resourceExhausted + "\n", resourceExhausted},
		{"retriable without bracketed code", "\n\nError: " + rawRetriable, rawRetriable},
		{"non-retriable bracketed", "\n\nError: " + permDenied, permDenied},
		{"non-retriable plain message", "\n\nError: " + summarization, summarization},
		{"non-retriable data missing", "\n\nError: " + dataMissing, dataMissing},
		{"non-retriable multiline provider error", "\n\nError: " + multilineProvider, multilineProvider},
		{"retriable multiline error", "\n\nError: " + econnreset + "\nretry details here\n", econnreset + "\nretry details here"},
		{"normal reply", "All tests pass.", ""},
		{"empty", "", ""},
		{"unindented error line without Cursor double-newline chunk prefix", "Error: " + econnreset, ""},
		{"single newline prefix only", "\nError: " + econnreset, ""},
		{"prose before error in same chunk", "The error was:\n\nError: " + econnreset, ""},
		{"quoted in a sentence", `The log ended with "Error: ` + econnreset + `" earlier.`, ""},
		{"prefixed on same line", "Example: Error: " + resourceExhausted, ""},
		{"markdown bullet", "\n\n- Error: " + econnreset, ""},
		{"markdown blockquote", "\n\n> Error: " + econnreset, ""},
		{"indented line", "\n\n  Error: " + econnreset, ""},
		{"inside code fence", "\n\n```text\nError: " + econnreset + "\n```", ""},
		{"empty retriable detail", "\n\nError: RetriableError: \n", ""},
		{"empty non-retriable detail", "\n\nError: NonRetriableError:   ", ""},
		{"generic Error chunk", "\n\nError: file not found", ""},
		{"billing notice out of scope", "\n\nUpgrade your plan to continue", ""},
		{"payment notice out of scope", "\n\nAdd a payment method to continue", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := cursorChunkError(tc.chunk)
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

func TestIsCursorWatchToolCall(t *testing.T) {
	for _, tc := range []struct {
		name string
		call acpsdk.SessionUpdateToolCall
		want bool
	}{
		{
			name: "single watched shell",
			call: acpsdk.SessionUpdateToolCall{ToolCallId: "watch-123e4567", Kind: acpsdk.ToolKindOther, Title: "Watching: wait for tests"},
			want: true,
		},
		{
			name: "multiple watched shells",
			call: acpsdk.SessionUpdateToolCall{ToolCallId: "watch-98765432", Kind: acpsdk.ToolKindOther, Title: "Watching 2 shells"},
			want: true,
		},
		{
			name: "non-watch id with matching title",
			call: acpsdk.SessionUpdateToolCall{ToolCallId: "call-1", Kind: acpsdk.ToolKindOther, Title: "Watching: wait for tests"},
			want: false,
		},
		{
			name: "watch id with non-other kind",
			call: acpsdk.SessionUpdateToolCall{ToolCallId: "watch-123", Kind: acpsdk.ToolKindExecute, Title: "Watching: wait for tests"},
			want: false,
		},
		{
			name: "watch id with unrelated title",
			call: acpsdk.SessionUpdateToolCall{ToolCallId: "watch-123", Kind: acpsdk.ToolKindOther, Title: "Run shell"},
			want: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := isCursorWatchToolCall(tc.call); got != tc.want {
				t.Fatalf("isCursorWatchToolCall = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestNativeConfigWiresFinalChunkFailure(t *testing.T) {
	cfg := nativeConfig()
	if cfg.FinalChunkFailure == nil || cfg.FinalChunkFailure.Match == nil || cfg.FinalChunkFailure.IgnoreToolCall == nil {
		t.Fatal("FinalChunkFailure not fully wired")
	}
	const want = "RetriableError: [aborted] read ECONNRESET"
	err := cfg.FinalChunkFailure.Match("\n\nError: " + want)
	if err == nil || err.Error() != want {
		t.Fatalf("FinalChunkFailure.Match = %v, want %q", err, want)
	}
	if !cfg.FinalChunkFailure.IgnoreToolCall(acpsdk.SessionUpdateToolCall{
		ToolCallId: "watch-abc", Kind: acpsdk.ToolKindOther, Title: "Watching: tests",
	}) {
		t.Fatal("FinalChunkFailure.IgnoreToolCall rejected Cursor watch tool call")
	}
}
