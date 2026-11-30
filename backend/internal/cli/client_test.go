package cli

import "testing"

// TestAPIErrorString covers how the CLI renders the daemon's error envelope,
// including the requestId it now surfaces for log correlation.
func TestAPIErrorString(t *testing.T) {
	cases := []struct {
		name string
		in   apiError
		want string
	}{
		{"message only", apiError{Message: "boom"}, "boom"},
		{"message and code", apiError{Message: "boom", Code: "X"}, "boom (X)"},
		{"with request id", apiError{Message: "boom", Code: "X", RequestID: "req-1"}, "boom (X) [request req-1]"},
		{"message and request id", apiError{Message: "boom", RequestID: "req-1"}, "boom [request req-1]"},
		{"error id between the name and the request id", apiError{Message: "could not create the worktree", Code: "WORKSPACE_CREATE_FAILED", ErrorID: "1418000121", RequestID: "9f2c1a"}, "could not create the worktree (WORKSPACE_CREATE_FAILED) [error 1-418-0001-21] [request 9f2c1a]"},
		{"error id without a request id", apiError{Message: "boom", Code: "X", ErrorID: "1418000121"}, "boom (X) [error 1-418-0001-21]"},
		{"error id without a code", apiError{Message: "boom", ErrorID: "1418000121", RequestID: "req-1"}, "boom [error 1-418-0001-21] [request req-1]"},
		{"grouped error id", apiError{Message: "boom", ErrorID: "1-418-0001-21"}, "boom [error 1-418-0001-21]"},
		{"a value that is not an error id is not shown", apiError{Message: "boom", Code: "X", ErrorID: "not-an-id", RequestID: "req-1"}, "boom (X) [request req-1]"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.in.String(); got != tc.want {
				t.Fatalf("String() = %q, want %q", got, tc.want)
			}
		})
	}
}
