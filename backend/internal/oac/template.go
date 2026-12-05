package oac

import (
	"fmt"
	"strconv"
	"strings"
)

// Templates `ao init --template` accepts.
var Templates = []string{"basic"}

// TemplateInput fills the starter file.
type TemplateInput struct {
	// Repo is the checkout's GitHub repository (github.com/owner/name), or
	// "" when there is none, which makes the project standalone.
	Repo string
	// Branch is the repository's default branch.
	Branch string
}

// BasicTemplate is the commented starter file `ao init` writes. It passes
// Validate and the published JSON Schema as written.
func BasicTemplate(in TemplateInput) []byte {
	key := "app"
	project := "    standalone: true                 # no repository; agents start in an empty folder\n"
	recipeItems := `["notes/a.md", "notes/b.md"]`
	if in.Repo != "" {
		key = Slug(in.Repo[strings.LastIndex(in.Repo, "/")+1:])
		branch := in.Branch
		if branch == "" {
			branch = "main"
		}
		project = fmt.Sprintf("    repo: %s\n    branch: %s\n", in.Repo, strconv.Quote(branch))
		recipeItems = `{ glob: "docs/*.md" }   # or a list: ["docs/a.md", "docs/b.md"]`
	}
	var b strings.Builder
	fmt.Fprintf(&b, "# yaml-language-server: $schema=%s\n", SchemaURL)
	b.WriteString(`#
# Orchestrator file: this repository's AO Cloud projects, automations and
# recipes, as code.
#   ao validate        check this file (also runs in CI)
#   ao plan            show what ao up would change in AO Cloud
#   ao up              apply it (only touches what this file names)
#   ao run <recipe>    run a recipe once per item, in parallel
# Reference: https://github.com/OrchestratorInc/agent-orchestrator/blob/main/docs/orchestrator-file.md
version: 1

projects:
`)
	fmt.Fprintf(&b, "  %s:\n", key)
	b.WriteString(project)
	b.WriteString(`    harness: claude-code             # claude-code, codex, cursor or opencode
    # model: sonnet                  # see the models with ao validate
    # effort: medium                 # low, medium, high, xhigh or max
    setup: []                        # Setup commands, run before the agent starts, e.g. ["npm ci"]
    # cleanup: []                    # Cleanup commands, run before a session's workspace is deleted
    # env: [NPM_TOKEN]               # variable names only; set values with ao cloud project env set

# automations:
#   nightly-deps:
`)
	fmt.Fprintf(&b, "#     project: %s\n", key)
	b.WriteString(`#     schedule: "0 2 * * 1-5"        # cron (minute hour * * weekdays) or an RRULE
#     timezone: UTC
#     prompt: Update dependencies and open one pull request

recipes:
  tidy-docs:
`)
	fmt.Fprintf(&b, "    project: %s\n", key)
	b.WriteString(`    task: "Fix typos and broken links in {{item}}, then open a pull request"
`)
	fmt.Fprintf(&b, "    for_each: %s\n", recipeItems)
	b.WriteString(`    on: cloud                        # cloud, or local to run on this machine
    max_parallel: 2
    budget: 1h                       # total session time for the whole run
    # checks: ["npm test"]           # must pass before the pull request is opened
`)
	return []byte(b.String())
}
