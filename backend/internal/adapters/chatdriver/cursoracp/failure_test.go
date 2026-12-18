package cursoracp

import "testing"

func TestTrailingCursorError(t *testing.T) {
	const (
		econnreset        = "RetriableError: [aborted] read ECONNRESET"
		pingTimeout       = "RetriableError: [unavailable] PING timed out"
		dnsNotFound       = "RetriableError: [unavailable] getaddrinfo ENOTFOUND agentn.global.api5.cursor.sh"
		resourceExhausted = "RetriableError: [resource_exhausted] Error"
		rawRetriable      = "RetriableError: WebSocket closed unexpectedly"
		permDenied        = "NonRetriableError: [permission_denied] Permission Denied"
		summarization     = "NonRetriableError: Context summarization failed"
		dataMissing       = "NonRetriableError: Conversation data missing"
	)
	for _, tc := range []struct {
		name    string
		message string
		want    string // expected failure text, "" for none
	}{
		{"retriable ECONNRESET alone", "\n\nError: " + econnreset, econnreset},
		{"retriable PING timed out alone", "\n\nError: " + pingTimeout, pingTimeout},
		{"retriable ENOTFOUND alone", "\n\nError: " + dnsNotFound, dnsNotFound},
		{"retriable resource_exhausted single line", "Error: " + resourceExhausted, resourceExhausted},
		{"retriable appended after partial reply", "Checking the file and applying review fixes.\n\n\nError: " + econnreset, econnreset},
		{"retriable with trailing newline", "Working on it.\n\nError: " + resourceExhausted + "\n", resourceExhausted},
		{"retriable without bracketed code", "\n\nError: " + rawRetriable, rawRetriable},
		{"retriable after unclosed code fence", "```go\nfunc foo() {\n\nError: " + econnreset, econnreset},
		{"non-retriable bracketed", "\n\nError: " + permDenied, permDenied},
		{"non-retriable plain message", "\n\nError: " + summarization, summarization},
		{"non-retriable after partial reply", "Summarizing the thread.\n\nError: " + dataMissing, dataMissing},
		{"normal reply", "All tests pass.", ""},
		{"empty", "", ""},
		{"quoted in a sentence", `The log ended with "Error: ` + econnreset + `" earlier.`, ""},
		{"prefixed on same line", "Example: Error: " + resourceExhausted, ""},
		{"markdown bullet", "- Error: " + econnreset, ""},
		{"markdown blockquote", "> Error: " + econnreset, ""},
		{"indented line", "  Error: " + econnreset, ""},
		{"inside closed code fence", "```text\nError: " + econnreset + "\n```", ""},
		{"followed by recovery text", "Error: " + econnreset + "\nI retried and it worked.", ""},
		{"empty retriable detail", "\n\nError: RetriableError: \n", ""},
		{"empty non-retriable detail", "\n\nError: NonRetriableError:   ", ""},
		{"generic Error line", "Error: file not found", ""},
		{"billing notice out of scope", "\n\nUpgrade your plan to continue", ""},
		{"payment notice out of scope", "\n\nAdd a payment method to continue", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := trailingCursorError(tc.message)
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

func TestNativeConfigWiresFinalMessageFailure(t *testing.T) {
	cfg := nativeConfig()
	if cfg.FinalMessageFailure == nil {
		t.Fatal("FinalMessageFailure not set")
	}
	const want = "RetriableError: [aborted] read ECONNRESET"
	err := cfg.FinalMessageFailure("\n\nError: " + want)
	if err == nil || err.Error() != want {
		t.Fatalf("FinalMessageFailure = %v, want %q", err, want)
	}
}
