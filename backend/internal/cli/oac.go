package cli

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/charmbracelet/x/term"
	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/cloudapi"
	"github.com/aoagents/agent-orchestrator/backend/internal/oac"
)

// The orchestrator file commands (docs/orchestrator-file.md): ao init,
// validate, export, plan, up and run. They read orchestrator.yaml, compare it
// with AO Cloud through the same client and sign-in as `ao cloud`, and never
// write environment variable values or touch a resource the file does not
// name (Terraform's rule: adopt on first apply, delete only with --prune).

// oacFlags are shared by the orchestrator file commands.
type oacFlags struct {
	file  string
	cloud cloudFlags
}

func addOACFlags(cmd *cobra.Command, f *oacFlags, cloud bool) {
	cmd.Flags().StringVarP(&f.file, "file", "f", "", "Orchestrator file (default: orchestrator.yaml, .yml or .json here or in a parent up to the repository root)")
	cmd.Flags().BoolVar(&f.cloud.json, "json", false, "Print JSON")
	if cloud {
		cmd.Flags().StringVar(&f.cloud.org, "org", "", "Organization id or slug (default: the file's org, then the active one)")
		cmd.Flags().StringVar(&f.cloud.cloudURL, "cloud-url", "", "Orchestrator Cloud API URL (default: the one you signed in to)")
	}
}

// oacDoc is a loaded orchestrator file and where it lives.
type oacDoc struct {
	path      string // absolute
	display   string // as shown in messages: relative to the working directory when inside it
	data      []byte
	file      *oac.File
	problems  oac.Problems
	gitRoot   string
	repo      string // the checkout's GitHub repository, normalized
	managedBy string
}

// errNoOACFile is returned when no orchestrator file is found.
var errNoOACFile = errors.New("no orchestrator.yaml here or in a parent up to the repository root; create one with `ao init`, or pass -f")

func (c *commandContext) loadOAC(ctx context.Context, flagPath string) (*oacDoc, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return nil, err
	}
	path := strings.TrimSpace(flagPath)
	if path == "" {
		if path = oac.Discover(cwd); path == "" {
			return nil, errNoOACFile
		}
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	data, err := os.ReadFile(abs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("%s does not exist; create it with `ao init`", path)
		}
		return nil, err
	}
	doc := &oacDoc{path: abs, display: displayPath(cwd, abs), data: data}
	doc.gitRoot, doc.repo = c.gitCheckout(ctx, filepath.Dir(abs))
	rel := ""
	if doc.gitRoot != "" {
		rel, _ = filepath.Rel(doc.gitRoot, abs)
	}
	doc.managedBy = oac.ManagedByID(doc.repo, rel, abs)
	doc.file, doc.problems = oac.Parse(doc.display, data)
	return doc, nil
}

func displayPath(cwd, abs string) string {
	if rel, err := filepath.Rel(cwd, abs); err == nil && !strings.HasPrefix(rel, "..") {
		return rel
	}
	return abs
}

// gitCheckout returns the checkout holding dir and its GitHub origin, both
// empty outside a git checkout.
func (c *commandContext) gitCheckout(ctx context.Context, dir string) (root, repo string) {
	out, err := c.deps.CommandOutputInDir(ctx, dir, "git", "rev-parse", "--show-toplevel")
	if err != nil {
		return "", ""
	}
	root = strings.TrimSpace(string(out))
	if resolved, err := filepath.EvalSymlinks(root); err == nil {
		root = resolved
	}
	if remote, err := c.deps.CommandOutputInDir(ctx, root, "git", "remote", "get-url", "origin"); err == nil {
		repo, _ = oac.NormalizeRepo(strings.TrimSpace(string(remote)))
	}
	return root, repo
}

func (c *commandContext) gitDefaultBranch(ctx context.Context, root string) string {
	if out, err := c.deps.CommandOutputInDir(ctx, root, "git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"); err == nil {
		if _, branch, ok := strings.Cut(strings.TrimSpace(string(out)), "/"); ok && branch != "" {
			return branch
		}
	}
	if out, err := c.deps.CommandOutputInDir(ctx, root, "git", "rev-parse", "--abbrev-ref", "HEAD"); err == nil {
		if branch := strings.TrimSpace(string(out)); branch != "" && branch != "HEAD" {
			return branch
		}
	}
	return "main"
}

// requireValid stops a command on a file with errors: it prints them and
// exits 2, like `ao validate`.
func requireValid(w io.Writer, doc *oacDoc, problems oac.Problems) error {
	if problems.Errors() == 0 {
		return nil
	}
	for _, p := range problems {
		if p.Severity == oac.SeverityError {
			_, _ = fmt.Fprintln(w, p.Format(doc.display))
		}
	}
	return exitError{code: 2, err: fmt.Errorf("%s has %s; fix it first (ao validate shows them all)", doc.display, plural(problems.Errors(), "error"))}
}

func plural(n int, word string) string {
	if n == 1 {
		return "1 " + word
	}
	return fmt.Sprintf("%d %ss", n, word)
}

// connectOAC signs in and picks the organization: --org, else the file's
// org, else the active one. A file org that --org contradicts is refused.
func (c *commandContext) connectOAC(ctx context.Context, flags *oacFlags, doc *oacDoc) (*cloudConn, error) {
	cf := flags.cloud
	fileOrg := ""
	if doc != nil && doc.file != nil {
		fileOrg = strings.TrimSpace(doc.file.Org)
	}
	if strings.TrimSpace(cf.org) == "" {
		cf.org = fileOrg
	}
	conn, err := c.connectCloud(ctx, &cf, true)
	if err != nil {
		return nil, err
	}
	if fileOrg != "" && strings.TrimSpace(flags.cloud.org) != "" && fileOrg != strings.TrimSpace(flags.cloud.org) {
		account, err := conn.client.CurrentAccount(ctx)
		if err != nil {
			return nil, cloudCallError(err)
		}
		found, err := findCloudOrg(account.Organizations, fileOrg)
		if err != nil {
			return nil, err
		}
		if found.ID != conn.orgID {
			return nil, exitError{code: 2, err: fmt.Errorf("%s names organization %s but --org picks another; drop one of them", doc.display, fileOrg)}
		}
	}
	return conn, nil
}

// confirmOrRefuse asks before a change. Without a terminal it refuses with
// exit 2 unless --yes was given.
func confirmOrRefuse(cmd *cobra.Command, yes bool, prompt string) (bool, error) {
	if yes {
		return true, nil
	}
	in := cmd.InOrStdin()
	if !oacStdinIsTerminal(in) {
		return false, exitError{code: 2, err: errors.New("no terminal to confirm in; pass --yes to go ahead")}
	}
	if _, err := fmt.Fprint(cmd.OutOrStdout(), prompt+" [y/N] "); err != nil {
		return false, err
	}
	line, err := bufio.NewReader(in).ReadString('\n')
	if err != nil && line == "" {
		return false, nil
	}
	switch strings.ToLower(strings.TrimSpace(line)) {
	case "y", "yes":
		return true, nil
	}
	return false, nil
}

// oacStdinIsTerminal reports whether in is a terminal. /dev/null (as under
// `docker exec` without -t), pipes and files are not, so a script without
// --yes is refused rather than read as a silent no. A variable so tests can
// stand in a terminal.
var oacStdinIsTerminal = func(in io.Reader) bool {
	f, ok := in.(*os.File)
	return ok && term.IsTerminal(f.Fd())
}

func newOACCommands(c *commandContext) []*cobra.Command {
	return []*cobra.Command{
		newInitCommand(c),
		newValidateCommand(c),
		newExportCommand(c),
		newPlanCommand(c),
		newUpCommand(c),
		newRunCommand(c),
	}
}

// --- ao init ---------------------------------------------------------------

func newInitCommand(c *commandContext) *cobra.Command {
	var (
		flags    oacFlags
		template string
		force    bool
	)
	cmd := &cobra.Command{
		Use:   "init",
		Short: "Write a starter orchestrator.yaml for this repository",
		Long: "Write a commented starter orchestrator.yaml (the basic template) at the repository root,\n" +
			"with a project for this checkout's GitHub repository. Refuses to overwrite a file without --force.",
		Args: noArgs,
		RunE: c.oacCommand("init", func(cmd *cobra.Command, _ []string, ev *oacEvent) error {
			if template != "basic" {
				return usageError{fmt.Errorf("unknown template %q (templates: %s)", template, strings.Join(oac.Templates, ", "))}
			}
			ctx := cmd.Context()
			cwd, err := os.Getwd()
			if err != nil {
				return err
			}
			root, repo := c.gitCheckout(ctx, cwd)
			dir := cwd
			if root != "" {
				dir = root
			}
			target := strings.TrimSpace(flags.file)
			if target == "" {
				target = filepath.Join(dir, "orchestrator.yaml")
			}
			if _, err := os.Stat(target); err == nil && !force {
				return exitError{code: 2, err: fmt.Errorf("%s already exists; pass --force to overwrite it", displayPath(cwd, target))}
			}
			in := oac.TemplateInput{Repo: repo}
			if repo != "" {
				in.Branch = c.gitDefaultBranch(ctx, root)
			}
			data := oac.BasicTemplate(in)
			if err := os.WriteFile(target, data, 0o644); err != nil { //nolint:gosec // G306: a source file committed with the repository, readable like its others
				return err
			}
			ev.counts(mustParse(data))
			shown := displayPath(cwd, target)
			if flags.cloud.json {
				return writeJSON(cmd.OutOrStdout(), map[string]any{"path": shown, "repo": repo, "template": template})
			}
			out := cmd.OutOrStdout()
			if repo == "" {
				_, err = fmt.Fprintf(out, "Wrote %s with a standalone project (no GitHub origin found).\n", shown)
			} else {
				_, err = fmt.Fprintf(out, "Wrote %s for %s.\n", shown, repo)
			}
			if err == nil {
				_, err = fmt.Fprintln(out, "Next: edit it, then `ao validate`, `ao plan` and `ao up`.")
			}
			return err
		}),
	}
	addOACFlags(cmd, &flags, false)
	cmd.Flags().StringVar(&template, "template", "basic", "Starter template: basic")
	cmd.Flags().BoolVar(&force, "force", false, "Overwrite an existing file")
	return cmd
}

func mustParse(data []byte) *oac.File {
	f, _ := oac.Parse("", data)
	return f
}

// --- ao validate -----------------------------------------------------------

type validateOutput struct {
	File     string       `json:"file"`
	Valid    bool         `json:"valid"`
	Errors   int          `json:"errors"`
	Warnings int          `json:"warnings"`
	Problems oac.Problems `json:"problems"`
	// Checked lists the checks that needed AO Cloud and ran.
	Checked []string `json:"checked"`
	// Skipped says why the AO Cloud checks did not run, if they did not.
	Skipped string `json:"skipped,omitempty"`
}

func newValidateCommand(c *commandContext) *cobra.Command {
	var (
		flags   oacFlags
		offline bool
	)
	cmd := &cobra.Command{
		Use:   "validate",
		Short: "Check orchestrator.yaml",
		Long: "Check orchestrator.yaml against its schema and for mistakes: project references,\n" +
			"schedules, budgets and placeholders. Signed in to Orchestrator Cloud, it also checks\n" +
			"that models are offered and the organization exists (--offline skips that).\n" +
			"Exits 2 when the file is invalid; warnings alone exit 0.",
		Args: noArgs,
		RunE: c.oacCommand("validate", func(cmd *cobra.Command, _ []string, ev *oacEvent) error {
			ctx := cmd.Context()
			doc, err := c.loadOAC(ctx, flags.file)
			if err != nil {
				return err
			}
			ev.counts(doc.file)
			res := validateOutput{File: doc.display, Checked: []string{}}
			opts := oac.CheckOptions{}
			if doc.file != nil && doc.problems.Errors() == 0 && !offline {
				res.Checked, res.Skipped = c.onlineChecks(ctx, &flags, doc, &opts)
			} else if offline {
				res.Skipped = "--offline"
			}
			problems := doc.problems
			if doc.file != nil {
				problems = append(problems, oac.Check(doc.file, opts)...)
			}
			res.Problems = sortedProblems(problems)
			res.Errors, res.Warnings = problems.Errors(), problems.Warnings()
			res.Valid = res.Errors == 0
			out := cmd.OutOrStdout()
			if flags.cloud.json {
				if err := writeJSON(out, res); err != nil {
					return err
				}
			} else if err := writeValidate(out, cmd.ErrOrStderr(), doc, res); err != nil {
				return err
			}
			if !res.Valid {
				ev.errorCode = "INVALID_FILE"
				return exitError{code: 2, err: fmt.Errorf("%s is not valid", doc.display)}
			}
			return nil
		}),
	}
	addOACFlags(cmd, &flags, true)
	cmd.Flags().BoolVar(&offline, "offline", false, "Skip the checks that read Orchestrator Cloud")
	return cmd
}

func sortedProblems(ps oac.Problems) oac.Problems {
	out := append(oac.Problems{}, ps...)
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Line != out[j].Line {
			return out[i].Line < out[j].Line
		}
		return out[i].Column < out[j].Column
	})
	return out
}

func writeValidate(out, errOut io.Writer, doc *oacDoc, res validateOutput) error {
	for _, p := range res.Problems {
		if _, err := fmt.Fprintln(out, p.Format(doc.display)); err != nil {
			return err
		}
	}
	if res.Skipped != "" && res.Skipped != "--offline" {
		_, _ = fmt.Fprintf(errOut, "Models and the organization were not checked: %s.\n", res.Skipped)
	}
	if !res.Valid {
		_, err := fmt.Fprintf(out, "%s: %s, %s.\n", doc.display, plural(res.Errors, "error"), plural(res.Warnings, "warning"))
		return err
	}
	f := doc.file
	summary := fmt.Sprintf("%s is valid: %s, %s, %s", doc.display, plural(len(f.Projects), "project"), plural(len(f.Automations), "automation"), plural(len(f.Recipes), "recipe"))
	if res.Warnings > 0 {
		summary += " (" + plural(res.Warnings, "warning") + ")"
	}
	_, err := fmt.Fprintln(out, summary+".")
	return err
}

// onlineChecks reads what Check needs from AO Cloud: the models of each
// harness the file uses and that its organization exists. Signed out or
// offline, it says why it skipped.
func (c *commandContext) onlineChecks(ctx context.Context, flags *oacFlags, doc *oacDoc, opts *oac.CheckOptions) ([]string, string) {
	if key, _ := cloudAPIKey(); key == "" {
		if _, err := signedInCloud(flags.cloud.cloudURL); err != nil {
			return []string{}, "not signed in (ao cloud login, or AO_API_KEY)"
		}
	}
	conn, err := c.connectOAC(ctx, flags, doc)
	if err != nil {
		var ee exitError
		if errors.As(err, &ee) {
			return []string{}, ee.err.Error()
		}
		return []string{}, "could not reach Orchestrator Cloud"
	}
	checked := []string{"org"}
	opts.Models = map[string][]oac.Model{}
	for _, harness := range fileHarnesses(doc.file) {
		models, err := conn.client.UserAgentModels(ctx, conn.orgID, harness)
		if err != nil || len(models) == 0 {
			continue
		}
		list := make([]oac.Model, 0, len(models))
		for _, m := range models {
			list = append(list, oac.Model{ID: m.ID, Efforts: m.Efforts})
		}
		opts.Models[harness] = list
		checked = append(checked, "models:"+harness)
	}
	// The organization's session limit, when it has one and it is readable
	// (off or not offered answers 404).
	var limits struct {
		MaxActiveSessions *int `json:"maxActiveSessions"`
	}
	if err := conn.client.Call(ctx, "getOrgLimits", []string{conn.orgID}, nil, "", nil, &limits); err == nil {
		checked = append(checked, "limits")
		if limits.MaxActiveSessions != nil && *limits.MaxActiveSessions > 0 {
			opts.MaxActiveSessions = *limits.MaxActiveSessions
		}
	}
	return checked, ""
}

func fileHarnesses(f *oac.File) []string {
	seen := map[string]bool{}
	var out []string
	add := func(h string) {
		if h != "" && !seen[h] {
			seen[h] = true
			out = append(out, h)
		}
	}
	projects := map[string]*oac.Project{}
	for _, p := range f.Projects {
		projects[p.Key] = p
		add(p.Harness)
	}
	for _, a := range f.Automations {
		add(a.Effective(projects[a.Project]).Harness)
	}
	for _, r := range f.Recipes {
		if p := projects[r.Project]; r.Harness == "" && p != nil {
			add(p.Harness)
		}
		add(r.Harness)
	}
	sort.Strings(out)
	return out
}

// --- reading AO Cloud ------------------------------------------------------

// oacCloudState is the organization's projects and automations, with the
// project details `ao up` patches against.
type oacCloudState struct {
	state   oac.State
	details map[string]cloudapi.ProjectDetail
}

const oacPageSize = 100

// readCloudState lists the organization's projects (not standalone agents)
// and automations. envFor picks the projects whose variable names to read.
func readCloudState(ctx context.Context, conn *cloudConn, envFor func(oac.CloudProject) bool) (*oacCloudState, error) {
	st := &oacCloudState{details: map[string]cloudapi.ProjectDetail{}}
	cursor := ""
	for {
		page, err := conn.client.ListProjectDetails(ctx, conn.orgID, cursor, oacPageSize)
		if err != nil {
			return nil, cloudCallError(err)
		}
		for _, d := range page.Items {
			if d.StandaloneAgent {
				continue
			}
			p := cloudProjectFrom(d)
			if envFor != nil && envFor(p) {
				if env, err := conn.client.ProjectEnvironmentNames(ctx, conn.orgID, d.ID); err == nil {
					p.EnvKnown = true
					for _, v := range env.Variables {
						p.EnvNames = append(p.EnvNames, v.Name)
					}
				}
			}
			st.details[d.ID] = d
			st.state.Projects = append(st.state.Projects, p)
		}
		if !page.Page.HasMore || page.Page.NextCursor == "" {
			break
		}
		cursor = page.Page.NextCursor
	}
	cursor = ""
	for {
		page, err := conn.client.ListAutomationDetails(ctx, conn.orgID, cursor, oacPageSize)
		if err != nil {
			var apiErr *cloudapi.Error
			if errors.As(err, &apiErr) && apiErr.Status == 404 {
				break // automations are not offered here
			}
			return nil, cloudCallError(err)
		}
		for _, a := range page.Items {
			st.state.Automations = append(st.state.Automations, cloudAutomationFrom(a))
		}
		if !page.Page.HasMore || page.Page.NextCursor == "" {
			break
		}
		cursor = page.Page.NextCursor
	}
	return st, nil
}

func cloudProjectFrom(d cloudapi.ProjectDetail) oac.CloudProject {
	p := oac.CloudProject{ID: d.ID, Name: d.DisplayName, Standalone: d.Standalone, Branch: d.DefaultBranch}
	if !d.Standalone {
		p.Repo, _ = oac.NormalizeRepo(d.RepositoryURL)
	}
	if d.ManagedBy != nil {
		p.ManagedBy = *d.ManagedBy
	}
	if worker, ok := d.Config["worker"].(map[string]any); ok {
		p.Harness, _ = worker["agent"].(string)
		if ac, ok := worker["agentConfig"].(map[string]any); ok {
			p.Model, _ = ac["model"].(string)
			p.Effort, _ = ac["effort"].(string)
		}
	}
	p.Setup = scriptCommands(d.Config["postCreate"])
	p.Cleanup = scriptCommands(d.Config["preRemove"])
	return p
}

// scriptCommands reads a stored Setup or Cleanup list: strings, or steps with
// a command.
func scriptCommands(v any) []string {
	list, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(list))
	for _, item := range list {
		switch step := item.(type) {
		case string:
			out = append(out, step)
		case map[string]any:
			if cmd, ok := step["command"].(string); ok {
				out = append(out, cmd)
			}
		}
	}
	return out
}

func cloudAutomationFrom(a cloudapi.AutomationDetail) oac.CloudAutomation {
	out := oac.CloudAutomation{
		ID: a.ID, ProjectID: a.ProjectID, Name: a.DisplayName, Prompt: a.Prompt, RRule: a.RRule,
		Timezone: a.Timezone, Harness: a.Harness, Model: a.Model, Enabled: a.Enabled, MaxRuntimeMinutes: a.MaxRuntimeMinutes,
	}
	if a.ReasoningEffort != "default" {
		out.Effort = a.ReasoningEffort
	}
	if a.ManagedBy != nil {
		out.ManagedBy = *a.ManagedBy
	}
	return out
}

// envForFile reads variable names for the cloud projects a file project with
// env could match.
func envForFile(f *oac.File) func(oac.CloudProject) bool {
	return func(p oac.CloudProject) bool {
		for _, fp := range f.Projects {
			if len(fp.Env) == 0 {
				continue
			}
			if (fp.Standalone && p.Standalone && p.Name == fp.DisplayName()) || (!fp.Standalone && p.Repo == fp.Repo) {
				return true
			}
		}
		return false
	}
}

// --- ao export -------------------------------------------------------------

func newExportCommand(c *commandContext) *cobra.Command {
	var (
		flags oacFlags
		out   string
		force bool
	)
	cmd := &cobra.Command{
		Use:   "export",
		Short: "Write AO Cloud's projects and automations as an orchestrator file",
		Long: "Write the organization's AO Cloud projects (repository, branch, agent defaults, Setup\n" +
			"and Cleanup commands, environment variable names, never values) and automations as an\n" +
			"orchestrator file, so a team that set things up in the app can switch without retyping.\n" +
			"Prints to stdout unless --out names a file.",
		Args: noArgs,
		RunE: c.oacCommand("export", func(cmd *cobra.Command, _ []string, ev *oacEvent) error {
			ctx := cmd.Context()
			conn, err := c.connectOAC(ctx, &flags, nil)
			if err != nil {
				return err
			}
			st, err := readCloudState(ctx, conn, func(oac.CloudProject) bool { return true })
			if err != nil {
				return err
			}
			org := ""
			if strings.TrimSpace(flags.cloud.org) != "" {
				org = conn.orgID
			}
			data, err := oac.Export(oac.ExportInput{Org: org, Projects: st.state.Projects, Automations: st.state.Automations, Models: exportCatalogs(ctx, conn, st.state)})
			if err != nil {
				return err
			}
			ev.counts(mustParse(data))
			// --json, or an --out ending in .json, writes orchestrator.json.
			asJSON := (strings.TrimSpace(out) == "" && flags.cloud.json) || strings.EqualFold(filepath.Ext(out), ".json")
			if asJSON {
				if data, err = oac.ExportJSON(data); err != nil {
					return err
				}
			}
			if strings.TrimSpace(out) == "" {
				_, err = cmd.OutOrStdout().Write(data)
				return err
			}
			if _, err := os.Stat(out); err == nil && !force {
				return exitError{code: 2, err: fmt.Errorf("%s already exists; pass --force to overwrite it", out)}
			}
			if err := os.WriteFile(out, data, 0o644); err != nil { //nolint:gosec // G306: a source file committed with the repository, readable like its others
				return err
			}
			if flags.cloud.json {
				return writeJSON(cmd.OutOrStdout(), map[string]any{"path": out, "projects": ev.projects, "automations": ev.automations})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "Wrote %s: %s, %s.\n", out, plural(ev.projects, "project"), plural(ev.automations, "automation"))
			return err
		}),
	}
	cmd.Flags().StringVar(&flags.cloud.org, "org", "", "Organization id or slug (default: the active one); written into the file when given")
	cmd.Flags().StringVar(&flags.cloud.cloudURL, "cloud-url", "", "Orchestrator Cloud API URL (default: the one you signed in to)")
	cmd.Flags().BoolVar(&flags.cloud.json, "json", false, "Print the file as JSON (orchestrator.json); with --out, print a JSON summary")
	cmd.Flags().StringVar(&out, "out", "", "Write to this file instead of stdout")
	cmd.Flags().BoolVar(&force, "force", false, "Overwrite --out if it exists")
	return cmd
}

// --- ao plan / ao up -------------------------------------------------------

// oacPlanned is a checked file with its plan against AO Cloud.
type oacPlanned struct {
	doc   *oacDoc
	conn  *cloudConn
	state *oacCloudState
	plan  *oac.Plan
	// markers says AO Cloud records managedBy here (the runs feature): without
	// it ao up matches by repository and name, adopts nothing and cannot prune.
	markers bool
	// caller names a caller who may not change admin-only settings ("a service
	// key", "a member"); empty for an owner or admin.
	caller string
}

func (c *commandContext) planOAC(cmd *cobra.Command, flags *oacFlags, prune bool, ev *oacEvent) (*oacPlanned, error) {
	ctx := cmd.Context()
	doc, err := c.loadOAC(ctx, flags.file)
	if err != nil {
		return nil, err
	}
	ev.counts(doc.file)
	problems := doc.problems
	if doc.file != nil {
		problems = append(problems, oac.Check(doc.file, oac.CheckOptions{})...)
	}
	if err := requireValid(cmd.ErrOrStderr(), doc, problems); err != nil {
		ev.errorCode = "INVALID_FILE"
		return nil, err
	}
	conn, err := c.connectOAC(ctx, flags, doc)
	if err != nil {
		return nil, err
	}
	st, err := readCloudState(ctx, conn, envForFile(doc.file))
	if err != nil {
		return nil, err
	}
	markers, admin, who := c.orgAccess(ctx, conn)
	if prune && !markers {
		ev.errorCode = "MARKERS_UNSUPPORTED"
		return nil, exitError{code: 2, err: errors.New("--prune needs AO Cloud to record which file manages what (the runs feature), and this organization does not; nothing was planned")}
	}
	plan, err := oac.BuildPlan(doc.file, doc.managedBy, st.state, prune)
	if err != nil {
		var ce *oac.ConflictError
		if errors.As(err, &ce) {
			ev.errorCode = "PLAN_CONFLICT"
			return nil, exitError{code: 3, err: fmt.Errorf("cannot plan %s: %w", doc.display, err)}
		}
		return nil, err
	}
	if !markers {
		// Nothing can be marked, so adopting changes nothing.
		for i := range plan.Changes {
			if plan.Changes[i].Action == oac.ActionAdopt {
				plan.Changes[i].Action = oac.ActionNoop
			}
		}
	}
	if !admin {
		for i := range plan.Changes {
			ch := &plan.Changes[i]
			ch.NeedsAdmin = (ch.Action == oac.ActionCreate || ch.Action == oac.ActionUpdate) && len(ch.AdminFields()) > 0
		}
	}
	return &oacPlanned{doc: doc, conn: conn, state: st, plan: plan, markers: markers, caller: who}, nil
}

type planOutput struct {
	File      string     `json:"file"`
	OrgID     string     `json:"orgId"`
	ManagedBy string     `json:"managedBy"`
	Markers   bool       `json:"markers"`
	Changes   bool       `json:"changes"`
	Plan      *oac.Plan  `json:"plan"`
	Counts    planCounts `json:"counts"`
}

type planCounts struct {
	Create int `json:"create"`
	Update int `json:"update"`
	Adopt  int `json:"adopt"`
	Delete int `json:"delete"`
	Orphan int `json:"orphan"`
}

func countsOf(p *oac.Plan) planCounts {
	c := p.Counts()
	return planCounts{Create: c[oac.ActionCreate], Update: c[oac.ActionUpdate], Adopt: c[oac.ActionAdopt], Delete: c[oac.ActionDelete], Orphan: c[oac.ActionOrphan]}
}

func newPlanCommand(c *commandContext) *cobra.Command {
	var (
		flags oacFlags
		prune bool
	)
	cmd := &cobra.Command{
		Use:   "plan",
		Short: "Show what ao up would change in AO Cloud",
		Long: "Compare orchestrator.yaml with AO Cloud and print what `ao up` would create, update,\n" +
			"adopt (made by hand, named by the file) or, with --prune, delete. Writes nothing.",
		Args: noArgs,
		RunE: c.oacCommand("plan", func(cmd *cobra.Command, _ []string, ev *oacEvent) error {
			planned, err := c.planOAC(cmd, &flags, prune, ev)
			if err != nil {
				return err
			}
			if flags.cloud.json {
				return writeJSON(cmd.OutOrStdout(), planOutput{File: planned.doc.display, OrgID: planned.conn.orgID, ManagedBy: planned.plan.ManagedBy, Markers: planned.markers, Changes: planned.plan.HasChanges(), Plan: planned.plan, Counts: countsOf(planned.plan)})
			}
			return writePlan(cmd.OutOrStdout(), planned)
		}),
	}
	addOACFlags(cmd, &flags, true)
	cmd.Flags().BoolVar(&prune, "prune", false, "Also plan to delete what this file managed and no longer names")
	return cmd
}

var planSymbols = map[oac.Action]string{
	oac.ActionCreate: "+",
	oac.ActionUpdate: "~",
	oac.ActionAdopt:  "=",
	oac.ActionDelete: "-",
	oac.ActionOrphan: "!",
}

func writePlan(w io.Writer, planned *oacPlanned) error {
	var b strings.Builder
	plan := planned.plan
	if planned.markers {
		fmt.Fprintf(&b, "%s (managed as %s), organization %s\n\n", planned.doc.display, plan.ManagedBy, planned.conn.orgID)
	} else {
		fmt.Fprintf(&b, "%s, organization %s (AO Cloud keeps no file markers here: resources match by repository and name, and --prune is off)\n\n", planned.doc.display, planned.conn.orgID)
	}
	shown := 0
	for _, ch := range plan.Changes {
		symbol, ok := planSymbols[ch.Action]
		if !ok {
			continue
		}
		shown++
		label := ch.Key
		if label == "" {
			label = ch.Name
		}
		note := string(ch.Action)
		switch ch.Action {
		case oac.ActionAdopt:
			note = "adopt: made by hand; ao up marks it as this file's"
		case oac.ActionOrphan:
			note = "no longer in the file; kept (ao up --prune deletes it)"
		}
		if ch.NeedsAdmin {
			note += " (needs an organization owner or admin: " + strings.Join(ch.AdminFields(), ", ") + ")"
		}
		fmt.Fprintf(&b, "  %s %s %s: %s\n", symbol, ch.Type, label, note)
		for _, d := range ch.Diffs {
			if d.From == "" {
				fmt.Fprintf(&b, "      %s: %s\n", d.Field, d.To)
			} else {
				fmt.Fprintf(&b, "      %s: %s -> %s\n", d.Field, d.From, d.To)
			}
		}
	}
	if shown == 0 {
		b.WriteString("  No changes: AO Cloud matches the file.\n")
	}
	if admin := adminChanges(plan); len(admin) > 0 {
		fmt.Fprintf(&b, "\nSigned in as %s, ao up refuses: %s. Run it signed in as an organization owner or admin.\n", planned.caller, strings.Join(admin, "; "))
	}
	if len(plan.MissingEnv) > 0 {
		b.WriteString("\n")
		for _, note := range plan.MissingEnv {
			ref := planned.plan.ProjectID(note.ProjectKey)
			if ref == "" {
				ref = "<project-id>"
			}
			for _, name := range note.Missing {
				fmt.Fprintf(&b, "Project %s needs %s: set it with `ao cloud project env set %s %s -` (reads the value from stdin).\n", note.ProjectKey, name, ref, name)
			}
		}
	}
	counts := countsOf(plan)
	fmt.Fprintf(&b, "\nPlan: %d to create, %d to update, %d to adopt, %d to delete.\n", counts.Create, counts.Update, counts.Adopt, counts.Delete)
	_, err := io.WriteString(w, b.String())
	return err
}

func newUpCommand(c *commandContext) *cobra.Command {
	var (
		flags oacFlags
		yes   bool
		prune bool
	)
	cmd := &cobra.Command{
		Use:   "up",
		Short: "Apply orchestrator.yaml to AO Cloud",
		Long: "Apply the plan: create and update the projects and automations the file names, and mark\n" +
			"them as managed by this file. A resource made by hand is changed only when the file names\n" +
			"it (it is adopted). --prune also deletes what this file managed and no longer names.\n" +
			"Environment variable values are never written; missing ones are listed.\n" +
			"Asks to confirm; pass --yes when there is no terminal.",
		Args: noArgs,
		RunE: c.oacCommand("up", func(cmd *cobra.Command, _ []string, ev *oacEvent) error {
			planned, err := c.planOAC(cmd, &flags, prune, ev)
			if err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			counts := countsOf(planned.plan)
			if admin := adminChanges(planned.plan); len(admin) > 0 {
				// Refuse before writing anything: a half-applied file is worse
				// than none.
				ev.errorCode = "ADMIN_REQUIRED"
				if !flags.cloud.json {
					if err := writePlan(out, planned); err != nil {
						return err
					}
				}
				return exitError{code: 3, err: fmt.Errorf("nothing applied: as %s you may not make %s; run ao up signed in as an organization owner or admin", planned.caller, strings.Join(admin, "; "))}
			}
			if counts.Create+counts.Update+counts.Adopt+counts.Delete == 0 {
				if flags.cloud.json {
					return writeJSON(out, upOutput{File: planned.doc.display, OrgID: planned.conn.orgID, Applied: []appliedChange{}})
				}
				if err := writePlanEnvNotes(out, planned); err != nil {
					return err
				}
				_, err := fmt.Fprintln(out, "Nothing to change: AO Cloud matches the file.")
				return err
			}
			if !flags.cloud.json {
				if err := writePlan(out, planned); err != nil {
					return err
				}
			}
			ok, err := confirmOrRefuse(cmd, yes, "Apply these changes?")
			if err != nil {
				return err
			}
			if !ok {
				_, err := fmt.Fprintln(out, "Nothing applied.")
				return err
			}
			applied, err := c.applyPlan(cmd.Context(), planned)
			if flags.cloud.json {
				if werr := writeJSON(out, upOutput{File: planned.doc.display, OrgID: planned.conn.orgID, Applied: applied}); werr != nil && err == nil {
					err = werr
				}
				return err
			}
			for _, a := range applied {
				if _, werr := fmt.Fprintf(out, "%s %s %s (%s)\n", pastTense(a.Action), a.Type, a.Key, a.ID); werr != nil {
					return werr
				}
			}
			if err != nil {
				return err
			}
			_, err = fmt.Fprintf(out, "Applied %s.\n", plural(len(applied), "change"))
			return err
		}),
	}
	addOACFlags(cmd, &flags, true)
	cmd.Flags().BoolVarP(&yes, "yes", "y", false, "Apply without asking")
	cmd.Flags().BoolVar(&prune, "prune", false, "Also delete what this file managed and no longer names")
	return cmd
}

func writePlanEnvNotes(w io.Writer, planned *oacPlanned) error {
	for _, note := range planned.plan.MissingEnv {
		for _, name := range note.Missing {
			if _, err := fmt.Fprintf(w, "Project %s needs %s: set it with `ao cloud project env set %s %s -` (reads the value from stdin).\n", note.ProjectKey, name, planned.plan.ProjectID(note.ProjectKey), name); err != nil {
				return err
			}
		}
	}
	return nil
}

func pastTense(a oac.Action) string {
	switch a {
	case oac.ActionCreate:
		return "Created"
	case oac.ActionUpdate:
		return "Updated"
	case oac.ActionAdopt:
		return "Adopted"
	case oac.ActionDelete:
		return "Deleted"
	}
	return string(a)
}

type upOutput struct {
	File    string          `json:"file"`
	OrgID   string          `json:"orgId"`
	Applied []appliedChange `json:"applied"`
}

type appliedChange struct {
	Action oac.Action `json:"action"`
	Type   string     `json:"type"`
	Key    string     `json:"key,omitempty"`
	ID     string     `json:"id"`
}

// orgAccess reads, in one call, whether AO Cloud records managedBy for the
// organization (it does where the offering lists runs, AO_CLOUD_RUNS, and
// refuses the field elsewhere) and whether the caller may change admin-only
// settings: an owner or admin signed in as a person. A service key acts as a
// member. When /me cannot be read the CLI does not guess against the caller:
// AO Cloud refuses what it must.
func (c *commandContext) orgAccess(ctx context.Context, conn *cloudConn) (markers, admin bool, who string) {
	access, err := conn.client.OrgAccess(ctx, conn.orgID)
	if err != nil {
		return false, true, ""
	}
	markers = slices.Contains(access.Features, "runs")
	switch {
	case access.AuthKind == "service_key":
		return markers, false, "a service key"
	case access.Role == "owner" || access.Role == "admin" || access.Role == "":
		return markers, true, ""
	}
	return markers, false, "a member"
}

// exportCatalogs reads the model catalog of each harness the cloud's projects
// and automations use, so ao export leaves out a model a harness does not
// offer. A catalog it cannot read is left out (nothing is dropped then).
func exportCatalogs(ctx context.Context, conn *cloudConn, st oac.State) map[string][]oac.Model {
	harnesses := map[string]bool{}
	for _, p := range st.Projects {
		if p.Harness != "" && p.Model != "" {
			harnesses[p.Harness] = true
		}
	}
	for _, a := range st.Automations {
		if a.Harness != "" && a.Model != "" {
			harnesses[a.Harness] = true
		}
	}
	out := map[string][]oac.Model{}
	for harness := range harnesses {
		models, err := conn.client.UserAgentModels(ctx, conn.orgID, harness)
		if err != nil || len(models) == 0 {
			continue
		}
		for _, m := range models {
			out[harness] = append(out[harness], oac.Model{ID: m.ID, Efforts: m.Efforts})
		}
	}
	return out
}

// adminChanges names the plan's changes that need an organization owner or
// admin, such as "project api (setup, cleanup)".
func adminChanges(plan *oac.Plan) []string {
	var out []string
	for _, ch := range plan.Changes {
		if ch.NeedsAdmin {
			out = append(out, fmt.Sprintf("%s %s (%s)", ch.Type, ch.Key, strings.Join(ch.AdminFields(), ", ")))
		}
	}
	return out
}

// oacCommandPath reports an orchestrator file command, whose errors under
// --json are one JSON object on stderr, as ao cloud's are.
func oacCommandPath(path string) bool {
	for _, name := range []string{"init", "validate", "export", "plan", "up", "run"} {
		if path == "ao "+name || strings.HasPrefix(path, "ao "+name+" ") {
			return true
		}
	}
	return false
}
