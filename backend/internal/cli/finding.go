package cli

import (
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/pkg/orchestratorfindings"
)

func newFindingCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "finding",
		Short: "The inbox of problems found in a project, and what the user said to each (Orchestrator V2)",
		Long: "Scans (ao scan) and the orchestrator put what they find here. The same problem is kept once. A dismissed one comes back\n" +
			"only when it got worse, and after two dismissals of a kind that kind is only observed.",
	}
	var project string
	cmd.PersistentFlags().StringVarP(&project, "project", "p", "", "Orchestrator the findings belong to (default: this session's, or the current folder's)")

	path := func(cmd *cobra.Command, suffix string) (string, error) {
		p, err := ctx.resolveSpawnProject(cmd.Context(), project)
		return "projects/" + url.PathEscape(p.ID) + suffix, err
	}

	var add orchestratorfindings.AddRequest
	var severity string
	var addJSON bool
	addCmd := &cobra.Command{
		Use:     "add <title>",
		Short:   "Record a problem you found",
		Example: `  ao finding add --kind docs.outdated --severity low --link https://github.com/acme/web/blob/main/README.md "The README still describes the old setup"`,
		Args:    usageArgs(cobra.MinimumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !orchestratorfindings.ValidKind(add.Kind) {
				return usageError{errors.New("usage: --kind is required, in lowercase words joined by dots, such as docs.outdated")}
			}
			if add.Severity = orchestratorfindings.Severity(severity); !add.Severity.Valid() {
				return usageError{errors.New("usage: --severity must be critical, high, medium or low")}
			}
			add.Title = strings.Join(args, " ")
			target, err := path(cmd, "/findings")
			if err != nil {
				return err
			}
			var f orchestratorfindings.Finding
			if err := ctx.postJSON(cmd.Context(), target, add, &f); err != nil {
				return err
			}
			if addJSON {
				return writeJSON(cmd.OutOrStdout(), f)
			}
			return f.WriteChange(cmd.OutOrStdout())
		},
	}
	addCmd.Flags().StringVar(&add.Kind, "kind", "", "Kind of problem, such as docs.outdated (required)")
	addCmd.Flags().StringVar(&severity, "severity", string(orchestratorfindings.Medium), "critical, high, medium or low")
	addCmd.Flags().StringVar(&add.Detail, "detail", "", "What is wrong, in a sentence or two")
	addCmd.Flags().StringVar(&add.URL, "link", "", "Link to the evidence")
	addCmd.Flags().StringVar(&add.Action, "action", "", "What to do about it")
	addCmd.Flags().StringVar(&add.Key, "key", "", "Name that stays the same for as long as it is the same problem (default: the kind with the link or title)")
	ctx.bindJSON(addCmd, &addJSON)

	var status string
	var listJSON bool
	list := &cobra.Command{
		Use:   "list",
		Short: "List the open findings, the most important first, and count the held ones",
		Args:  usageArgs(cobra.NoArgs),
		RunE: func(cmd *cobra.Command, _ []string) error {
			if status != "all" && !slices.Contains(orchestratorfindings.Statuses, orchestratorfindings.Status(status)) {
				return usageError{errors.New("usage: --status must be open, held, accepted, dismissed, done or all")}
			}
			target, err := path(cmd, "/findings?status="+url.QueryEscape(status))
			if err != nil {
				return err
			}
			var res orchestratorfindings.List
			if err := ctx.getJSON(cmd.Context(), target, &res); err != nil {
				return err
			}
			if listJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			return res.WriteText(cmd.OutOrStdout(), status)
		},
	}
	list.Flags().StringVar(&status, "status", string(orchestratorfindings.Open), "open, held, accepted, dismissed, done or all")
	ctx.bindJSON(list, &listJSON)

	var showJSON bool
	show := &cobra.Command{
		Use:   "show <id>",
		Short: "Show one finding with its history",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			target, err := path(cmd, "/findings/"+url.PathEscape(args[0]))
			if err != nil {
				return err
			}
			var f orchestratorfindings.Finding
			if err := ctx.getJSON(cmd.Context(), target, &f); err != nil {
				return err
			}
			if showJSON {
				return writeJSON(cmd.OutOrStdout(), f)
			}
			return f.WriteText(cmd.OutOrStdout(), time.Local)
		},
	}
	ctx.bindJSON(show, &showJSON)

	// decide posts the user's decision on one finding and prints what became of it.
	decide := func(cmd *cobra.Command, id, action string, req any, asJSON bool) error {
		target, err := path(cmd, "/findings/"+url.PathEscape(id)+"/"+action)
		if err != nil {
			return err
		}
		var f orchestratorfindings.Dismissal
		if err := ctx.postJSON(cmd.Context(), target, req, &f); err != nil {
			return err
		}
		if asJSON {
			return writeJSON(cmd.OutOrStdout(), f)
		}
		return f.WriteChange(cmd.OutOrStdout())
	}

	var acceptance orchestratorfindings.AcceptRequest
	var acceptJSON bool
	accept := &cobra.Command{
		Use:   "accept <id> --worker <session> [--worker-host <name>]",
		Short: "Record that the user said yes and a worker started on it",
		Example: `  ao finding accept fnd_1a2b3c4d5e6f --worker ao-12
  ao finding accept fnd_1a2b3c4d5e6f --worker 0b9a6c1e-2f4d-4c8a-9e7b-5d3f1a2c4e6b --worker-host cloud`,
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			acceptance.WorkerID = strings.TrimSpace(acceptance.WorkerID)
			if acceptance.WorkerID == "" {
				return usageError{errors.New("usage: --worker is required: start the work first, then pass its session id")}
			}
			return decide(cmd, args[0], "accept", acceptance, acceptJSON)
		},
	}
	accept.Flags().StringVar(&acceptance.WorkerID, "worker", "", "Session id of the worker on it (required)")
	accept.Flags().StringVar(&acceptance.WorkerHost, "worker-host", "", "Where the worker runs, if not here: cloud, or the computer's name")
	ctx.bindJSON(accept, &acceptJSON)

	var dismissReason string
	var dismissJSON bool
	dismiss := &cobra.Command{
		Use:     "dismiss <id> --reason <text>",
		Short:   "Record that the user said no, and why",
		Example: `  ao finding dismiss fnd_1a2b3c4d5e6f --reason "That branch stays until the release"`,
		Args:    usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if strings.TrimSpace(dismissReason) == "" {
				return usageError{errors.New("usage: --reason is required: what the user said")}
			}
			return decide(cmd, args[0], "dismiss", orchestratorfindings.CloseRequest{Reason: dismissReason}, dismissJSON)
		},
	}
	dismiss.Flags().StringVar(&dismissReason, "reason", "", "What the user said (required)")
	ctx.bindJSON(dismiss, &dismissJSON)

	var doneReason string
	var doneJSON bool
	done := &cobra.Command{
		Use:   "done <id>",
		Short: "Close a finding that is fixed",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return decide(cmd, args[0], "done", orchestratorfindings.CloseRequest{Reason: doneReason}, doneJSON)
		},
	}
	done.Flags().StringVar(&doneReason, "reason", "", "How it was fixed")
	ctx.bindJSON(done, &doneJSON)

	var propose, observe string
	var kindsJSON bool
	kinds := &cobra.Command{
		Use:   "kinds",
		Short: "Show which kinds of findings are proposed and which are only observed, or change one",
		Example: `  ao finding kinds
  ao finding kinds --propose pr.inactive`,
		Args: usageArgs(cobra.NoArgs),
		RunE: func(cmd *cobra.Command, _ []string) error {
			var res orchestratorfindings.KindList
			kind, mode := propose, orchestratorfindings.Propose
			if observe != "" {
				kind, mode = observe, orchestratorfindings.Observe
			}
			target, err := path(cmd, "/finding-kinds")
			if err != nil {
				return err
			}
			if kind == "" {
				err = ctx.getJSON(cmd.Context(), target, &res)
			} else {
				res.Kinds = make([]orchestratorfindings.KindStatus, 1)
				err = ctx.postJSON(cmd.Context(), target+"/"+url.PathEscape(kind), orchestratorfindings.KindRequest{Mode: mode}, &res.Kinds[0])
			}
			if err != nil {
				return err
			}
			if kindsJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			return res.WriteText(cmd.OutOrStdout())
		},
	}
	kinds.Flags().StringVar(&propose, "propose", "", "Propose findings of this kind again, when the user asks for it")
	kinds.Flags().StringVar(&observe, "observe", "", "Stop proposing findings of this kind, when the user asks for it")
	kinds.MarkFlagsMutuallyExclusive("propose", "observe")
	ctx.bindJSON(kinds, &kindsJSON)

	cmd.AddCommand(addCmd, list, show, accept, dismiss, done, kinds)
	for _, sub := range cmd.Commands() {
		aliasOrchestratorFlag(sub.Flags())
	}
	return cmd
}

// scanTimeout outlasts the daemon's own budget for a scan, so that the daemon's error arrives.
const scanTimeout = 200 * time.Second

func newScanCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "scan",
		Short: "Look for work a project needs, without changing anything (Orchestrator V2)",
		Long: "To find vulnerable packages, run ao scan deps instead of npm audit, pnpm audit, govulncheck and the like, which an orchestrator's shell in Cloud refuses.\n" +
			"A scan only reads. It prints a short ranked list, and says so when the list is not complete.\n" +
			"With --record, what it found goes to the project's findings inbox (ao finding), and recorded findings it no longer sees are closed.",
	}
	var project string
	cmd.PersistentFlags().StringVarP(&project, "project", "p", "", "Orchestrator to scan for (default: this session's, or the current folder's)")
	for _, info := range orchestratorfindings.Scans {
		var record, asJSON bool
		scan := &cobra.Command{
			Use:   info.Name,
			Short: info.Short,
			Long:  info.Long,
			Args:  usageArgs(cobra.NoArgs),
			RunE: func(cmd *cobra.Command, _ []string) error {
				p, err := ctx.resolveSpawnProject(cmd.Context(), project)
				if err != nil {
					return err
				}
				var res orchestratorfindings.ScanReport
				path := "/api/v1/projects/" + url.PathEscape(p.ID) + "/scans/" + url.PathEscape(info.Name)
				if err := ctx.doJSONPathWithHeadersAndTimeout(cmd.Context(), http.MethodPost, path, orchestratorfindings.ScanRequest{Record: record}, &res, nil, scanTimeout); err != nil {
					return err
				}
				if asJSON {
					return writeJSON(cmd.OutOrStdout(), res)
				}
				return res.WriteText(cmd.OutOrStdout())
			},
		}
		scan.Flags().BoolVar(&record, "record", false, "Put what it finds in the findings inbox")
		ctx.bindJSON(scan, &asJSON)
		aliasOrchestratorFlag(scan.Flags())
		cmd.AddCommand(scan)
	}
	return cmd
}
