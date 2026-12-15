package mcpserver

import "testing"

func TestDaemonErrorsSayWhatToCallNext(t *testing.T) {
	for _, tc := range []struct{ message, code, want string }{
		{"Unknown session", "SESSION_NOT_FOUND", "Unknown session (SESSION_NOT_FOUND). session_list lists session ids."},
		{"Restore the session before moving it.", "SESSION_TERMINATED", "Restore the session before moving it (SESSION_TERMINATED). Call session_restore, then try again."},
		{"Unknown project. Register it with `ao project add`", "PROJECT_NOT_FOUND", "Unknown project (PROJECT_NOT_FOUND). project_list lists project ids."},
		{`unknown agent "claude"; run ao agent ls for the agents you can switch to`, "PROVIDER_SWITCH_unsupported",
			`unknown agent "claude" (PROVIDER_SWITCH_unsupported). capabilities lists agent ids.`},
		{"claude-code does not support Chat", "PROVIDER_SWITCH_unsupported", "claude-code does not support Chat (PROVIDER_SWITCH_unsupported)"},
		{`review: invalid input: Orchestrator is not tracking an open PR for worker "ao-2" yet; if you just opened one, run ` + "`ao review trigger ao-2 --pr <url>`" + ` with that PR's URL`,
			"REVIEW_INVALID", `review: invalid input: Orchestrator is not tracking an open PR for worker "ao-2" yet (REVIEW_INVALID). Pass prUrl with the pull request's URL.`},
		{`review: invalid input: worker "ao-2" has 2 open PRs from its branch that Orchestrator does not track yet; name one: ` +
			"`ao review trigger ao-2 --pr https://github.com/o/r/pull/1`, `ao review trigger ao-2 --pr https://github.com/o/r/pull/2`",
			"REVIEW_INVALID", `review: invalid input: worker "ao-2" has 2 open PRs from its branch that Orchestrator does not track yet (REVIEW_INVALID). Pass prUrl with the pull request's URL: https://github.com/o/r/pull/1, https://github.com/o/r/pull/2.`},
		{"review: invalid input: rerun needs a reviewed head", "REVIEW_INVALID", "review: invalid input: rerun needs a reviewed head (REVIEW_INVALID)"},
		{"listener already exposed on LAN; run `ao remote off` before tunnel-only setup", "CONFLICT", "listener already exposed on LAN; run `ao remote off` before tunnel-only setup (CONFLICT)"},
		{"invalid render: a title is required", "", "invalid render: a title is required"},
	} {
		if got := agentMessage(tc.message, tc.code); got != tc.want {
			t.Errorf("agentMessage(%q, %q) = %q, want %q", tc.message, tc.code, got, tc.want)
		}
	}
}
