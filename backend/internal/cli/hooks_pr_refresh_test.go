package cli

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
)

func TestPostToolUseHookFlagsPRChangingCommands(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "qa-1")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-1")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	for _, tc := range []struct {
		event, command, extra string
		want                  bool
	}{
		{"post-tool-use", `"gh pr merge --squash"`, "", true},
		{"post-tool-use-failure", `"gh pr merge --squash --delete-branch"`, "", true},
		{"post-tool-use-failure", `"gh pr merge --squash"`, `,"is_interrupt":true`, false},
		{"post-tool-use", `["bash","-lc","git push"]`, "", true},
		{"post-tool-use", `"gh pr view 3"`, "", false},
		{"pre-tool-use", `"gh pr merge --squash"`, "", false},
	} {
		hitsBefore := capture.hits
		payload := `{"tool_name":"Bash","tool_use_id":"t1","tool_input":{"command":` + tc.command + `}` + tc.extra + `}`
		if _, _, err := executeCLI(t, Deps{In: strings.NewReader(payload), ProcessAlive: func(int) bool { return true }}, "hooks", "claude-code", tc.event); err != nil {
			t.Fatal(err)
		}
		if capture.hits != hitsBefore+1 {
			t.Fatalf("%s %s: activity hits = %d, want %d", tc.event, tc.command, capture.hits, hitsBefore+1)
		}
		var request setActivityAPIRequest
		if err := json.Unmarshal([]byte(capture.body), &request); err != nil {
			t.Fatal(err)
		}
		if request.PRMayHaveChanged != tc.want {
			t.Fatalf("%s %s: prMayHaveChanged = %v, want %v", tc.event, tc.command, request.PRMayHaveChanged, tc.want)
		}
	}
}

// A hook reports the PRs a creation command opened, read from the tool result.
// A failed command, a read, or a result with a non-zero exit code reports none.
func TestPostToolUseHookReportsCreatedPRs(t *testing.T) {
	t.Setenv("AO_SESSION_ID", "qa-1")
	t.Setenv("AO_RUNTIME_LAUNCH_ID", "launch-1")
	cfg := setConfigEnv(t)
	srv, capture := activityServer(t, http.StatusOK, `{"ok":true}`)
	writeRunFileFor(t, cfg, srv)
	const pr7, pr8 = "https://github.com/acme/repo/pull/7", "https://github.com/acme/repo/pull/8"
	exists := `a pull request for branch \"perf/a\" into branch \"main\" already exists:\n` + pr7
	for _, tc := range []struct {
		name, event, command, result string
		want                         []string
	}{
		{"literal argv", "post-tool-use", `["printf","%s\n","gh","pr","create"]`, `"tool_response":{"stdout":"` + pr7 + `"}`, nil},
		{"global repo argv", "post-tool-use", `["gh","--repo","acme/repo","pr","create"]`, `"tool_response":{"stdout":"` + pr7 + `"}`, []string{pr7}},
		{"repo after pr", "post-tool-use", `["gh","pr","--repo","acme/repo","create"]`, `"tool_response":"` + pr7 + `"`, []string{pr7}},
		{"multiline shell argv", "post-tool-use", `["/bin/bash","-lc","git push\ngh pr create --fill"]`, `"tool_response":"` + pr7 + `"`, []string{pr7}},
		{"shell positional argument", "post-tool-use", `["sh","-c","echo \"$1\"","sh","gh pr create"]`, `"tool_response":"` + pr7 + `"`, nil},
		{"claude result", "post-tool-use", `"gh pr create --draft --fill"`, `"tool_response":{"stdout":"` + pr7 + `\n","stderr":"","interrupted":false}`, []string{pr7}},
		{"shell wrapper with a variable", "post-tool-use", `"bash -lc \"gh pr create --title \\\"$T\\\" --fill\""`, `"tool_response":{"stdout":"` + pr7 + `\n"}`, []string{pr7}},
		{"shell wrapper with a substitution", "post-tool-use", `"/bin/bash -c \"gh pr create --body \\\"$(cat b.md)\\\"\""`, `"tool_response":{"stdout":"` + pr7 + `\n"}`, []string{pr7}},
		{"mention in a shell wrapper", "post-tool-use", `"bash -lc \"echo \\\"gh pr create $T\\\"\""`, `"tool_response":{"stdout":"` + pr7 + `\n"}`, nil},
		{"two creates in one command", "post-tool-use", `"gh pr create -H perf/a --fill && gh pr create -H perf/b --fill"`, `"tool_response":{"stdout":"` + pr7 + `\n` + pr8 + `\n"}`, []string{pr7, pr8}},
		{"argv shell wrapper", "post-tool-use", `["bash","-lc","glab mr create --fill"]`, `"tool_response":"` + pr7 + `"`, []string{pr7}},
		{"cursor json result", "post-tool-use", `"gh pr create --fill"`, `"tool_output":"{\"output\":\"` + pr7 + `\\n\",\"exitCode\":0}"`, []string{pr7}},
		{"non-zero exit code", "post-tool-use", `"gh pr create --fill"`, `"tool_output":"{\"output\":\"` + pr7 + `\",\"exitCode\":1}"`, nil},
		{"nested non-zero exit code", "post-tool-use", `"gh pr create --fill"`, `"tool_response":{"output":"` + pr7 + `","metadata":{"exit_code":1}}`, nil},
		{"existing pr refusal", "post-tool-use", `"gh pr create --fill || true"`, `"tool_response":{"stdout":"","stderr":"` + exists + `"}`, nil},
		{"failed tool call", "post-tool-use-failure", `"gh pr create --fill"`, `"tool_response":{"stdout":"` + pr7 + `"}`, nil},
		{"read-only command", "post-tool-use", `"gh pr view 7 --json url -q .url"`, `"tool_response":{"stdout":"` + pr7 + `"}`, nil},
		{"push prints no pr", "post-tool-use", `"git push -u origin HEAD"`, `"tool_response":{"stderr":"remote: https://github.com/acme/repo/pull/new/perf/a"}`, nil},
	} {
		payload := `{"tool_name":"Bash","tool_use_id":"t1","tool_input":{"command":` + tc.command + `},` + tc.result + `}`
		if _, _, err := executeCLI(t, Deps{In: strings.NewReader(payload), ProcessAlive: func(int) bool { return true }}, "hooks", "claude-code", tc.event); err != nil {
			t.Fatal(err)
		}
		var request setActivityAPIRequest
		if err := json.Unmarshal([]byte(capture.body), &request); err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(request.CreatedPRs, tc.want) {
			t.Errorf("%s: createdPRs = %v, want %v", tc.name, request.CreatedPRs, tc.want)
		}
	}
}
