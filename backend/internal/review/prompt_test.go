package review

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

func TestReviewTextsIncludesMultiPRQueue(t *testing.T) {
	spec := launchSpec()
	spec.RunID = "run-2"
	spec.PRURL = "https://github.com/o/r/pull/2"
	spec.TargetSHA = "sha2"
	spec.ReviewIndex = 1
	spec.ReviewQueue = []ports.ReviewTask{
		{RunID: "run-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1"},
		{RunID: "run-2", PRURL: "https://github.com/o/r/pull/2", TargetSHA: "sha2"},
	}

	prompt, _ := reviewTexts(spec)
	for _, want := range []string{
		"AO created 2 review tasks",
		"Review every queued PR and record a result for each one",
		"Complete every review task in the queue autonomously",
		"Do not ask the user whether to continue to the next PR",
		"* 1. https://github.com/o/r/pull/1 (head commit sha1, run run-1)",
		"* 2. https://github.com/o/r/pull/2 (head commit sha2, run run-2)",
		"Do these steps in order for each PR",
		"skip it without retrying and continue with the next queued PR",
		"gh api --method POST repos/{owner}/{repo}/pulls/{number}/reviews --input - --jq '.id' <<'AO_REVIEW_EOF'\n{",
		"ao review submit --session mer-1 --run <run-id> --verdict <approved|changes_requested> --review-id <id-from-step-1> --body - <<'AO_REVIEW_EOF'\n<your full review markdown>\nAO_REVIEW_EOF\n",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("prompt missing %q:\n%s", want, prompt)
		}
	}

	// A focus is added after everything else, for the run it names, and leaves
	// the rest of the prompt and the reviewer's standing role untouched.
	spec.ReviewQueue[1].Instructions = "Restart behavior"
	focused, system := reviewTexts(spec)
	if focus, ok := strings.CutPrefix(focused, prompt); !ok || !strings.Contains(focus, "Focus for run run-2 (https://github.com/o/r/pull/2):\n\n> Restart behavior") || strings.Contains(focus, "Focus for run run-1") {
		t.Fatalf("focused prompt = %q", focus)
	}
	if system != reviewSystemPrompt() || strings.Contains(prompt, "focus") {
		t.Fatal("an unfocused pass and the reviewer role must not mention a focus")
	}
}

// The worker hears about a review only through the reviewer's inline GitHub
// comments, each forwarded as a required change. Required findings must be
// inline, and optional suggestions must not be.
func TestReviewPromptRequiresInlineCommentsForRequiredChanges(t *testing.T) {
	prompt, system := reviewTexts(LaunchSpec{WorkerID: "mer-1", PRURL: "https://github.com/o/r/pull/1", TargetSHA: "sha1", RunID: "run-1"})
	if !strings.Contains(prompt, "implementation pull request(s) owned by worker session mer-1") || !strings.Contains(system, "implementation PRs owned by a worker") {
		t.Fatalf("native review prompts must identify their owned implementation scope:\n%s\n%s", prompt, system)
	}
	for _, want := range []string{
		"The worker receives only your inline comments, never the summary",
		"Put every finding that requires a change in \"comments\" as its own inline comment",
		"including design-level findings",
		"Leave optional or nice-to-have suggestions out of \"comments\"",
		"Omit \"comments\" only when nothing needs to change.",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("review prompt missing %q:\n%s", want, prompt)
		}
	}
	if !strings.Contains(system, "Every finding that requires a change must be its own inline comment") {
		t.Fatalf("reviewer system prompt must require inline findings:\n%s", system)
	}
	if strings.Contains(prompt, "omit the field for a review with no inline comments") {
		t.Fatalf("review prompt still makes inline comments optional:\n%s", prompt)
	}
}

// Review text reaches the submit commands through a quoted heredoc, so the
// reviewer never shell-escapes it. Read-only sandboxes that cannot create a
// here-document temp file fall back to the printf pipe, and a failing submit
// is retried at most twice instead of looping.
func TestReviewPromptSubmitsThroughHeredocWithBoundedFallback(t *testing.T) {
	prompt, _ := reviewTexts(launchSpec())
	for _, want := range []string{
		"Do not shell-escape anything inside it",
		"Put the closing AO_REVIEW_EOF alone on its own line with no indentation",
		"never write a line that is exactly AO_REVIEW_EOF inside the review text",
		"cannot create a temp file for the here document",
		"`printf '%s' '<the same text>' | <the same command without the heredoc>`",
		"replace every single quote in the text with '\\''",
		"If step 1 produced no review id, leave out `--review-id <id-from-step-1>` entirely",
		"Do not retry a failing submit command more than twice",
		"If step 2 still fails, stop and report the command's error output",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("review prompt missing %q:\n%s", want, prompt)
		}
	}
	for _, stale := range []string{"do not use a heredoc", "Keep the JSON on one line", "--reviews -"} {
		if strings.Contains(prompt, stale) {
			t.Fatalf("review prompt still contains %q:\n%s", stale, prompt)
		}
	}
}

// OpenCode 2's reviewer policy denies every shell command it does not list, so
// its prompt names the permitted commands and the shell syntax that is denied.
func TestOpenCodeV2PromptListsPermittedShellCommands(t *testing.T) {
	spec := launchSpec()
	spec.Harness = domain.ReviewerOpenCodeV2
	prompt, _ := reviewTexts(spec)
	for _, want := range []string{
		"Your shell runs only these read commands",
		"`base.sha` in `gh api repos/{owner}/{repo}/pulls/{number}`",
		"only `--paginate` and `--jq <expression>` (or `-q`), with no quotes",
		"`git rev-parse`, `git merge-base`, and `git ls-tree`",
		"read a file at a commit with `git show <commit>:<path>`. Do not use `git -C` or `git --no-pager`",
		"Avoid shell glob patterns using `*`, `?`, or brackets. Keep jq array syntax such as `.[]` inside jq expressions.",
		"without pipes, redirections (including `2>&1`), chaining, or environment assignments",
		"such as `gh pr view`",
		"The submit commands below are the only pipelines allowed.",
	} {
		if !strings.Contains(prompt, want) {
			t.Fatalf("OpenCode 2 review prompt missing %q:\n%s", want, prompt)
		}
	}
	if !strings.Contains(prompt, "conclusions.\n\nYour shell runs only") || !strings.Contains(prompt, "allowed.\n\nDo these steps") {
		t.Fatalf("OpenCode 2 shell rules are not a separate paragraph:\n%s", prompt)
	}

	spec.Harness = domain.ReviewerClaudeCode
	prompt, _ = reviewTexts(spec)
	if strings.Contains(prompt, "Your shell runs only") || !strings.Contains(prompt, "conclusions.\n\nDo these steps") {
		t.Fatalf("shell rules leaked into another harness's prompt:\n%s", prompt)
	}
}

func TestSingleLineSubmitExamples(t *testing.T) {
	for _, harness := range []domain.ReviewerHarness{domain.ReviewerAider, domain.ReviewerKimchi, domain.ReviewerOpenCodeV2, domain.ReviewerCodex, domain.ReviewerAgy, domain.ReviewerKiro} {
		post, record, _ := reviewSubmitExamplesFor(LaunchSpec{Harness: harness, WorkerID: "worker-1"}, "darwin")
		wantPost := "gh api"
		switch harness {
		case domain.ReviewerOpenCodeV2:
			wantPost = "ao review post-github"
		case domain.ReviewerCodex, domain.ReviewerAgy:
			wantPost = "ao review post-github --session worker-1"
		}
		if strings.HasPrefix(wantPost, "ao ") && !strings.HasSuffix(post, " | "+wantPost) ||
			wantPost == "gh api" && !strings.Contains(post, " | gh api ") {
			t.Errorf("%s unexpected GitHub posting command: %q", harness, post)
		}
		for _, cmd := range []string{post, record} {
			if strings.Contains(cmd, "<<") || strings.Contains(cmd, "\n") || !strings.HasPrefix(cmd, "printf '%s'") {
				t.Errorf("%s expected single-line pipeline, got %q", harness, cmd)
			}
			if strings.Contains(cmd, " | base64 --decode | ") != (harness == domain.ReviewerKiro) {
				t.Errorf("%s unexpected encoding in %q", harness, cmd)
			}
		}
		if strings.HasSuffix(record, " --body-json -") != (harness == domain.ReviewerOpenCodeV2) {
			t.Errorf("%s unexpected record body flag in %q", harness, record)
		}
	}
}

// OpenCode 2's policy allows no base64 encoder and denies shell-special
// characters in printf, so its bodies are JSON with those characters escaped.
func TestOpenCodeV2SubmitsJSONWithShellSafeEscapes(t *testing.T) {
	post, record, rules := reviewSubmitExamples(LaunchSpec{Harness: domain.ReviewerOpenCodeV2, WorkerID: "worker-1"})
	if post != "printf '%s' '<review JSON>' | ao review post-github" {
		t.Fatalf("post = %q", post)
	}
	if want := "printf '%s' '<review Markdown as one JSON string>' | ao review submit --session worker-1 --run <run-id> --verdict <approved|changes_requested> --review-id <id-from-step-1> --body-json -"; record != want {
		t.Fatalf("record = %q, want %q", record, want)
	}
	for _, r := range "'$`|;&<>" {
		if want := fmt.Sprintf("%c as \\"+"u%04x", r, r); !strings.Contains(rules, want) {
			t.Errorf("rules missing %q:\n%s", want, rules)
		}
	}
	for _, want := range []string{`"endpoint":"repos/{owner}/{repo}/pulls/{number}/reviews"`, "one JSON string in double quotes", `each newline inside a string as \n and each tab as \t`, "Do not use base64."} {
		if !strings.Contains(rules, want) {
			t.Errorf("rules missing %q:\n%s", want, rules)
		}
	}
	// Following the instructions literally must produce JSON that decodes to
	// the original character: exactly one backslash before each u escape.
	escapes := regexp.MustCompile(`(.) as (\S+u[0-9a-f]{4})`).FindAllStringSubmatch(rules, -1)
	if len(escapes) != len("'$`|;&<>") {
		t.Fatalf("found %d escape instructions, want %d:\n%s", len(escapes), len("'$`|;&<>"), rules)
	}
	for _, m := range escapes {
		var decoded string
		if err := json.Unmarshal([]byte(`"`+m[2]+`"`), &decoded); err != nil || decoded != m[1] {
			t.Errorf("escape %q for %q decodes to %q (err %v), want the character itself", m[2], m[1], decoded, err)
		}
	}
	spec := launchSpec()
	spec.Harness = domain.ReviewerOpenCodeV2
	prompt, _ := reviewTexts(spec)
	if strings.Contains(prompt, "base64 --decode") {
		t.Fatalf("OpenCode 2 prompt still asks for base64:\n%s", prompt)
	}
	if strings.Contains(prompt, "plain Markdown, not JSON") || !strings.Contains(prompt, "Send the review Markdown using the encoding shown below.") {
		t.Error("OpenCode 2 prompt must distinguish the review Markdown from its submission encoding")
	}
}

func TestCodexReviewChecksRunBeforePosting(t *testing.T) {
	for _, harness := range []domain.ReviewerHarness{domain.ReviewerCodex, domain.ReviewerAgy} {
		for _, goos := range []string{"linux", "windows"} {
			t.Run(string(harness)+"/"+goos, func(t *testing.T) {
				prompt, _ := reviewTextsForOS(LaunchSpec{Harness: harness, WorkerID: "worker-1", RunID: "run-1"}, goos)
				for _, want := range []string{
					`"runId":"<run-id>"`,
					" | ao review post-github --session worker-1",
					"Use only ao review post-github for step 1, never gh api directly",
					"the run is not active, skip that task without posting or recording",
					"check review run before posting",
				} {
					if !strings.Contains(prompt, want) {
						t.Errorf("%s review prompt missing %q", harness, want)
					}
				}
				if harness == domain.ReviewerAgy {
					for _, want := range []string{
						"Run each submission command alone as shown",
						"temporarily unavailable, proceed to step 2 without --review-id",
					} {
						if !strings.Contains(prompt, want) {
							t.Errorf("agy review prompt missing %q", want)
						}
					}
				} else {
					if strings.Contains(prompt, "temporarily unavailable") {
						t.Fatalf("codex review prompt must not change unavailable fallback behavior:\n%s", prompt)
					}
					if !strings.Contains(prompt, `For any other "check review run before posting" error, do not bypass the check or record this task; report the error.`) {
						t.Fatalf("codex review prompt missing strict run-check error rule:\n%s", prompt)
					}
				}
				if strings.Contains(prompt, " | gh api --method POST") {
					t.Fatalf("%s review prompt bypasses the run check", harness)
				}
				if harness != domain.ReviewerCodex || goos != "windows" {
					return
				}
				for _, want := range []string{
					"~~~powershell\n& {\n    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n@'\n{",
					"\n'@ | ao review post-github --session worker-1\n    if (-not $?) { throw ",
					"\n@'\n<one-paragraph review Markdown>\n'@ | ao review submit --session worker-1 --run <run-id> --verdict <approved|changes_requested> --review-id <id-from-step-1> --body -\n    if (-not $?) { throw ",
				} {
					if !strings.Contains(prompt, want) {
						t.Errorf("Windows review prompt missing %q", want)
					}
				}
				if strings.Contains(prompt, "printf") || strings.Contains(prompt, "~~~sh\n") {
					t.Error("Windows Codex review prompt contains POSIX instructions")
				}
				if strings.Count(prompt, "if (-not $?) { throw ") != 2 {
					t.Error("both PowerShell blocks must surface native command failures")
				}
			})
		}
	}
}

func TestAgyWindowsSubmitExamplesUseEscapedJSON(t *testing.T) {
	post, record, rules := reviewSubmitExamplesFor(LaunchSpec{Harness: domain.ReviewerAgy, WorkerID: "worker-1"}, "windows")
	if post != "'<review JSON>' | ao review post-github --session worker-1" {
		t.Fatalf("post = %q", post)
	}
	wantRecord := "'<review Markdown as one JSON string>' | ao review submit --session worker-1 --run <run-id> --verdict <approved|changes_requested> --review-id <id-from-step-1> --body-json -"
	if record != wantRecord {
		t.Fatalf("record = %q, want %q", record, wantRecord)
	}
	for _, r := range agyWindowsDeniedBodyChars {
		if want := fmt.Sprintf("%c as \\"+"u%04x", r, r); !strings.Contains(rules, want) {
			t.Errorf("windows rules missing %q:\n%s", want, rules)
		}
	}
	if !strings.Contains(rules, "Run each submission command alone as shown") {
		t.Errorf("windows rules missing single-command guidance:\n%s", rules)
	}
}

// Every posting path, including direct gh api ones, carries the run marker,
// so the lifecycle never relays AO's own review summary as human feedback.
func TestEverySubmitExampleMarksTheReview(t *testing.T) {
	for _, harness := range []domain.ReviewerHarness{domain.ReviewerClaudeCode, domain.ReviewerCodex, domain.ReviewerAgy, domain.ReviewerKiro, domain.ReviewerOpenCodeV2, domain.ReviewerCursor} {
		post, _, rules := reviewSubmitExamples(LaunchSpec{Harness: harness, WorkerID: "worker-1"})
		if !strings.Contains(post+rules, reviewMarkerTemplate) {
			t.Errorf("%s: post example has no review marker:\n%s\n%s", harness, post, rules)
		}
	}
	prompt, _ := reviewTexts(LaunchSpec{Harness: domain.ReviewerClaudeCode, WorkerID: "worker-1"})
	if !strings.Contains(prompt, "Keep the hidden `<!-- ao-review-run:<run-id> -->` line") {
		t.Fatal("prompt does not tell the reviewer to keep the marker")
	}
}
