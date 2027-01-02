package skillassets

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	yaml "gopkg.in/yaml.v3"
)

func TestEmbeddedSkillFrontmatterIsValidYAML(t *testing.T) {
	body, err := files.ReadFile("using-ao/SKILL.md")
	if err != nil {
		t.Fatalf("read embedded SKILL.md: %v", err)
	}

	parts := strings.SplitN(string(body), "---", 3)
	if len(parts) != 3 {
		t.Fatal("embedded SKILL.md is missing YAML frontmatter delimiters")
	}

	var frontmatter struct {
		Name        string `yaml:"name"`
		Description string `yaml:"description"`
		Trigger     string `yaml:"trigger"`
	}
	if err := yaml.Unmarshal([]byte(parts[1]), &frontmatter); err != nil {
		t.Fatalf("parse embedded SKILL.md frontmatter: %v", err)
	}
	if frontmatter.Name != SkillName {
		t.Fatalf("frontmatter name = %q, want %q", frontmatter.Name, SkillName)
	}
	if strings.TrimSpace(frontmatter.Description) == "" {
		t.Fatal("frontmatter description is empty")
	}
	if strings.TrimSpace(frontmatter.Trigger) == "" {
		t.Fatal("frontmatter trigger is empty")
	}
}

func TestEmbeddedPreviewGuidanceDoesNotScaffoldStaticSites(t *testing.T) {
	previewBody, err := files.ReadFile("using-ao/commands/preview.md")
	if err != nil {
		t.Fatalf("read embedded preview guidance: %v", err)
	}
	previewText := string(previewBody)
	normalizedPreviewText := strings.Join(strings.Fields(previewText), " ")
	for _, required := range []string{
		"Static HTML and Markdown do not need a development server",
		"Never create or modify `package.json`",
		"Do not create `.ao/launch.json` unless the user asks",
		"reuse the repository's existing dev command",
		"Do not run `ao preview` on a deliverable in this session's artifact directory, whatever its file type",
		"renders it in the session's Artifacts tab",
		"Do not steal the browser from an active application",
		"relative to the session workspace root, not the shell's current directory",
		"Do not compensate for the current directory with `../README.md`",
		"existing confined loopback preview origin",
		"not a deployment or a new development server",
		"Do not open workspace files with `file://`",
	} {
		if !strings.Contains(normalizedPreviewText, required) {
			t.Fatalf("preview guidance missing %q:\n%s", required, previewText)
		}
	}

	skillBody, err := files.ReadFile("using-ao/SKILL.md")
	if err != nil {
		t.Fatalf("read embedded SKILL.md: %v", err)
	}
	skillText := string(skillBody)
	normalizedSkillText := strings.Join(strings.Fields(skillText), " ")
	if !strings.Contains(normalizedSkillText, "[commands/preview.md](commands/preview.md) before acting") ||
		!strings.Contains(normalizedSkillText, "artifacts render in the Artifacts tab after `ao artifact add`, never through `ao preview`") ||
		!strings.Contains(normalizedSkillText, "[commands/browser.md](commands/browser.md)") ||
		!strings.Contains(normalizedSkillText, "opt-in network policy") {
		t.Fatalf("skill catalog is missing focused preview/browser routing:\n%s", skillText)
	}
}

func TestEmbeddedBrowserGuidanceKeepsNetworkCaptureOptional(t *testing.T) {
	body, err := files.ReadFile("using-ao/commands/browser.md")
	if err != nil {
		t.Fatalf("read embedded browser guidance: %v", err)
	}
	text := strings.Join(strings.Fields(string(body)), " ")
	for _, required := range []string{
		"Network capture is optional and disabled by default",
		"Do not enable it for routine navigation or interaction",
		"no request or response bodies, credentials, cookies, or query values",
		"`network status` and `network list` never enable capture",
		"The user can select or close these same tabs",
	} {
		if !strings.Contains(text, required) {
			t.Fatalf("browser guidance missing %q:\n%s", required, body)
		}
	}
}

func TestEmbeddedLinksGuidanceDocumentsPlaceLinks(t *testing.T) {
	catalog, err := files.ReadFile("using-ao/SKILL.md")
	if err != nil {
		t.Fatalf("read embedded catalog: %v", err)
	}
	if !strings.Contains(string(catalog), "[commands/links.md](commands/links.md)") {
		t.Fatal("using-ao catalog must point at commands/links.md")
	}
	body, err := files.ReadFile("using-ao/commands/links.md")
	if err != nil {
		t.Fatalf("read embedded links guidance: %v", err)
	}
	for _, required := range []string{
		"ao://settings/{section}",
		"ao://artifacts",
		"ao://automations",
		"ao://projects/{project-id}",
		"ao://projects/{project-id}/settings/{section}",
		"#{section-name}",
		"`agents`",
		"`mobile`",
	} {
		if !strings.Contains(string(body), required) {
			t.Fatalf("links guidance missing %q:\n%s", required, body)
		}
	}
}

func TestEmbeddedBrowserGuidanceDocumentsRunWorkflow(t *testing.T) {
	body, err := files.ReadFile("using-ao/commands/browser.md")
	if err != nil {
		t.Fatalf("read embedded browser guidance: %v", err)
	}
	text := strings.Join(strings.Fields(string(body)), " ")
	for _, required := range []string{
		"browser_run",
		"reset: true",
		"display(await annotatedScreenshot(page))",
		"display(await page.screenshot())",
		"Browser panel",
		"Chrome mode",
		"AO_AGENT_BROWSER_URL",
		"snapshot(page)",
		"snapshot(page, { interactive: true })",
		"setViewportSize",
		"viewportSize()",
		"selectOption",
		"no routine `waitFor()`, `waitForFunction()` or fixed `sleep()`",
		"An error or explicit no-results message is an outcome",
		"An empty extraction alone is not evidence",
		"Only if the page you just read shows it is still loading",
		"never hide it with `catch(() => {})`",
		"document.body.innerText",
		`never pass ` + "`{ selector: 'main, [role=\"main\"]' }`" + ` or guessed selectors before confirming`,
		"resolve relative paths against the active/target tab",
		"selectTab(tab)",
		"up to 4 images per call",
		"console.log(s)",
		"annotatedScreenshot(page)",
		"Never bypass CAPTCHAs",
		"{ tree, diff, refs }",
		"`s.tree` always holds the full tree (or pass `{ full: true }`)",
		"`const s1`, `const s2`",
		"NEVER cut a snapshot by length with `.split()`, `.slice()`, or `.substring()`",
		"page.ref('e14').click()",
		"comma-separated selectors",
		"STRICT_MODE_VIOLATION",
		"are synchronous and return plain values, not Promises",
		`page.scroll("down", { pages: 1 })`,
		`{ viewport: true | "auto" | { margin } }`,
		"work only on local test sites (`localhost`, `127.x.x.x`, `*.test`)",
		"`COOKIE_ACCESS_DENIED`",
		"open/closed Shadow DOM",
		"cross-origin iframes (OOPIFs)",
		"viewport- and occlusion-filtered across frames",
		"anything that changes data runs one at a time",
		"do **not** use `exact: true` on stateful controls",
		"`{ human: true }`",
		"`# modal: ...`",
		"`[hint=\"...\"]`",
		"`aria-haspopup=\"listbox\"`",
		"`tabs.find(...)`",
	} {
		if !strings.Contains(text, required) {
			t.Fatalf("browser run guidance missing %q:\n%s", required, body)
		}
	}
}

func TestEmbeddedSessionGuidanceDocumentsCanonicalInAppLinks(t *testing.T) {
	body, err := files.ReadFile("using-ao/commands/session.md")
	if err != nil {
		t.Fatalf("read embedded session guidance: %v", err)
	}
	text := strings.Join(strings.Fields(string(body)), " ")
	for _, required := range []string{
		"ao://sessions/{project-id}/{session-id}",
		"Never use display names as identity",
		"Encode either ID with URL percent encoding",
		"Do not append query strings, fragments, action names, credentials, authorities, or extra path segments",
		"only inside a currently running Orchestrator desktop app",
		"never sends a message, executes a command, or performs another action",
	} {
		if !strings.Contains(text, required) {
			t.Fatalf("session-link guidance missing %q:\n%s", required, body)
		}
	}
}

func TestEmbeddedSetupGuidanceStartsOrchestratorAndHandsOffInApp(t *testing.T) {
	catalog, err := files.ReadFile("using-ao/SKILL.md")
	if err != nil {
		t.Fatalf("read embedded skill catalog: %v", err)
	}
	if !strings.Contains(string(catalog), "commands/setup.md") {
		t.Fatal("skill catalog does not point to the setup guidance")
	}
	body, err := files.ReadFile("using-ao/commands/setup.md")
	if err != nil {
		t.Fatalf("read embedded setup guidance: %v", err)
	}
	text := strings.Join(strings.Fields(string(body)), " ")
	for _, required := range []string{
		"PATH_ALREADY_REGISTERED",
		"ao project set-config <id> --worker-agent <agent> --orchestrator-agent <agent>",
		"ao spawn --project <project-id> --kind orchestrator",
		"Resume one marked `[exited]`",
		"ao project set-config <project-id> --default-branch <branch>",
		"ao session resume-agent <id>",
		"give them an `ao` command only when `command -v ao` finds one",
		"run `ao skills install`",
		"Run `ao login`",
		"ao://sessions/{project-id}/{session-id}",
	} {
		if !strings.Contains(text, required) {
			t.Fatalf("setup guidance missing %q:\n%s", required, body)
		}
	}
}

func TestEmbeddedSpawnGuidanceListsOpenCodeV2(t *testing.T) {
	body, err := files.ReadFile("using-ao/commands/spawn.md")
	if err != nil {
		t.Fatalf("read embedded spawn guidance: %v", err)
	}
	text := string(body)
	if !strings.Contains(text, "`opencode`, `opencode-v2`") {
		t.Fatalf("spawn guidance does not distinguish OpenCode 1 and 2:\n%s", text)
	}
}

// Workers claim each PR they open instead of waiting for branch attribution,
// which runs on a poll and can miss a PR for a minute or more.
func TestEmbeddedGuidanceClaimsPRsRightAfterCreation(t *testing.T) {
	for _, path := range []string{"using-ao/commands/session.md", "using-ao/references.md"} {
		body, err := files.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		text := strings.Join(strings.Fields(string(body)), " ")
		for _, want := range []string{"gh pr create", `ao session claim-pr "$AO_SESSION_ID" <pr-url> --no-takeover`, "already shows on"} {
			if !strings.Contains(text, want) {
				t.Fatalf("%s missing %q", path, want)
			}
		}
	}
}

func TestEmbeddedReviewGuidanceUsesReviewClaims(t *testing.T) {
	for _, tc := range []struct {
		path string
		want string
	}{
		{"using-ao/commands/review.md", "ao spawn --claim-pr <pr-ref> --no-takeover --review"},
		{"using-ao/commands/review.md", "ao session claim-pr <pr-ref> --review=false"},
		{"using-ao/commands/spawn.md", `--name "review-pr-88" --claim-pr 88 --no-takeover --review`},
		{"using-ao/commands/session.md", "ao session claim-pr 88 --no-takeover --review"},
		{"using-ao/commands/session.md", "ao session claim-pr 88 --review=false"},
		{"using-ao/commands/session.md", "do not commit, push, rebase, or otherwise change it unless the user explicitly asks"},
	} {
		body, err := files.ReadFile(tc.path)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(strings.Join(strings.Fields(string(body)), " "), tc.want) {
			t.Fatalf("%s missing %q", tc.path, tc.want)
		}
	}
	spawn, _ := files.ReadFile("using-ao/commands/spawn.md")
	if strings.Contains(string(spawn), "Do not claim or attach the PR") {
		t.Fatal("spawn guidance still tells reviewers not to claim the PR")
	}
}

// TestInstall_WritesSkillAndIsIdempotent: Install must lay down the embedded
// skill (SKILL.md plus a commands file) under <dataDir>/skills/using-ao, and a
// second run must clobber cleanly, leaving no stale files. This is the whole
// contract the daemon boot hook relies on.
func TestInstall_WritesSkillAndIsIdempotent(t *testing.T) {
	dataDir := t.TempDir()

	if err := Install(dataDir); err != nil {
		t.Fatalf("Install: %v", err)
	}

	skillFile := filepath.Join(Dir(dataDir), "SKILL.md")
	if b, err := os.ReadFile(skillFile); err != nil {
		t.Fatalf("read %s: %v", skillFile, err)
	} else if len(b) == 0 {
		t.Fatalf("SKILL.md is empty")
	}
	if _, err := os.Stat(filepath.Join(Dir(dataDir), "commands", "spawn.md")); err != nil {
		t.Fatalf("commands/spawn.md missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(Dir(dataDir), "commands", "browser.md")); err != nil {
		t.Fatalf("commands/browser.md missing: %v", err)
	}

	// A stale file inside the skill dir must not survive a reinstall (clobber).
	stale := filepath.Join(Dir(dataDir), "stale.md")
	if err := os.WriteFile(stale, []byte("old"), 0o644); err != nil {
		t.Fatalf("seed stale file: %v", err)
	}
	if err := Install(dataDir); err != nil {
		t.Fatalf("reinstall: %v", err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("stale file survived reinstall (err=%v)", err)
	}
}

func TestEmbeddedRemoteBrowserGuidanceMatchesRemoteInterface(t *testing.T) {
	body, err := files.ReadFile("using-ao/commands/browser-remote.md")
	if err != nil {
		t.Fatalf("read embedded remote browser guidance: %v", err)
	}
	guidance := strings.Join(strings.Fields(string(body)), " ")
	for _, want := range []string{
		"sessions share tabs, cookies, and logins",
		"ao browser --help",
		"ao browser get url",
		"ao browser snapshot --interactive",
		"agent-browser",
		"Desktop-only `status`, `act`, and snapshot `--delta` are not available here",
		"untrusted external content",
	} {
		if !strings.Contains(guidance, want) {
			t.Fatalf("remote browser guidance missing %q:\n%s", want, body)
		}
	}
}

// TestMaterialize_WritesIntoArbitraryDest covers the opencode adapter path:
// materialize the skill into .opencode/skills/using-ao (not the data-dir layout).
func TestMaterialize_WritesIntoArbitraryDest(t *testing.T) {
	dest := filepath.Join(t.TempDir(), ".opencode", "skills", SkillName)
	if err := Materialize(dest); err != nil {
		t.Fatalf("Materialize: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(dest, "SKILL.md")); err != nil {
		t.Fatalf("read SKILL.md: %v", err)
	} else if len(b) == 0 {
		t.Fatal("SKILL.md is empty")
	}
	if _, err := os.Stat(filepath.Join(dest, "commands", "spawn.md")); err != nil {
		t.Fatalf("commands/spawn.md missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dest, "commands", "browser-remote.md")); err != nil {
		t.Fatalf("commands/browser-remote.md missing: %v", err)
	}
}

func TestEmbeddedReportGuidanceDistinguishesDeliverablesFromDiagnostics(t *testing.T) {
	body, err := files.ReadFile("using-ao/commands/report.md")
	if err != nil {
		t.Fatal(err)
	}
	guidance := strings.Join(strings.Fields(string(body)), " ")
	for _, want := range []string{
		"working material, not deliverables",
		"Register evidence only when the user explicitly requests it as a deliverable",
		"An orchestrator instruction counts as a user request only when it says the human asked",
		"needed to explain an actionable failure",
		"`ao artifact ls <session> --json` for a file with",
		"attach it with `--artifact` without registering it",
		"not external publishing authorization",
		"In a chat session, an HTML file from the artifact directory that you attach with `--artifact` shows in the thread as a row naming it, not as the page itself",
	} {
		if !strings.Contains(guidance, want) {
			t.Fatalf("report guidance missing %q", want)
		}
	}
}

func TestEmbeddedRenderGuidanceSeparatesRendersFromArtifacts(t *testing.T) {
	body, err := files.ReadFile("using-ao/commands/render.md")
	if err != nil {
		t.Fatal(err)
	}
	guidance := strings.Join(strings.Fields(string(body)), " ")
	for _, want := range []string{
		"## ao render or a session artifact",
		"when the page answers a question in the thread",
		"attach it with `ao report --artifact <path>`",
		"In a chat session, an HTML file from the artifact directory that you attach with `--artifact` shows in the thread as a row naming it, not as the page itself",
		"add `--artifact` to `ao render` (or set `artifact: true` in `html_render`). Do this only when the user asks to keep the page.",
		"A before/after for one round of feedback is a review visual, not a deliverable: render it in the thread.",
	} {
		if !strings.Contains(guidance, want) {
			t.Fatalf("render guidance missing %q", want)
		}
	}
}

// Agents registered a new image for every feedback round, burying the real
// deliverables, so the guide says a later round revises the existing artifact.
func TestArtifactGuidanceTreatsIterationAsRevision(t *testing.T) {
	body, err := files.ReadFile("using-ao/commands/artifact.md")
	if err != nil {
		t.Fatal(err)
	}
	guidance := strings.Join(strings.Fields(string(body)), " ")
	for _, want := range []string{
		"## Iterating on a deliverable",
		"A later round on the same thread or topic is a revision, not a new deliverable",
		"rename it with `mv` to an unused name",
		"When the user asks to keep before/after comparisons, keep one HTML page per thread",
		"register it once, and add each round to it",
		"A before/after the user asked to see but not keep goes in the chat thread",
		"A terminal session has no thread, so it uses the one comparison page above.",
		"Keep internal review visuals in the system temp directory",
	} {
		if !strings.Contains(guidance, want) {
			t.Fatalf("artifact guidance missing %q", want)
		}
	}
}

// AO_SESSION_ARTIFACTS_DIR is set only in cloud sandboxes, and these docs run on
// local sessions too, where it would expand to nothing.
func TestArtifactGuidanceUsesPathsThatWorkInLocalSessions(t *testing.T) {
	body, err := files.ReadFile("using-ao/commands/artifact.md")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(body), "AO_SESSION_ARTIFACTS_DIR") {
		t.Fatal("artifact guidance names a variable local sessions do not set")
	}
	guidance := strings.Join(strings.Fields(string(body)), " ")
	for _, want := range []string{"embed small assets and use relative links for large media", "ao artifact add report.html", "`artifact: true` in `html_render`"} {
		if !strings.Contains(guidance, want) {
			t.Fatalf("artifact guidance missing %q", want)
		}
	}
}

func TestInstallManaged_RefreshesItsOwnCopyAndKeepsAForeignOne(t *testing.T) {
	skills := filepath.Join(t.TempDir(), "skills")
	path, err := InstallManaged(skills)
	if err != nil {
		t.Fatalf("install: %v", err)
	}
	skillFile := filepath.Join(path, "SKILL.md")
	if err := os.WriteFile(skillFile, []byte("stale"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := InstallManaged(skills); err != nil {
		t.Fatalf("refresh: %v", err)
	}
	if body, err := os.ReadFile(skillFile); err != nil || string(body) == "stale" {
		t.Fatalf("refresh left SKILL.md stale: err=%v", err)
	}

	foreign := filepath.Join(t.TempDir(), "skills")
	mine := filepath.Join(foreign, SkillName, "SKILL.md")
	if err := os.MkdirAll(filepath.Dir(mine), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mine, []byte("mine"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := InstallManaged(foreign); err == nil {
		t.Fatal("install replaced a using-ao folder it did not write")
	}
	if body, _ := os.ReadFile(mine); string(body) != "mine" {
		t.Fatalf("foreign SKILL.md = %q, want it untouched", body)
	}

	if err := os.RemoveAll(path); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(path, 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := InstallManaged(skills); err == nil {
		t.Fatal("install replaced a using-ao folder the user made after removing ours")
	}
}

func TestEmbeddedFolderGuidanceOrganizesSessionsDirectly(t *testing.T) {
	for _, tc := range []struct{ path, want string }{
		{"using-ao/commands/folder.md", "It is not a feature request: do it yourself, right away. Don't start a worker, open an issue or change code for it."},
		{"using-ao/commands/folder.md", `"Here", "these" and "my sessions" mean your own list`},
		{"using-ao/commands/folder.md", "belongs to another orchestrator or another computer, you can't change it from here. Say so"},
		{"using-ao/commands/folder.md", "Only when the user asks. Never make, fill, rename or delete folders on your own."},
		{"using-ao/orchestrator-v2.md", "do it yourself right away, never through a worker"},
		{"using-ao/SKILL.md", "do it yourself, not as a code change"},
	} {
		body, err := files.ReadFile(tc.path)
		if err != nil {
			t.Fatalf("read %s: %v", tc.path, err)
		}
		if !strings.Contains(strings.Join(strings.Fields(string(body)), " "), tc.want) {
			t.Errorf("%s is missing %q", tc.path, tc.want)
		}
	}
}

func TestEmbeddedOrchestratorV2CatalogIsScoped(t *testing.T) {
	body, err := files.ReadFile("using-ao/orchestrator-v2.md")
	if err != nil {
		t.Fatalf("read orchestrator-v2.md: %v", err)
	}
	text := string(body)
	for _, link := range regexp.MustCompile(`\]\((commands/[a-z-]+\.md)\)`).FindAllStringSubmatch(text, -1) {
		if _, err := files.ReadFile("using-ao/" + link[1]); err != nil {
			t.Errorf("orchestrator-v2.md links missing guide %s", link[1])
		}
	}
	for _, want := range []string{"`spawn`", "`subagent`", "`send`", "`session`", "`follow-up`", "`browser_run`", "commands/browser-run.md", "commands/routine.md", "commands/cloud.md", "`add`", "use\nroutines for anything recurring"} {
		if !strings.Contains(text, want) {
			t.Errorf("orchestrator-v2.md is missing %q", want)
		}
	}
	for _, unwanted := range []string{"commands/automation.md", "| `automation`", "| `wake`", "commands/setup.md", "commands/device.md", "commands/task.md"} {
		if strings.Contains(text, unwanted) {
			t.Errorf("orchestrator-v2.md lists %q, which a V2 orchestrator does not use", unwanted)
		}
	}
}

func TestGuidesNameTheTestSuiteOnlyWhenItIsOn(t *testing.T) {
	t.Cleanup(func() { SetTestSuite(false) })
	SetTestSuite(false)
	dataDir := t.TempDir()
	if err := Install(dataDir); err != nil {
		t.Fatal(err)
	}
	guides := func() (all string) {
		t.Helper()
		err := filepath.WalkDir(Dir(dataDir), func(path string, d os.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return err
			}
			body, err := os.ReadFile(path)
			all += string(body)
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return all
	}
	check := func(on bool) {
		t.Helper()
		if _, err := os.Stat(TestSuiteSetupFile(dataDir)); (err == nil) != on {
			t.Errorf("with Test suite on=%v, the setup skill: %v", on, err)
		}
		text := guides()
		if strings.Contains(text, "<!-- test suite") {
			t.Error("a guide shows its marks")
		}
		for _, name := range []string{"ao verify", "verify.md", "verify.json", "ao remote setup", "remote setup", "ao config", "config import", "preview forward", "New agents start on", "test-suite-setup"} {
			if strings.Contains(text, name) != on {
				t.Errorf("with Test suite on=%v, the guides name %q: %v", on, name, !on)
			}
		}
		for _, name := range []string{"ao hosts", "ao remote on", "ao preview start", "Set up a fresh VM over SSH"} {
			if want := !on || name != "Set up a fresh VM over SSH"; strings.Contains(text, name) != want {
				t.Errorf("with Test suite on=%v, the guides name %q: %v", on, name, !want)
			}
		}
	}
	off := guides()
	check(false)
	if err := SwitchTestSuite(dataDir, true); err != nil {
		t.Fatal(err)
	}
	check(true)
	if err := SwitchTestSuite(dataDir, false); err != nil {
		t.Fatal(err)
	}
	check(false)
	if guides() != off {
		t.Error("switching it on and off changed the guides")
	}
}

func TestGuideMarksAreWellFormed(t *testing.T) {
	err := fs.WalkDir(files, SkillName, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		body, err := files.ReadFile(path)
		open := false
		for n, line := range strings.Split(string(body), "\n") {
			if !strings.Contains(line, "<!-- test suite") {
				continue
			}
			switch line {
			case "<!-- test suite: on -->", "<!-- test suite: off -->":
				open = true
			case "<!-- test suite: end -->":
				if !open {
					t.Errorf("%s:%d ends nothing", path, n+1)
				}
				open = false
			default:
				t.Errorf("%s:%d is no mark: %s", path, n+1, line)
			}
		}
		if open {
			t.Errorf("%s: a part has no end", path)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}
