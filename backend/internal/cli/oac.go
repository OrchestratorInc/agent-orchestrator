package cli

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/charmbracelet/x/term"
	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/pkg/oacfile"
)

const cloudOnlyAnnotation = "ao.cloudOnly"

// accountAnnotation marks a command that calls AO Cloud as the signed-in
// account (or AO_API_KEY): refused while AO_TOKEN is set, as --host is.
const accountAnnotation = "ao.account"

var oacPollInterval = 2 * time.Second

var oacNeedsPerson = map[string]bool{
	oacfile.CodePlanStale: true, oacfile.CodePlanFileMismatch: true, oacfile.CodePlanNotApplicable: true,
	oacfile.CodeProtected: true, oacfile.CodeExistsUnmanaged: true, oacfile.CodeManagedByOther: true,
	oacfile.CodeApplyInProgress: true, oacfile.CodeOrgAdminRequired: true,
	oacfile.CodeComputerBusy: true, oacfile.CodeComputerProtected: true, oacfile.CodeManagedByFile: true,
}

var oacStdinIsTerminal = func(in io.Reader) bool {
	file, ok := in.(*os.File)
	return ok && term.IsTerminal(file.Fd())
}

func (c *commandContext) cloudCommand(cmd *cobra.Command) *cobra.Command {
	if cmd.Annotations == nil {
		cmd.Annotations = map[string]string{}
	}
	cmd.Annotations[cloudOnlyAnnotation] = "true"
	cmd.Annotations[accountAnnotation] = "true"
	cmd.Flags().StringVar(&c.org, "org", "", "The Orchestrator Cloud organization to use, by ID, slug or name (default: the desktop's active organization)")
	return cmd
}

// cloudResult is cloudCall for an endpoint that answers with a body: an empty
// or null answer is an error, never a result.
func (c *commandContext) cloudResult(ctx context.Context, method, rel string, body any, idempotencyKey string, out any) error {
	var raw json.RawMessage
	if err := c.cloudCall(ctx, method, rel, body, idempotencyKey, &raw); err != nil {
		return err
	}
	if trimmed := strings.TrimSpace(string(raw)); trimmed == "" || trimmed == "null" {
		return fmt.Errorf("AO Cloud answered %s %s with no result; try again", method, strings.SplitN(rel, "?", 2)[0])
	}
	return json.Unmarshal(raw, out)
}

func oacError(err error) error {
	var apiErr apiResponseError
	if errors.As(err, &apiErr) && oacNeedsPerson[apiErr.ErrorBody.Code] {
		return exitError{code: exitNeedsInput, err: err}
	}
	return err
}

func readOACFile(path string) (string, []byte, error) {
	if strings.TrimSpace(path) == "" {
		cwd, err := os.Getwd()
		if err != nil {
			return "", nil, err
		}
		if path = oacfile.Discover(cwd); path == "" {
			return "", nil, usageError{errors.New("no orchestrator file (orchestrator.yaml, orchestrator.yml or orchestrator.json) here or above it up to the repository root; pass -f FILE, or write one with `ao export --all --out orchestrator.yaml`")}
		}
	}
	data, err := readBoundedOACFile(path)
	if err != nil {
		return "", nil, usageError{err}
	}
	return path, data, nil
}

// readBoundedOACFile reads at most one byte past the size an orchestrator
// file may have, so a huge file is refused without reading all of it.
func readBoundedOACFile(path string) ([]byte, error) {
	file, err := os.Open(path) // #nosec G304 -- the orchestrator file the user names.
	if err != nil {
		return nil, fmt.Errorf("read the orchestrator file: %w", err)
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, int64(oacfile.MaxFileBytes)+1))
	if err != nil {
		return nil, fmt.Errorf("read the orchestrator file: %w", err)
	}
	if len(data) > oacfile.MaxFileBytes {
		return nil, fmt.Errorf("%s is larger than %d KiB", path, oacfile.MaxFileBytes>>10)
	}
	return data, nil
}

func printProblems(w io.Writer, file string, problems oacfile.Problems) error {
	for _, p := range problems {
		if _, err := fmt.Fprintln(w, p.Format(file)); err != nil {
			return err
		}
	}
	return nil
}

func problemsOrEmpty(ps oacfile.Problems) oacfile.Problems {
	if ps == nil {
		return oacfile.Problems{}
	}
	return ps
}

func countWord(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return fmt.Sprintf("%d %ss", n, noun)
}

type oacValidation struct {
	File     string           `json:"file"`
	Valid    bool             `json:"valid"`
	Problems oacfile.Problems `json:"problems"`
}

func (c *commandContext) reportValidation(cmd *cobra.Command, path string, problems oacfile.Problems, asJSON bool) error {
	res := oacValidation{File: path, Valid: problems.Errors() == 0, Problems: problemsOrEmpty(problems)}
	out := cmd.OutOrStdout()
	if asJSON {
		if err := writeJSON(out, res); err != nil {
			return err
		}
	} else {
		if err := printProblems(out, path, problems); err != nil {
			return err
		}
		summary := path + ": valid"
		if !res.Valid {
			summary = fmt.Sprintf("%s: %s", path, countWord(problems.Errors(), "error"))
		}
		if w := problems.Warnings(); w > 0 {
			summary += ", " + countWord(w, "warning")
		}
		if _, err := fmt.Fprintln(out, summary+"."); err != nil {
			return err
		}
	}
	if !res.Valid {
		return quietExitError{code: 2}
	}
	return nil
}

func newValidateCommand(ctx *commandContext) *cobra.Command {
	var file string
	var offline, asJSON bool
	cmd := &cobra.Command{
		Use:   "validate",
		Short: "Check an orchestrator file (orchestrator.yaml)",
		Long: "Check an orchestrator file: its shape, then, unless --offline, what needs AO Cloud (members, granted repositories, harnesses, sizes).\n\n" +
			"Exit codes: 0 valid (warnings allowed), 2 invalid. The file is found by walking up to the repository root; -f names another.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			path, data, err := readOACFile(file)
			if err != nil {
				return err
			}
			if offline {
				_, problems := oacfile.Validate(filepath.Base(path), data)
				return ctx.reportValidation(cmd, path, problems, asJSON)
			}
			var res struct {
				Problems *oacfile.Problems `json:"problems"`
			}
			if err := ctx.cloudResult(cmd.Context(), http.MethodPost, "/oac/validate", map[string]string{"file": string(data), "fileName": filepath.Base(path)}, "", &res); err != nil {
				return oacError(err)
			}
			if res.Problems == nil {
				return errors.New("AO Cloud answered the validation without its problems; try again")
			}
			return ctx.reportValidation(cmd, path, *res.Problems, asJSON)
		},
	}
	cmd.Flags().StringVarP(&file, "file", "f", "", "The orchestrator file (default: orchestrator.yaml found from here up to the repository root)")
	cmd.Flags().BoolVar(&offline, "offline", false, "Check only what needs no AO Cloud: shape, values and references inside the file")
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}

func newSchemaCommand(ctx *commandContext) *cobra.Command {
	var remote, asJSON bool
	cmd := &cobra.Command{
		Use:   "schema",
		Short: "Print the JSON Schema of the orchestrator file",
		Long:  "Print the JSON Schema (draft 2020-12) of orchestrator.yaml, as embedded in this ao. --remote fetches the one AO Cloud serves. Point an editor at it with the first line `# yaml-language-server: $schema=" + oacfile.SchemaURL + "`.",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			schema := oacfile.Schema()
			if remote {
				root, err := cloudKeyRoot()
				if err != nil {
					return err
				}
				req, err := http.NewRequestWithContext(cmd.Context(), http.MethodGet, root+"/api/cloud/v1/oac/schema", http.NoBody)
				if err != nil {
					return err
				}
				resp, err := ctx.cloudClient().Do(req) // #nosec G704 -- the configured AO Cloud address.
				if err != nil {
					return cloudFailure(err)
				}
				defer func() { _ = resp.Body.Close() }()
				data, err := io.ReadAll(io.LimitReader(resp.Body, maxRawResponseBytes))
				if err != nil {
					return err
				}
				if resp.StatusCode != http.StatusOK {
					return cloudFailure(newCloudError(resp.StatusCode, data))
				}
				schema = data
			}
			if !json.Valid(schema) {
				return errors.New("the schema is not valid JSON")
			}
			out := cmd.OutOrStdout()
			if _, err := out.Write(schema); err != nil {
				return err
			}
			if len(schema) > 0 && schema[len(schema)-1] != '\n' {
				_, err := fmt.Fprintln(out)
				return err
			}
			return nil
		},
	}
	cmd.Flags().BoolVar(&remote, "remote", false, "Fetch the schema AO Cloud serves instead of the embedded one")
	ctx.bindJSON(cmd, &asJSON)
	ctx.cloudCommand(cmd)
	// The schema is public: no account is used to read it.
	delete(cmd.Annotations, accountAnnotation)
	return cmd
}

type oacPlanFlags struct {
	file         string
	prune        bool
	allowDestroy bool
	refreshOnly  bool
	markdown     bool
	verbose      bool
	asJSON       bool
}

func (c *commandContext) createOACPlan(ctx context.Context, path string, data []byte, f oacPlanFlags) (*oacfile.Plan, error) {
	body := map[string]any{"file": string(data), "fileName": filepath.Base(path), "prune": f.prune, "allowDestroy": f.allowDestroy, "refreshOnly": f.refreshOnly}
	rel := "/oac/plans"
	if f.verbose {
		rel += "?verbose=true"
	}
	var plan oacfile.Plan
	if err := c.cloudResult(ctx, http.MethodPost, rel, body, "", &plan); err != nil {
		return nil, err
	}
	return &plan, nil
}

func fileInvalidProblems(err error) (oacfile.Problems, bool) {
	var apiErr apiResponseError
	if !errors.As(err, &apiErr) || apiErr.ErrorBody.Code != oacfile.CodeFileInvalid {
		return nil, false
	}
	var details struct {
		Problems oacfile.Problems `json:"problems"`
	}
	_ = json.Unmarshal(apiErr.ErrorBody.Details, &details)
	return details.Problems, true
}

func (c *commandContext) planFailure(cmd *cobra.Command, path string, err error, asJSON bool) error {
	if problems, invalid := fileInvalidProblems(err); invalid {
		if problems.Errors() == 0 {
			// AO Cloud said the file is invalid without saying where: its own message is all there is.
			return exitError{code: 2, err: err}
		}
		return c.reportValidation(cmd, path, problems, asJSON)
	}
	return oacError(err)
}

func planAdopts(p *oacfile.Plan) int {
	n := 0
	for _, change := range p.Changes {
		if change.Action == oacfile.ActionAdopt {
			n++
		}
	}
	return n
}

func planExit(p *oacfile.Plan) error {
	if p.Errors.Errors() > 0 || p.Status == oacfile.PlanInvalid || p.Status == oacfile.PlanBlocked {
		for _, problem := range p.Errors {
			if oacNeedsPerson[problem.Code] {
				return quietExitError{code: exitNeedsInput}
			}
		}
		return quietExitError{code: 2}
	}
	if !p.Options.RefreshOnly && p.HasChanges() {
		return quietExitError{code: exitPendingChanges}
	}
	return nil
}

func (c *commandContext) printPlan(w io.Writer, p *oacfile.Plan, markdown bool) error {
	if markdown {
		_, err := io.WriteString(w, oacfile.RenderMarkdown(p))
		return err
	}
	if _, err := io.WriteString(w, oacfile.RenderText(p)); err != nil {
		return err
	}
	if p.Applicable() && (p.HasChanges() || planAdopts(p) > 0) {
		_, err := fmt.Fprintf(w, "\nSaved as plan %s. Apply exactly this with: ao apply %s\n", p.ID, p.ID)
		return err
	}
	return nil
}

type oacLastPlan struct {
	PlanID    string    `json:"planId"`
	Set       string    `json:"set"`
	OrgID     string    `json:"orgId"`
	File      string    `json:"file"`
	FileHash  string    `json:"fileHash"`
	CreatedAt time.Time `json:"createdAt"`
}

func oacLastPlanPath() (string, error) {
	cfg, err := config.Load()
	if err != nil {
		return "", err
	}
	return filepath.Join(cfg.DataDir, "oac-last-plan.json"), nil
}

func saveLastPlan(path string, p *oacfile.Plan) error {
	target, err := oacLastPlanPath()
	if err != nil {
		return err
	}
	abs, _ := filepath.Abs(path)
	data, err := json.Marshal(oacLastPlan{PlanID: p.ID, Set: p.Set, OrgID: p.OrgID, File: abs, FileHash: p.FileHash, CreatedAt: p.CreatedAt})
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	return writeFileAtomic(target, data)
}

func loadLastPlan() (oacLastPlan, error) {
	var last oacLastPlan
	target, err := oacLastPlanPath()
	if err != nil {
		return last, err
	}
	data, err := os.ReadFile(target) // #nosec G304 -- fixed file under the AO data dir.
	if err != nil || json.Unmarshal(data, &last) != nil || last.PlanID == "" {
		return last, usageError{errors.New("no plan saved on this machine; run `ao plan` first, or pass a plan id")}
	}
	return last, nil
}

func newPlanCommand(ctx *commandContext) *cobra.Command {
	var f oacPlanFlags
	cmd := &cobra.Command{
		Use:   "plan",
		Short: "Show what AO Cloud would change to match the orchestrator file",
		Long: "Send the orchestrator file to AO Cloud, which compares it with what exists and saves the result as a plan (pln_..., valid 7 days) that `ao apply pln_...` applies exactly.\n\n" +
			"Exit codes: 0 no changes (marking adopted resources as managed is not a change), 6 changes to apply, 2 an invalid file, 3 something a person must decide (a resource exists but is unmanaged, is managed by another file, or is protected).",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if f.markdown && f.asJSON {
				return usageError{errors.New("--markdown and --json cannot be used together")}
			}
			path, data, err := readOACFile(f.file)
			if err != nil {
				return err
			}
			plan, err := ctx.createOACPlan(cmd.Context(), path, data, f)
			if err != nil {
				return ctx.planFailure(cmd, path, err, f.asJSON)
			}
			if plan.Applicable() {
				if err := saveLastPlan(path, plan); err != nil {
					if _, werr := fmt.Fprintf(cmd.ErrOrStderr(), "Warning: could not save plan %s for `ao apply --last` (%v); apply it by id with `ao apply %s`.\n", plan.ID, err, plan.ID); werr != nil {
						return werr
					}
				}
			}
			out := cmd.OutOrStdout()
			if f.asJSON {
				if err := writeJSON(out, plan); err != nil {
					return err
				}
			} else if err := ctx.printPlan(out, plan, f.markdown); err != nil {
				return err
			}
			return planExit(plan)
		},
	}
	fl := cmd.Flags()
	fl.StringVarP(&f.file, "file", "f", "", "The orchestrator file (default: orchestrator.yaml found from here up to the repository root)")
	fl.BoolVar(&f.prune, "prune", false, "Delete managed resources the file no longer names, instead of releasing them")
	fl.BoolVar(&f.allowDestroy, "allow-destroy", false, "Allow replacing or deleting protected resources (projects, computers)")
	fl.BoolVar(&f.refreshOnly, "refresh-only", false, "Only report drift and unmanaged resources; the plan cannot be applied")
	fl.BoolVar(&f.markdown, "markdown", false, "Print the plan as Markdown, for a pull request")
	fl.BoolVar(&f.verbose, "verbose", false, "Also list resources that already match")
	ctx.bindJSON(cmd, &f.asJSON)
	return ctx.cloudCommand(cmd)
}

type oacApplyFlags struct {
	plan    oacPlanFlags
	yes     bool
	wait    bool
	timeout time.Duration
	last    bool
}

func staleRefusal(planID string, err error) error {
	var apiErr apiResponseError
	if !errors.As(err, &apiErr) || apiErr.ErrorBody.Code != oacfile.CodePlanStale {
		return oacError(err)
	}
	var details struct {
		RevisionNow int64 `json:"revisionNow"`
		LastApply   *struct {
			By string    `json:"by"`
			At time.Time `json:"at"`
		} `json:"lastApply"`
		Changed []string `json:"changed"`
	}
	_ = json.Unmarshal(apiErr.ErrorBody.Details, &details)
	msg := "Refused: plan " + planID + " is stale. AO Cloud changed since it was made"
	switch {
	case details.LastApply != nil && details.LastApply.By != "":
		msg += fmt.Sprintf(" (change %d by %s, %s)", details.RevisionNow, details.LastApply.By, details.LastApply.At.Local().Format("15:04"))
	case len(details.Changed) > 0:
		msg += " (" + strings.Join(details.Changed, ", ") + ")"
	}
	apiErr.ErrorBody.Message = msg + ". Run ao plan again."
	return exitError{code: exitNeedsInput, err: apiErr}
}

func (c *commandContext) confirmApply(cmd *cobra.Command, p *oacfile.Plan) error {
	if !oacStdinIsTerminal(cmd.InOrStdin()) {
		return exitError{code: exitNeedsInput, err: fmt.Errorf("ao apply needs a confirmation: run it in a terminal, pass --yes, or apply the reviewed plan by id with `ao apply %s`", p.ID)}
	}
	if _, err := fmt.Fprintf(cmd.ErrOrStderr(), "\nApply plan %s to %s? Only yes applies: ", p.ID, p.Set); err != nil {
		return err
	}
	line, _ := bufio.NewReader(cmd.InOrStdin()).ReadString('\n')
	if strings.TrimSpace(line) != "yes" {
		return errors.New("apply cancelled; nothing changed")
	}
	return nil
}

func (c *commandContext) followApply(cmd *cobra.Command, apply oacfile.Apply, timeout time.Duration, asJSON bool) error {
	progress := c.humanOut(cmd)
	seen := map[string]string{}
	deadline := c.deps.Now().Add(timeout)
	timedOut := func() error {
		if asJSON {
			_ = writeJSON(cmd.OutOrStdout(), apply)
		}
		return exitError{code: exitTimedOut, err: fmt.Errorf("apply %s is still running after %s; AO Cloud keeps applying it. Run `ao plan` later to see what is left", apply.ID, timeout)}
	}
	for {
		for _, step := range apply.Steps {
			state := string(step.Status)
			if step.Status == oacfile.StepRunning && step.Progress != "" {
				state = step.Progress + "..."
			}
			if step.Status == oacfile.StepPending || seen[step.ChangeID] == state {
				continue
			}
			seen[step.ChangeID] = state
			line := fmt.Sprintf("%s %s", step.Address, state)
			if step.ErrorCode != "" || step.Message != "" {
				line += ": " + strings.TrimSpace(step.ErrorCode+" "+step.Message)
			}
			if _, err := fmt.Fprintln(progress, line); err != nil {
				return err
			}
		}
		if apply.Done() {
			break
		}
		remaining := deadline.Sub(c.deps.Now())
		if remaining <= 0 {
			return timedOut()
		}
		c.deps.Sleep(min(oacPollInterval, remaining))
		if remaining = deadline.Sub(c.deps.Now()); remaining <= 0 {
			return timedOut()
		}
		// The status read ends with the wait; the apply itself goes on in AO Cloud.
		readCtx, cancel := context.WithTimeout(cmd.Context(), remaining)
		var next oacfile.Apply
		err := c.cloudResult(readCtx, http.MethodGet, "/oac/applies/"+url.PathEscape(apply.ID), nil, "", &next)
		expired := readCtx.Err() != nil && cmd.Context().Err() == nil
		cancel()
		if err != nil {
			if expired {
				return timedOut()
			}
			return err
		}
		apply = next
	}
	if asJSON {
		if err := writeJSON(cmd.OutOrStdout(), apply); err != nil {
			return err
		}
	}
	var failed, skipped, stale int
	for _, step := range apply.Steps {
		switch step.Status {
		case oacfile.StepFailed:
			failed++
		case oacfile.StepSkipped:
			skipped++
		case oacfile.StepStale:
			stale++
		}
	}
	if apply.Status == oacfile.ApplySucceeded {
		if !asJSON {
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "Apply %s succeeded: %s applied (%s, revision %d).\n", apply.ID, countWord(len(apply.Steps), "change"), apply.Set, apply.Revision)
			return err
		}
		return nil
	}
	if !asJSON {
		if _, err := fmt.Fprintf(cmd.OutOrStdout(), "Apply %s failed: %d failed, %d stale, %d skipped. Nothing was rolled back; run `ao plan` to see what is left.\n", apply.ID, failed, stale, skipped); err != nil {
			return err
		}
	}
	return quietExitError{code: 1}
}

func newApplyCommand(ctx *commandContext) *cobra.Command {
	var f oacApplyFlags
	cmd := &cobra.Command{
		Use:   "apply [PLAN_ID]",
		Short: "Apply a plan to AO Cloud",
		Long: "Apply exactly one plan. With a plan id (from `ao plan`), apply that plan; with -f also check that it was made from this file (CI apply on merge). Without one, plan the file, show the plan and ask for confirmation (or --yes).\n\n" +
			"Only organization owners and admins apply; an API key needs the manage level. Refused inside an AO session unless AO_API_KEY is set: agents plan, people and CI apply.\n\n" +
			"Exit codes: 0 applied or nothing to apply, 1 the apply failed, 3 refused (the plan is stale, the file differs, another apply runs, confirmation needed), 4 still running when --timeout ended, 5 refused by the key's level.",
		Args: usageArgs(cobra.MaximumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if ctx.fromSession != "" && strings.TrimSpace(os.Getenv(cloudKeyEnv)) == "" {
				return exitError{code: exitRefused, err: errors.New("ao apply is refused inside an AO session: agents plan, people and CI apply. Attach `ao plan --markdown` to a pull request for a person to apply, or set AO_API_KEY to a manage key")}
			}
			if len(args) == 1 && f.last {
				return usageError{errors.New("pass a plan id or --last, not both")}
			}
			var planID, expectHash string
			var plan *oacfile.Plan
			switch {
			case len(args) == 1 || f.last:
				planID = strings.TrimSpace(strings.Join(args, ""))
				if f.last {
					last, err := loadLastPlan()
					if err != nil {
						return err
					}
					planID = last.PlanID
					if err := ctx.matchLastPlanOrg(cmd.Context(), last.OrgID); err != nil {
						return err
					}
				}
				if !strings.HasPrefix(planID, "pln_") {
					return usageError{fmt.Errorf("%q is not a plan id (pln_...); run `ao plan` to make one", planID)}
				}
				if cmd.Flags().Changed("file") {
					_, data, err := readOACFile(f.plan.file)
					if err != nil {
						return err
					}
					expectHash = oacfile.FileHash(data)
				}
			default:
				path, data, err := readOACFile(f.plan.file)
				if err != nil {
					return err
				}
				if plan, err = ctx.createOACPlan(cmd.Context(), path, data, f.plan); err != nil {
					return ctx.planFailure(cmd, path, err, f.plan.asJSON)
				}
				if err := ctx.printPlan(ctx.humanOut(cmd), plan, false); err != nil {
					return err
				}
				blocked := !plan.Applicable()
				if blocked || !plan.HasChanges() && planAdopts(plan) == 0 {
					if f.plan.asJSON {
						if err := writeJSON(cmd.OutOrStdout(), plan); err != nil {
							return err
						}
					}
					if blocked {
						return planExit(plan)
					}
					return nil
				}
				if !f.yes {
					if err := ctx.confirmApply(cmd, plan); err != nil {
						return err
					}
				}
				planID, expectHash = plan.ID, plan.FileHash
			}
			body := map[string]any{"planId": planID}
			if expectHash != "" {
				body["expectFileHash"] = expectHash
			}
			var apply oacfile.Apply
			if err := ctx.cloudResult(cmd.Context(), http.MethodPost, "/oac/applies", body, "ao-apply-"+planID, &apply); err != nil {
				return staleRefusal(planID, err)
			}
			if apply.ID == "" {
				return fmt.Errorf("AO Cloud accepted plan %s without naming the apply; run `ao plan` to see what is left", planID)
			}
			if !f.wait {
				if f.plan.asJSON {
					return writeJSON(cmd.OutOrStdout(), apply)
				}
				_, err := fmt.Fprintf(cmd.OutOrStdout(), "Applying plan %s as %s. Run `ao plan` later to see what is left.\n", planID, apply.ID)
				return err
			}
			return ctx.followApply(cmd, apply, f.timeout, f.plan.asJSON)
		},
	}
	fl := cmd.Flags()
	fl.StringVarP(&f.plan.file, "file", "f", "", "The orchestrator file; with a plan id, the apply is refused unless the plan was made from this file")
	fl.BoolVar(&f.yes, "yes", false, "Apply without asking (needed without a terminal)")
	fl.BoolVar(&f.plan.prune, "prune", false, "Without a plan id: delete managed resources the file no longer names")
	fl.BoolVar(&f.plan.allowDestroy, "allow-destroy", false, "Without a plan id: allow replacing or deleting protected resources")
	fl.BoolVar(&f.wait, "wait", true, "Follow the apply until it ends")
	fl.DurationVar(&f.timeout, "timeout", 60*time.Minute, "How long --wait follows the apply")
	fl.BoolVar(&f.last, "last", false, "Apply the last plan `ao plan` saved on this machine")
	ctx.bindJSON(cmd, &f.plan.asJSON)
	return ctx.cloudCommand(cmd)
}

// matchLastPlanOrg applies a saved plan in the organization it was made in:
// that is the default, and another --org is refused.
func (c *commandContext) matchLastPlanOrg(ctx context.Context, orgID string) error {
	if orgID == "" {
		return nil
	}
	if strings.TrimSpace(c.org) == "" {
		c.org = orgID
		return nil
	}
	account, err := c.cloudLogin(ctx, false)
	if err != nil {
		return err
	}
	if account.orgID != orgID {
		return usageError{fmt.Errorf("the last plan was made in organization %s, not the one --org %q names; drop --org, or run `ao plan` there", orgID, c.org)}
	}
	return nil
}

var exportTypes = []string{"project", "image", "computer", "orchestrator", "automation"}

func parseResourceArgs(typ, name string) (oacfile.Address, error) {
	if !slices.Contains(exportTypes, typ) {
		return oacfile.Address{}, usageError{fmt.Errorf("unknown resource type %q; use one of %s", typ, strings.Join(exportTypes, ", "))}
	}
	if strings.TrimSpace(name) == "" {
		return oacfile.Address{}, usageError{errors.New("name the resource")}
	}
	return oacfile.Address{Type: oacfile.Type(typ), Name: name}, nil
}

type oacExport struct {
	File     string           `json:"file"`
	Warnings oacfile.Problems `json:"warnings"`
}

func (c *commandContext) exportOAC(ctx context.Context, body map[string]any) (oacExport, error) {
	var res oacExport
	if err := c.cloudResult(ctx, http.MethodPost, "/oac/export", body, "", &res); err != nil {
		return res, oacError(err)
	}
	if strings.TrimSpace(res.File) == "" {
		return res, errors.New("AO Cloud exported an empty file; nothing was written")
	}
	res.Warnings = problemsOrEmpty(res.Warnings)
	return res, nil
}

func (c *commandContext) defaultExportSet(ctx context.Context) (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}
	path := oacfile.Discover(cwd)
	if path == "" {
		return "", nil
	}
	data, err := readBoundedOACFile(path)
	if err != nil {
		return "", usageError{fmt.Errorf("%w; pass --set NAME or --all", err)}
	}
	f, _ := oacfile.Parse(filepath.Base(path), data)
	if f == nil || f.Metadata.Name == "" {
		return "", nil
	}
	var res struct {
		Sets []struct {
			Name string `json:"name"`
		} `json:"sets"`
	}
	if err := c.cloudResult(ctx, http.MethodGet, "/oac/sets", nil, "", &res); err != nil {
		return "", oacError(err)
	}
	for _, s := range res.Sets {
		if s.Name == f.Set() {
			return s.Name, nil
		}
	}
	return "", nil
}

// replaceOACFile writes data beside path and then puts it in path's place, so
// a write that fails leaves the file as it was. It keeps the file's mode, and
// through a symlink it replaces the file the link points at.
func replaceOACFile(path string, data []byte) error {
	if target, err := filepath.EvalSymlinks(path); err == nil {
		path = target
	}
	mode := os.FileMode(0o644)
	if info, err := os.Stat(path); err == nil {
		mode = info.Mode().Perm()
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer func() { _ = os.Remove(name) }() // a no-op once renamed
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Chmod(name, mode); err != nil {
		return err
	}
	return os.Rename(name, path)
}

// createOACFile writes a new file at path and refuses one that exists, even
// one made after the caller looked.
func createOACFile(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644) // #nosec G302 G304 -- a new orchestrator file the user names; it holds no secrets.
	if errors.Is(err, os.ErrExist) {
		return usageError{fmt.Errorf("%s exists; pass --force to overwrite it or --merge to write into it", path)}
	}
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		_ = os.Remove(path)
	}
	return err
}

// editOACFile merges exported into the file at path as it is now, and writes
// the result only if nobody changed the file while it was merged.
func editOACFile(path string, merge func(existing []byte) ([]byte, error)) error {
	before, err := readBoundedOACFile(path)
	if err != nil {
		return usageError{err}
	}
	merged, err := merge(before)
	if err != nil {
		return err
	}
	now, err := readBoundedOACFile(path)
	if err != nil {
		return err
	}
	if !bytes.Equal(before, now) {
		return exitError{code: exitNeedsInput, err: fmt.Errorf("%s changed while it was being updated; nothing was written. Run the command again", path)}
	}
	return replaceOACFile(path, merged)
}

func newExportCommand(ctx *commandContext) *cobra.Command {
	var set, out, source, format string
	var all, force, merge, asJSON bool
	cmd := &cobra.Command{
		Use:   "export [TYPE NAME]",
		Short: "Write what AO Cloud has as an orchestrator file",
		Long: "Write AO Cloud's projects, images, computers, orchestrators and automations as an orchestrator file. Resources no file manages carry adopt: true, so the first `ao plan` of the result changes nothing.\n\n" +
			"With TYPE NAME, export one resource. --set exports what one file manages; --all everything you can see (the default when no file of this repository has been applied). --merge writes into the existing file, keeping its comments and x- keys.",
		Args: usageArgs(func(_ *cobra.Command, args []string) error {
			if len(args) != 0 && len(args) != 2 {
				return errors.New("pass TYPE NAME (such as computer qa-box), or nothing")
			}
			return nil
		}),
		RunE: func(cmd *cobra.Command, args []string) error {
			if merge && force {
				return usageError{errors.New("--merge and --force cannot be used together")}
			}
			body := map[string]any{}
			switch {
			case len(args) == 2 && (set != "" || all):
				return usageError{errors.New("pass TYPE NAME, --set or --all, not more than one")}
			case len(args) == 2:
				addr, err := parseResourceArgs(args[0], args[1])
				if err != nil {
					return err
				}
				body["addresses"] = []string{addr.String()}
			case set != "" && all:
				return usageError{errors.New("--set and --all cannot be used together")}
			case set != "":
				body["set"] = set
			case all:
				body["all"] = true
			default:
				current, err := ctx.defaultExportSet(cmd.Context())
				if err != nil {
					return err
				}
				if current != "" {
					body["set"] = current
				} else {
					body["all"] = true
				}
			}
			if source != "" {
				body["source"] = source
			}
			if format != "" {
				body["format"] = format
			}
			res, err := ctx.exportOAC(cmd.Context(), body)
			if err != nil {
				return err
			}
			target := out
			if merge {
				if format == "json" {
					return usageError{errors.New("--merge writes YAML files; drop --format json")}
				}
				if target == "" {
					cwd, err := os.Getwd()
					if err != nil {
						return err
					}
					if target = oacfile.Discover(cwd); target == "" {
						return usageError{errors.New("--merge needs an existing orchestrator file; pass --out FILE")}
					}
				}
				if strings.HasSuffix(target, ".json") {
					return usageError{errors.New("--merge writes YAML files; export to a new file with --out, or edit the JSON file by hand")}
				}
				if _, err := os.Stat(target); err != nil {
					return usageError{fmt.Errorf("--merge: %w", err)}
				}
				if err := editOACFile(target, func(existing []byte) ([]byte, error) {
					merged, _, err := mergeOACFile(existing, []byte(res.File), nil)
					return merged, err
				}); err != nil {
					return err
				}
			} else if target != "" {
				write := createOACFile
				if force {
					write = replaceOACFile
				}
				if err := write(target, []byte(res.File)); err != nil {
					return err
				}
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), struct {
					oacExport
					Path string `json:"path,omitempty"`
				}{res, target})
			}
			if err := printProblems(cmd.ErrOrStderr(), "AO Cloud", res.Warnings); err != nil {
				return err
			}
			if target != "" {
				_, err := fmt.Fprintf(cmd.OutOrStdout(), "Wrote %s. Check it with `ao plan`.\n", target)
				return err
			}
			_, err = io.WriteString(cmd.OutOrStdout(), res.File)
			return err
		},
	}
	fl := cmd.Flags()
	fl.StringVar(&set, "set", "", "Export what one orchestrator file manages: its metadata.name or oac:<name>")
	fl.BoolVar(&all, "all", false, "Export everything you can see")
	fl.StringVar(&out, "out", "", "Write to this file instead of standard output")
	fl.BoolVar(&force, "force", false, "Overwrite --out when it exists")
	fl.BoolVar(&merge, "merge", false, "Write the exported resources into the existing file (--out, or the one found from here), keeping its comments and x- keys")
	fl.StringVar(&source, "source", "", "live (default) or last-applied: the set's last applied file as it was written")
	fl.StringVar(&format, "format", "", "yaml (default) or json")
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}

func newAdoptCommand(ctx *commandContext) *cobra.Command {
	var file string
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "adopt TYPE NAME",
		Short: "Bring an existing AO Cloud resource under the orchestrator file",
		Long:  "Export one resource from AO Cloud and add it to the orchestrator file with adopt: true, keeping the file's comments and x- keys. A block already in the file only gains adopt: true. Then run `ao plan`: the next apply marks it as managed by the file.",
		Args:  usageArgs(cobra.ExactArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			addr, err := parseResourceArgs(args[0], args[1])
			if err != nil {
				return err
			}
			path, _, err := readOACFile(file)
			if err != nil {
				return err
			}
			if strings.HasSuffix(path, ".json") {
				return usageError{errors.New("ao adopt edits YAML files; add the block to the JSON file by hand from `ao export " + args[0] + " " + args[1] + "`")}
			}
			res, err := ctx.exportOAC(cmd.Context(), map[string]any{"addresses": []string{addr.String()}})
			if err != nil {
				return err
			}
			// The file is read after AO Cloud answers, so an edit saved meanwhile is kept.
			if err := editOACFile(path, func(existing []byte) ([]byte, error) {
				merged, added, err := mergeOACFile(existing, []byte(res.File), &addr)
				if err != nil {
					return nil, err
				}
				if !slices.Contains(added, addr) {
					return nil, fmt.Errorf("AO Cloud exported no %s %s; list what exists with `ao export --all`", addr.Type, addr.Name)
				}
				return merged, nil
			}); err != nil {
				return err
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), map[string]any{"file": path, "address": addr.String(), "adopt": true})
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "Added %s %s to %s with adopt: true. Run `ao plan` to see what the next apply changes.\n", addr.Type, addr.Name, path)
			return err
		},
	}
	cmd.Flags().StringVarP(&file, "file", "f", "", "The orchestrator file (default: orchestrator.yaml found from here up to the repository root)")
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}
