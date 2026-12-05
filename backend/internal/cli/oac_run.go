package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/cloudapi"
	"github.com/aoagents/agent-orchestrator/backend/internal/oac"
)

// `ao run <recipe>` runs a recipe once per item (Kubernetes Jobs' parallelism
// and per-item status, GitHub Actions' matrix and max-parallel). on: cloud
// queues a Run in AO Cloud and returns; on: local runs the queue against
// this machine's AO daemon and keeps running until every item is done.

var (
	// oacRunPollInterval paces `ao run status --watch` and the local queue.
	oacRunPollInterval = 5 * time.Second
	// localIdleGrace is how long a local item's session may sit idle without
	// a pull request before the item counts as finished without one.
	localIdleGrace = 2 * time.Minute
)

type runOptions struct {
	flags          oacFlags
	yes            bool
	dryRun         bool
	items          []string
	idempotencyKey string
}

func newRunCommand(c *commandContext) *cobra.Command {
	opts := &runOptions{}
	cmd := &cobra.Command{
		Use:   "run <recipe>",
		Short: "Run a recipe from orchestrator.yaml once per item",
		Long: "Run a recipe once per item, at most max_parallel at a time.\n\n" +
			"on: cloud (the default) shows the items, the parallelism, the budget and AO Cloud's\n" +
			"estimate, asks to confirm, then queues a run in AO Cloud and prints how to follow it.\n" +
			"on: local runs the items on this machine's AO and keeps running until they finish;\n" +
			"with overflow: cloud the items beyond the local slots go to a cloud run.\n" +
			"Without a terminal, pass --yes. --dry-run shows the run and starts nothing.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: c.oacCommand("run", func(cmd *cobra.Command, args []string, ev *oacEvent) error {
			return c.runRecipe(cmd, args[0], opts, ev)
		}),
	}
	pf := cmd.PersistentFlags()
	pf.BoolVar(&opts.flags.cloud.json, "json", false, "Print JSON")
	pf.StringVar(&opts.flags.cloud.org, "org", "", "Organization id or slug (default: the file's org, then the active one)")
	pf.StringVar(&opts.flags.cloud.cloudURL, "cloud-url", "", "Orchestrator Cloud API URL (default: the one you signed in to)")
	pf.StringVarP(&opts.flags.file, "file", "f", "", "Orchestrator file (default: orchestrator.yaml here or in a parent up to the repository root)")
	cmd.Flags().BoolVarP(&opts.yes, "yes", "y", false, "Start without asking")
	cmd.Flags().BoolVar(&opts.dryRun, "dry-run", false, "Show the items and the estimate; start nothing")
	cmd.Flags().StringArrayVar(&opts.items, "item", nil, "An item to run instead of the recipe's for_each (repeat it); needed for a glob when the repository is not checked out here")
	cmd.Flags().StringVar(&opts.idempotencyKey, "idempotency-key", "", idempotencyKeyHelp)
	cmd.AddCommand(newRunLsCommand(c, opts), newRunStatusCommand(c, opts), newRunResumeCommand(c, opts), newRunCancelCommand(c, opts), newRunUsageCommand(c, opts))
	return cmd
}

func findRecipe(f *oac.File, name string) *oac.Recipe {
	for _, r := range f.Recipes {
		if r.Key == name {
			return r
		}
	}
	return nil
}

func findFileProject(f *oac.File, key string) *oac.Project {
	for _, p := range f.Projects {
		if p.Key == key {
			return p
		}
	}
	return nil
}

// recipeRun is a recipe ready to start.
type recipeRun struct {
	doc     *oacDoc
	recipe  *oac.Recipe
	project *oac.Project
	items   []oac.RunItem
	harness string
	model   string
	effort  string
}

func (c *commandContext) prepareRecipe(cmd *cobra.Command, name string, opts *runOptions, ev *oacEvent) (*recipeRun, error) {
	ctx := cmd.Context()
	doc, err := c.loadOAC(ctx, opts.flags.file)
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
	recipe := findRecipe(doc.file, name)
	if recipe == nil {
		names := make([]string, 0, len(doc.file.Recipes))
		for _, r := range doc.file.Recipes {
			names = append(names, r.Key)
		}
		ev.errorCode = "UNKNOWN_RECIPE"
		if len(names) == 0 {
			return nil, exitError{code: 2, err: fmt.Errorf("%s has no recipes", doc.display)}
		}
		return nil, exitError{code: 2, err: fmt.Errorf("%s has no recipe of that name (recipes: %s)", doc.display, strings.Join(names, ", "))}
	}
	ev.on = recipe.On
	project := findFileProject(doc.file, recipe.Project)
	names := opts.items
	if len(names) == 0 {
		root := ""
		if !project.Standalone && doc.repo == project.Repo {
			root = doc.gitRoot
		}
		names, err = oac.Items(recipe, root)
		if errors.Is(err, oac.ErrNeedItems) {
			ev.errorCode = "ITEMS_NEEDED"
			return nil, exitError{code: 2, err: fmt.Errorf("%s matches files in %s, which is not checked out here; run ao run from its checkout or pass the items with --item", recipe.ItemsGlob, project.Repo)}
		}
		if err != nil {
			return nil, exitError{code: 2, err: err}
		}
	}
	items, err := oac.BuildItems(recipe, names)
	if err != nil {
		return nil, exitError{code: 2, err: err}
	}
	ev.items = len(items)
	eff := recipe.Effective(project)
	return &recipeRun{doc: doc, recipe: recipe, project: project, items: items, harness: eff.Harness, model: eff.Model, effort: eff.Effort}, nil
}

func (c *commandContext) runRecipe(cmd *cobra.Command, name string, opts *runOptions, ev *oacEvent) error {
	run, err := c.prepareRecipe(cmd, name, opts, ev)
	if err != nil {
		return err
	}
	if run.recipe.On == "local" {
		return c.runLocal(cmd, run, opts, ev)
	}
	return c.runCloud(cmd, run, opts, ev)
}

// runsDisabled reports AO Cloud's answer when runs are off.
func runsDisabled(err error) bool {
	var apiErr *cloudapi.Error
	return errors.As(err, &apiErr) && apiErr.Status == 404 && apiErr.Code == "RUNS_DISABLED"
}

// maxRunBodyBytes is the largest createRun body AO Cloud accepts.
const maxRunBodyBytes = 4 << 20

func runCallError(err error) error {
	if runsDisabled(err) {
		return errRunsDisabled
	}
	var apiErr *cloudapi.Error
	if errors.As(err, &apiErr) {
		switch apiErr.Code {
		case "RUN_BUDGET_EXHAUSTED":
			return fmt.Errorf("%w; resume it with a larger --budget", err)
		case "RUN_EDIT_FORBIDDEN":
			return fmt.Errorf("%w; only the run's creator or an organization owner or admin can resume or cancel it", err)
		}
	}
	return cloudCallError(err)
}

// cloudProjectID finds the cloud project a file project maps to, the way ao
// up matches it.
func cloudProjectID(ctx context.Context, conn *cloudConn, doc *oacDoc, project *oac.Project) (string, error) {
	var projects []oac.CloudProject
	cursor := ""
	for {
		page, err := conn.client.ListProjectDetails(ctx, conn.orgID, cursor, oacPageSize)
		if err != nil {
			return "", cloudCallError(err)
		}
		for _, d := range page.Items {
			if !d.StandaloneAgent {
				projects = append(projects, cloudProjectFrom(d))
			}
		}
		if !page.Page.HasMore || page.Page.NextCursor == "" {
			break
		}
		cursor = page.Page.NextCursor
	}
	plan, err := oac.BuildPlan(&oac.File{Projects: []*oac.Project{project}}, doc.managedBy, oac.State{Projects: projects}, false)
	if err != nil {
		return "", exitError{code: 3, err: err}
	}
	id := plan.ProjectID(project.Key)
	if id == "" {
		return "", exitError{code: 3, err: fmt.Errorf("project %s is not in AO Cloud yet; run `ao up` first", project.Key)}
	}
	return id, nil
}

type runSummary struct {
	Recipe        string                `json:"recipe"`
	On            string                `json:"on"`
	ProjectID     string                `json:"projectId,omitempty"`
	Items         []string              `json:"items"`
	CloudItems    []string              `json:"cloudItems,omitempty"`
	MaxParallel   int                   `json:"maxParallel"`
	BudgetMinutes int                   `json:"budgetMinutes,omitempty"`
	Harness       string                `json:"harness,omitempty"`
	Model         string                `json:"model,omitempty"`
	Effort        string                `json:"effort,omitempty"`
	Estimate      *cloudapi.RunEstimate `json:"estimate,omitempty"`
	DryRun        bool                  `json:"dryRun"`
}

func itemKeys(items []oac.RunItem) []string {
	out := make([]string, len(items))
	for i, item := range items {
		out[i] = item.Key
	}
	return out
}

func writeRunSummary(w io.Writer, s runSummary, estimateErr error) error {
	var b strings.Builder
	where := "AO Cloud"
	if s.On == "local" {
		where = "this machine"
	}
	fmt.Fprintf(&b, "Recipe %s on %s:\n", s.Recipe, where)
	fmt.Fprintf(&b, "  %s: %s\n", plural(len(s.Items), "item"), listPreview(s.Items, 10))
	if len(s.CloudItems) > 0 {
		fmt.Fprintf(&b, "  Overflow to AO Cloud: %s: %s\n", plural(len(s.CloudItems), "item"), listPreview(s.CloudItems, 10))
	}
	line := fmt.Sprintf("  %d at a time", s.MaxParallel)
	if s.BudgetMinutes > 0 {
		line += ", budget " + oac.FormatDuration(s.BudgetMinutes)
	} else {
		line += ", no budget"
	}
	if s.Harness != "" {
		line += ", " + s.Harness
		if detail := strings.TrimSpace(s.Model + " " + s.Effort); detail != "" {
			line += " (" + detail + ")"
		}
	}
	b.WriteString(line + "\n")
	switch {
	case s.Estimate != nil:
		basis := "from this organization's recent sessions"
		if s.Estimate.Basis != "history" {
			basis = "a default; no comparable sessions yet"
		}
		fmt.Fprintf(&b, "  Estimate: about %d min (%d min per item, %s)", s.Estimate.EstimateMinutes, s.Estimate.PerItemMinutes, basis)
		if s.Estimate.Credits != nil {
			fmt.Fprintf(&b, ", %.0f credits", *s.Estimate.Credits)
		}
		b.WriteString("\n")
	case estimateErr != nil:
		b.WriteString("  Estimate: unavailable\n")
	}
	_, err := io.WriteString(w, b.String())
	return err
}

func listPreview(items []string, n int) string {
	if len(items) <= n {
		return strings.Join(items, ", ")
	}
	return strings.Join(items[:n], ", ") + fmt.Sprintf(" and %d more", len(items)-n)
}

func (c *commandContext) runCloud(cmd *cobra.Command, run *recipeRun, opts *runOptions, ev *oacEvent) error {
	ctx := cmd.Context()
	conn, err := c.connectOAC(ctx, &opts.flags, run.doc)
	if err != nil {
		return err
	}
	projectID, err := cloudProjectID(ctx, conn, run.doc, run.project)
	if err != nil {
		return err
	}
	summary := runSummary{
		Recipe: run.recipe.Key, On: "cloud", ProjectID: projectID, Items: itemKeys(run.items),
		MaxParallel: run.recipe.MaxParallel, BudgetMinutes: run.recipe.BudgetMinutes,
		Harness: run.harness, Model: run.model, Effort: run.effort, DryRun: opts.dryRun,
	}
	estimate, estimateErr := c.estimateRun(ctx, conn, run, projectID, len(run.items))
	if runsDisabled(estimateErr) {
		ev.errorCode = "RUNS_DISABLED"
		return errRunsDisabled
	}
	summary.Estimate = estimate
	out := cmd.OutOrStdout()
	if opts.dryRun {
		if opts.flags.cloud.json {
			return writeJSON(out, summary)
		}
		if err := writeRunSummary(out, summary, estimateErr); err != nil {
			return err
		}
		_, err := fmt.Fprintln(out, "Dry run: nothing started.")
		return err
	}
	if !opts.flags.cloud.json {
		if err := writeRunSummary(out, summary, estimateErr); err != nil {
			return err
		}
	}
	ok, err := confirmOrRefuse(cmd, opts.yes, "Start the run?")
	if err != nil {
		return err
	}
	if !ok {
		_, err := fmt.Fprintln(out, "Not started.")
		return err
	}
	created, err := c.createCloudRun(ctx, conn, run, projectID, run.items, opts.idempotencyKey)
	if err != nil {
		return err
	}
	if opts.flags.cloud.json {
		return writeJSON(out, created)
	}
	_, err = fmt.Fprintf(out, "Started run %s (%s, %d at a time).\nFollow it: ao run status %s --watch\nCancel it: ao run cancel %s\n", created.ID, plural(len(run.items), "item"), run.recipe.MaxParallel, created.ID, created.ID)
	return err
}

func (c *commandContext) estimateRun(ctx context.Context, conn *cloudConn, run *recipeRun, projectID string, n int) (*cloudapi.RunEstimate, error) {
	est, err := conn.client.EstimateRun(ctx, conn.orgID, cloudapi.RunEstimateInput{
		ProjectID: projectID, Kind: run.recipe.Kind, Harness: run.harness, Model: run.model, Items: n,
	})
	if err != nil {
		return nil, err
	}
	return &est, nil
}

func (c *commandContext) createCloudRun(ctx context.Context, conn *cloudConn, run *recipeRun, projectID string, items []oac.RunItem, idempotencyKey string) (cloudapi.Run, error) {
	input := cloudapi.CreateRunInput{
		Recipe: run.recipe.Key, ProjectID: projectID, Kind: run.recipe.Kind, Harness: run.harness,
		Model: run.model, Effort: run.effort, MaxParallel: run.recipe.MaxParallel,
		BudgetMinutes: run.recipe.BudgetMinutes, OpenPR: run.recipe.OpenPR, Checks: run.recipe.Checks,
		Source: &cloudapi.RunSource{ManagedBy: run.doc.managedBy, FileHash: oac.FileHash(run.doc.data)},
	}
	for _, item := range items {
		input.Items = append(input.Items, cloudapi.RunItemInput{Key: item.Key, Prompt: item.Prompt})
	}
	if data, err := json.Marshal(input); err == nil && len(data) > maxRunBodyBytes {
		return cloudapi.Run{}, exitError{code: 2, err: fmt.Errorf("the run's %d items come to %.1f MiB of prompts; AO Cloud takes at most 4 MiB per run, so shorten the task or run fewer items at once", len(items), float64(len(data))/(1<<20))}
	}
	created, err := conn.client.CreateRun(ctx, conn.orgID, idempotencyKeyOrNew(idempotencyKey), input)
	if err != nil {
		return cloudapi.Run{}, runCallError(err)
	}
	return created, nil
}

// --- on: local -------------------------------------------------------------

// localProjectFor finds this machine's AO project for a file project: the
// same GitHub repository, or the checkout the file lives in.
func (c *commandContext) localProjectFor(ctx context.Context, doc *oacDoc, project *oac.Project) (projectDetails, error) {
	var list projectListResult
	if err := c.getJSON(ctx, "projects", &list); err != nil {
		return projectDetails{}, err
	}
	for _, summary := range list.Projects {
		var res projectGetResult
		if err := c.getJSON(ctx, "projects/"+url.PathEscape(summary.ID), &res); err != nil {
			continue
		}
		p := res.Project
		if repo, ok := oac.NormalizeRepo(p.Repo); ok && !project.Standalone && repo == project.Repo {
			return p, nil
		}
		if doc.gitRoot != "" && p.Path != "" {
			if resolved, err := filepath.EvalSymlinks(p.Path); err == nil && resolved == doc.gitRoot {
				return p, nil
			}
		}
	}
	what := project.Repo
	if what == "" {
		what = project.Key
	}
	return projectDetails{}, exitError{code: 3, err: fmt.Errorf("this machine's AO has no project for %s; add the checkout with `ao project add`", what)}
}

type localItemResult struct {
	Key       string `json:"key"`
	Status    string `json:"status"` // succeeded, failed, skipped, canceled, running
	SessionID string `json:"sessionId,omitempty"`
	PRURL     string `json:"prUrl,omitempty"`
	Minutes   int    `json:"minutes"`
	Error     string `json:"error,omitempty"`
}

type localRunOutput struct {
	Recipe   string            `json:"recipe"`
	On       string            `json:"on"`
	CloudRun *cloudapi.Run     `json:"cloudRun,omitempty"`
	Items    []localItemResult `json:"items"`
}

func (c *commandContext) runLocal(cmd *cobra.Command, run *recipeRun, opts *runOptions, ev *oacEvent) error {
	ctx := cmd.Context()
	out := cmd.OutOrStdout()
	localItems, cloudItems := run.items, []oac.RunItem(nil)
	if run.recipe.Overflow == "cloud" && len(run.items) > run.recipe.MaxParallel {
		localItems, cloudItems = run.items[:run.recipe.MaxParallel], run.items[run.recipe.MaxParallel:]
	}
	project, err := c.localProjectFor(ctx, run.doc, run.project)
	if err != nil {
		return err
	}
	summary := runSummary{
		Recipe: run.recipe.Key, On: "local", Items: itemKeys(localItems), CloudItems: itemKeys(cloudItems),
		MaxParallel: run.recipe.MaxParallel, BudgetMinutes: run.recipe.BudgetMinutes,
		Harness: run.harness, Model: run.model, Effort: run.effort, DryRun: opts.dryRun,
	}
	var (
		conn      *cloudConn
		projectID string
		estErr    error
	)
	if len(cloudItems) > 0 {
		if conn, err = c.connectOAC(ctx, &opts.flags, run.doc); err != nil {
			return err
		}
		if projectID, err = cloudProjectID(ctx, conn, run.doc, run.project); err != nil {
			return err
		}
		summary.ProjectID = projectID
		summary.Estimate, estErr = c.estimateRun(ctx, conn, run, projectID, len(cloudItems))
		if runsDisabled(estErr) {
			return errRunsDisabled
		}
	}
	if opts.dryRun {
		if opts.flags.cloud.json {
			return writeJSON(out, summary)
		}
		if err := writeRunSummary(out, summary, estErr); err != nil {
			return err
		}
		_, err := fmt.Fprintln(out, "Dry run: nothing started.")
		return err
	}
	if !opts.flags.cloud.json {
		if err := writeRunSummary(out, summary, estErr); err != nil {
			return err
		}
	}
	ok, err := confirmOrRefuse(cmd, opts.yes, "Start the run?")
	if err != nil {
		return err
	}
	if !ok {
		_, err := fmt.Fprintln(out, "Not started.")
		return err
	}
	result := localRunOutput{Recipe: run.recipe.Key, On: "local"}
	if len(cloudItems) > 0 {
		created, err := c.createCloudRun(ctx, conn, run, projectID, cloudItems, opts.idempotencyKey)
		if err != nil {
			return err
		}
		result.CloudRun = &created
		if !opts.flags.cloud.json {
			_, _ = fmt.Fprintf(out, "Started cloud run %s for %s; follow it with ao run status %s --watch\n", created.ID, plural(len(cloudItems), "item"), created.ID)
		}
	}
	progress := out
	if opts.flags.cloud.json {
		progress = io.Discard
	}
	result.Items = c.runLocalQueue(ctx, progress, project, run, localItems)
	failed := 0
	for _, r := range result.Items {
		if r.Status != "succeeded" {
			failed++
		}
	}
	if opts.flags.cloud.json {
		if err := writeJSON(out, result); err != nil {
			return err
		}
	} else if err := writeLocalResults(out, result.Items); err != nil {
		return err
	}
	if failed > 0 {
		ev.errorCode = "ITEMS_FAILED"
		return exitError{code: 1, err: fmt.Errorf("%s of %d did not succeed", plural(failed, "item"), len(result.Items))}
	}
	return nil
}

func writeLocalResults(w io.Writer, results []localItemResult) error {
	tw := tabwriter.NewWriter(w, 0, 2, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "ITEM\tSTATUS\tMIN\tSESSION\tRESULT")
	for _, r := range results {
		detail := r.PRURL
		if detail == "" {
			detail = r.Error
		}
		_, _ = fmt.Fprintf(tw, "%s\t%s\t%d\t%s\t%s\n", r.Key, r.Status, r.Minutes, r.SessionID, detail)
	}
	return tw.Flush()
}

type localSessionView struct {
	ID             string `json:"id"`
	Status         string `json:"status"`
	IsTerminated   bool   `json:"isTerminated"`
	ProvisionState string `json:"provisionState"`
	ProvisionError string `json:"provisionError"`
	PRs            []struct {
		URL string `json:"url"`
	} `json:"prs"`
}

type localActive struct {
	item        oac.RunItem
	sessionID   string
	started     time.Time
	seenWorking bool
	idleSince   time.Time
	askedUser   bool
}

func localPrompt(prompt string, r *oac.Recipe) string {
	var b strings.Builder
	b.WriteString(prompt)
	if len(r.Checks) > 0 && r.OpenPR {
		b.WriteString("\n\nBefore you open the pull request, run these checks and make sure they pass:")
		for _, check := range r.Checks {
			b.WriteString("\n- " + check)
		}
	} else if len(r.Checks) > 0 {
		b.WriteString("\n\nWhen you are done, run these checks and make sure they pass:")
		for _, check := range r.Checks {
			b.WriteString("\n- " + check)
		}
	}
	if !r.OpenPR {
		b.WriteString("\n\nDo not open a pull request; stop when the work is done.")
	}
	return b.String()
}

func localDisplayName(recipe, item string) string {
	name := []rune(recipe + ": " + oac.ItemName(item))
	if len(name) > maxDisplayNameLen {
		name = name[:maxDisplayNameLen]
	}
	return string(name)
}

// runLocalQueue starts at most max_parallel items at a time on this
// machine's AO, starting the next when one finishes, until every item is
// done or the budget (total session minutes) is used.
func (c *commandContext) runLocalQueue(ctx context.Context, w io.Writer, project projectDetails, run *recipeRun, items []oac.RunItem) []localItemResult {
	results := make(map[string]*localItemResult, len(items))
	order := make([]string, 0, len(items))
	for _, item := range items {
		results[item.Key] = &localItemResult{Key: item.Key, Status: "pending"}
		order = append(order, item.Key)
	}
	pending := append([]oac.RunItem(nil), items...)
	var active []*localActive
	usedMinutes := 0.0
	finish := func(a *localActive, status, prURL, reason string) {
		r := results[a.item.Key]
		r.Status, r.PRURL, r.Error = status, prURL, reason
		r.Minutes = int(c.deps.Now().Sub(a.started).Round(time.Minute) / time.Minute)
		usedMinutes += c.deps.Now().Sub(a.started).Minutes()
		line := fmt.Sprintf("%s %s", a.item.Key, status)
		if detail := firstNonEmpty(prURL, reason); detail != "" {
			line += ": " + detail
		}
		_, _ = fmt.Fprintln(w, line)
	}
	budget := float64(run.recipe.BudgetMinutes)
	for len(pending) > 0 || len(active) > 0 {
		if ctx.Err() != nil {
			for _, item := range pending {
				results[item.Key].Status = "canceled"
			}
			for _, a := range active {
				results[a.item.Key].Status = "running"
				results[a.item.Key].SessionID = a.sessionID
			}
			break
		}
		for len(active) < run.recipe.MaxParallel && len(pending) > 0 {
			used := usedMinutes
			for _, a := range active {
				used += c.deps.Now().Sub(a.started).Minutes()
			}
			if budget > 0 && used >= budget {
				for _, item := range pending {
					results[item.Key].Status, results[item.Key].Error = "skipped", "the budget was used"
				}
				pending = nil
				break
			}
			item := pending[0]
			pending = pending[1:]
			id, err := c.spawnLocalItem(ctx, project, run, item)
			if err != nil {
				results[item.Key].Status, results[item.Key].Error = "failed", err.Error()
				_, _ = fmt.Fprintf(w, "%s failed to start: %v\n", item.Key, err)
				continue
			}
			results[item.Key].Status, results[item.Key].SessionID = "running", id
			active = append(active, &localActive{item: item, sessionID: id, started: c.deps.Now()})
			_, _ = fmt.Fprintf(w, "%s started as session %s\n", item.Key, id)
		}
		if len(active) == 0 {
			continue
		}
		c.deps.Sleep(oacRunPollInterval)
		still := active[:0]
		for _, a := range active {
			var res struct {
				Session localSessionView `json:"session"`
			}
			if err := c.getJSON(ctx, "sessions/"+url.PathEscape(a.sessionID), &res); err != nil {
				still = append(still, a) // a missed read is not a failure; try again
				continue
			}
			if done, status, prURL, reason := localItemState(a, res.Session, run.recipe.OpenPR, c.deps.Now()); done {
				finish(a, status, prURL, reason)
				continue
			}
			if res.Session.Status == "needs_input" && !a.askedUser {
				a.askedUser = true
				_, _ = fmt.Fprintf(w, "%s is waiting on you in session %s\n", a.item.Key, a.sessionID)
			}
			still = append(still, a)
		}
		active = still
	}
	out := make([]localItemResult, 0, len(order))
	for _, key := range order {
		out = append(out, *results[key])
	}
	return out
}

var prStatuses = map[string]bool{
	"pr_open": true, "draft": true, "ci_failed": true, "review_pending": true, "changes_requested": true,
	"commented": true, "approved": true, "mergeable": true, "merged": true,
}

// localItemState decides whether a local item is done: a pull request (or,
// with open_pr off, a finished turn) succeeds it; a failed start, an ended
// session, or a turn that ended without the pull request fails it.
func localItemState(a *localActive, s localSessionView, openPR bool, now time.Time) (done bool, status, prURL, reason string) {
	if len(s.PRs) > 0 {
		return true, "succeeded", s.PRs[0].URL, ""
	}
	switch {
	case s.ProvisionState == "failed":
		return true, "failed", "", firstNonEmpty(s.ProvisionError, "the session failed to start")
	case s.IsTerminated || s.Status == "exited" || s.Status == "terminated":
		if !openPR && a.seenWorking {
			return true, "succeeded", "", ""
		}
		return true, "failed", "", "the session ended without a pull request"
	case s.Status == "working":
		a.seenWorking = true
		a.idleSince = time.Time{}
	case prStatuses[s.Status]:
		return true, "succeeded", "", ""
	case s.Status == "idle":
		if a.idleSince.IsZero() {
			a.idleSince = now
		}
		finished := a.seenWorking || now.Sub(a.started) >= localIdleGrace
		if finished && !openPR {
			return true, "succeeded", "", ""
		}
		if finished && now.Sub(a.idleSince) >= localIdleGrace {
			return true, "failed", "", "the agent finished its turn without a pull request"
		}
	}
	return false, "", "", ""
}

func (c *commandContext) spawnLocalItem(ctx context.Context, project projectDetails, run *recipeRun, item oac.RunItem) (string, error) {
	req := spawnRequest{
		ProjectID:           project.ID,
		Kind:                run.recipe.Kind,
		Harness:             run.harness,
		Model:               run.model,
		Effort:              run.effort,
		Prompt:              localPrompt(item.Prompt, run.recipe),
		DisplayName:         localDisplayName(run.recipe.Key, item.Key),
		DisplayNameExplicit: true,
		Async:               true,
	}
	var res spawnResult
	if err := c.postSetupJSON(ctx, "sessions", req, &res); err != nil {
		return "", err
	}
	if strings.TrimSpace(res.Session.ID) == "" {
		return "", errors.New("the daemon returned no session id")
	}
	started, err := c.awaitSpawnStart(ctx, res.Session)
	if err != nil {
		return "", err
	}
	return started.ID, nil
}

// --- ao run ls / status / resume / cancel ----------------------------------

// connectRuns signs in for the run subcommands. A discoverable orchestrator
// file's org applies, as for ao run itself.
func (c *commandContext) connectRuns(ctx context.Context, opts *runOptions) (*cloudConn, error) {
	doc, err := c.loadOAC(ctx, opts.flags.file)
	if err != nil || doc.file == nil {
		doc = nil
	}
	return c.connectOAC(ctx, &opts.flags, doc)
}

func newRunLsCommand(c *commandContext, opts *runOptions) *cobra.Command {
	var (
		projectID string
		limit     int
	)
	cmd := &cobra.Command{
		Use:   "ls",
		Short: "List the organization's cloud runs, newest first",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx := cmd.Context()
			conn, err := c.connectRuns(ctx, opts)
			if err != nil {
				return err
			}
			page, err := conn.client.ListRuns(ctx, conn.orgID, projectID, "", limit)
			if err != nil {
				return runCallError(err)
			}
			if opts.flags.cloud.json {
				return writeJSON(cmd.OutOrStdout(), page.Items)
			}
			tw := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 2, 2, ' ', 0)
			_, _ = fmt.Fprintln(tw, "ID\tRECIPE\tSTATUS\tDONE\tMINUTES\tCREATED")
			for _, r := range page.Items {
				_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n", r.ID, r.Recipe, r.Status, runProgress(r), runMinutes(r), r.CreatedAt)
			}
			return tw.Flush()
		},
	}
	cmd.Flags().StringVar(&projectID, "project", "", "Only runs of this cloud project id")
	cmd.Flags().IntVar(&limit, "limit", 20, "How many runs to list")
	return cmd
}

func runDone(r cloudapi.Run) int {
	return r.Counts.Succeeded + r.Counts.Failed + r.Counts.Canceled + r.Counts.Skipped
}

func runProgress(r cloudapi.Run) string {
	total := len(r.Items)
	if total == 0 {
		total = runDone(r) + r.Counts.Running + r.Counts.Pending
	}
	return fmt.Sprintf("%d of %d", runDone(r), total)
}

func runMinutes(r cloudapi.Run) string {
	if r.BudgetMinutes != nil {
		return fmt.Sprintf("%d of %d", r.MinutesUsed, *r.BudgetMinutes)
	}
	return fmt.Sprintf("%d", r.MinutesUsed)
}

var finishedRunStatuses = map[string]bool{
	"completed": true, "completed_with_failures": true, "failed": true, "canceled": true, "budget_exhausted": true,
}

func runHeadline(r cloudapi.Run) string {
	parts := []string{fmt.Sprintf("%d succeeded", r.Counts.Succeeded)}
	for _, n := range []struct {
		count int
		label string
	}{{r.Counts.Failed, "failed"}, {r.Counts.Running, "running"}, {r.Counts.Pending, "pending"}, {r.Counts.Canceled, "canceled"}, {r.Counts.Skipped, "skipped"}} {
		if n.count > 0 {
			parts = append(parts, fmt.Sprintf("%d %s", n.count, n.label))
		}
	}
	return fmt.Sprintf("Run %s (%s): %s, %s done: %s; %s min", r.ID, r.Recipe, strings.ReplaceAll(r.Status, "_", " "), runProgress(r), strings.Join(parts, ", "), runMinutes(r))
}

func writeRunStatus(w io.Writer, r cloudapi.Run) error {
	if _, err := fmt.Fprintln(w, runHeadline(r)); err != nil {
		return err
	}
	return writeRunItems(w, r)
}

// writeRunItems prints a run's items, one row each.
func writeRunItems(w io.Writer, r cloudapi.Run) error {
	tw := tabwriter.NewWriter(w, 0, 2, 2, ' ', 0)
	_, _ = fmt.Fprintln(tw, "  ITEM\tSTATUS\tMIN\tSESSION\tRESULT")
	for _, item := range r.Items {
		_, _ = fmt.Fprintf(tw, "  %s\t%s\t%d\t%s\t%s\n", item.Key, item.Status, item.MinutesUsed, item.SessionID, firstNonEmpty(item.PRURL, item.ErrorCode))
	}
	return tw.Flush()
}

func newRunStatusCommand(c *commandContext, opts *runOptions) *cobra.Command {
	var watch bool
	cmd := &cobra.Command{
		Use:   "status <run-id>",
		Short: "Show a cloud run and its items",
		Long: "Show a cloud run and its items. --watch follows it until it finishes and exits 0 when\n" +
			"every item succeeded, 1 otherwise.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: c.oacCommand("run_status", func(cmd *cobra.Command, args []string, ev *oacEvent) error {
			ctx := cmd.Context()
			conn, err := c.connectRuns(ctx, opts)
			if err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			r, err := conn.client.GetRun(ctx, conn.orgID, args[0])
			if err != nil {
				return runCallError(err)
			}
			ev.items = len(r.Items)
			if !watch {
				if opts.flags.cloud.json {
					return writeJSON(out, r)
				}
				return writeRunStatus(out, r)
			}
			last := ""
			for {
				if headline := runHeadline(r); headline != last && !opts.flags.cloud.json {
					if _, err := fmt.Fprintln(out, headline); err != nil {
						return err
					}
					last = headline
				}
				if finishedRunStatuses[r.Status] {
					break
				}
				if err := ctx.Err(); err != nil {
					return err
				}
				c.deps.Sleep(oacRunPollInterval)
				if r, err = conn.client.GetRun(ctx, conn.orgID, args[0]); err != nil {
					return runCallError(err)
				}
			}
			if opts.flags.cloud.json {
				if err := writeJSON(out, r); err != nil {
					return err
				}
			} else if err := writeRunItems(out, r); err != nil {
				return err
			}
			if r.Status != "completed" {
				ev.errorCode = strings.ToUpper(r.Status)
				return exitError{code: 1, err: fmt.Errorf("run %s ended %s", r.ID, strings.ReplaceAll(r.Status, "_", " "))}
			}
			return nil
		}),
	}
	cmd.Flags().BoolVarP(&watch, "watch", "w", false, "Follow the run until it finishes")
	return cmd
}

func newRunResumeCommand(c *commandContext, opts *runOptions) *cobra.Command {
	var (
		budget         string
		idempotencyKey string
	)
	cmd := &cobra.Command{
		Use:   "resume <run-id>",
		Short: "Queue a cloud run's failed and not-started items again",
		Long: "Queue a cloud run's failed and not-started items again; succeeded and running items\n" +
			"are left alone. A run that used its budget resumes only with a new --budget.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: c.oacCommand("run_resume", func(cmd *cobra.Command, args []string, ev *oacEvent) error {
			minutes := 0
			if strings.TrimSpace(budget) != "" {
				var err error
				if minutes, err = oac.ParseDuration(budget); err != nil {
					return usageError{errors.New("--budget takes minutes or hours, such as 90m or 2h")}
				}
			}
			ctx := cmd.Context()
			conn, err := c.connectRuns(ctx, opts)
			if err != nil {
				return err
			}
			r, err := conn.client.ResumeRun(ctx, conn.orgID, args[0], idempotencyKeyOrNew(idempotencyKey), minutes)
			if err != nil {
				return runCallError(err)
			}
			ev.items = len(r.Items)
			if opts.flags.cloud.json {
				return writeJSON(cmd.OutOrStdout(), r)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "%s\nFollow it: ao run status %s --watch\n", runHeadline(r), r.ID)
			return err
		}),
	}
	cmd.Flags().StringVar(&budget, "budget", "", "A new total budget for the run, such as 2h")
	cmd.Flags().StringVar(&idempotencyKey, "idempotency-key", "", idempotencyKeyHelp)
	return cmd
}

func newRunCancelCommand(c *commandContext, opts *runOptions) *cobra.Command {
	var (
		yes            bool
		idempotencyKey string
	)
	cmd := &cobra.Command{
		Use:   "cancel <run-id>",
		Short: "Cancel a cloud run: end its running sessions and drop the rest",
		Long: "Cancel a cloud run. Its running sessions end (their transcripts and pull requests stay)\n" +
			"and its pending items are canceled. Asks to confirm; pass --yes without a terminal.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: c.oacCommand("run_cancel", func(cmd *cobra.Command, args []string, ev *oacEvent) error {
			ctx := cmd.Context()
			ok, err := confirmOrRefuse(cmd, yes, "Cancel the run and end its running sessions?")
			if err != nil || !ok {
				if err == nil {
					_, err = fmt.Fprintln(cmd.OutOrStdout(), "Not canceled.")
				}
				return err
			}
			conn, err := c.connectRuns(ctx, opts)
			if err != nil {
				return err
			}
			r, err := conn.client.CancelRun(ctx, conn.orgID, args[0], idempotencyKeyOrNew(idempotencyKey))
			if err != nil {
				return runCallError(err)
			}
			ev.items = len(r.Items)
			if opts.flags.cloud.json {
				return writeJSON(cmd.OutOrStdout(), r)
			}
			_, err = fmt.Fprintln(cmd.OutOrStdout(), runHeadline(r))
			return err
		}),
	}
	cmd.Flags().BoolVarP(&yes, "yes", "y", false, "Cancel without asking")
	cmd.Flags().StringVar(&idempotencyKey, "idempotency-key", "", idempotencyKeyHelp)
	return cmd
}

// parseUsageTime reads --from and --to: RFC 3339, or a date (UTC midnight).
func parseUsageTime(flag, value string) (time.Time, error) {
	if t, err := time.Parse(time.RFC3339, value); err == nil {
		return t, nil
	}
	if t, err := time.Parse(time.DateOnly, value); err == nil {
		return t, nil
	}
	return time.Time{}, usageError{fmt.Errorf("--%s takes a date (2026-12-01) or an RFC 3339 time", flag)}
}

func newRunUsageCommand(c *commandContext, opts *runOptions) *cobra.Command {
	var from, to string
	cmd := &cobra.Command{
		Use:   "usage",
		Short: "Show the metered minutes of each cloud run in a time range",
		Long: "Show the metered session minutes of each cloud run created in [--from, --to), newest\n" +
			"first, for the usage report: recipe, project, minutes, sessions and who started it.\n" +
			"Default: the last 30 days.",
		Args: noArgs,
		RunE: c.oacCommand("run_usage", func(cmd *cobra.Command, _ []string, ev *oacEvent) error {
			end := c.now().UTC()
			start := end.AddDate(0, 0, -30)
			var err error
			if strings.TrimSpace(to) != "" {
				if end, err = parseUsageTime("to", to); err != nil {
					return err
				}
			}
			if strings.TrimSpace(from) != "" {
				if start, err = parseUsageTime("from", from); err != nil {
					return err
				}
			}
			if !end.After(start) {
				return usageError{errors.New("--to must be after --from")}
			}
			ctx := cmd.Context()
			conn, err := c.connectRuns(ctx, opts)
			if err != nil {
				return err
			}
			rows, err := conn.client.ListRunUsage(ctx, conn.orgID, start, end)
			if err != nil {
				return runCallError(err)
			}
			ev.items = len(rows)
			if opts.flags.cloud.json {
				if rows == nil {
					rows = []cloudapi.RunUsageRow{}
				}
				return writeJSON(cmd.OutOrStdout(), rows)
			}
			out := cmd.OutOrStdout()
			if len(rows) == 0 {
				_, err := fmt.Fprintf(out, "No runs from %s to %s.\n", start.Format(time.DateOnly), end.Format(time.DateOnly))
				return err
			}
			tw := tabwriter.NewWriter(out, 0, 2, 2, ' ', 0)
			_, _ = fmt.Fprintln(tw, "RUN\tRECIPE\tPROJECT\tMINUTES\tSESSIONS\tCREATED BY")
			total := 0
			for _, r := range rows {
				total += r.Minutes
				_, _ = fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%d\t%s\n", r.RunID, r.Recipe, r.ProjectID, r.Minutes, r.Sessions, r.CreatedBy)
			}
			if err := tw.Flush(); err != nil {
				return err
			}
			_, err = fmt.Fprintf(out, "%s, %d minutes from %s to %s.\n", plural(len(rows), "run"), total, start.Format(time.DateOnly), end.Format(time.DateOnly))
			return err
		}),
	}
	cmd.Flags().StringVar(&from, "from", "", "Start of the range, a date or RFC 3339 time (default: 30 days ago)")
	cmd.Flags().StringVar(&to, "to", "", "End of the range, exclusive (default: now)")
	return cmd
}
