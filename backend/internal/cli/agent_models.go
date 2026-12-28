package cli

import (
	"fmt"
	"net/url"
	"os"
	"slices"
	"strings"
	"text/tabwriter"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// agentModel mirrors ports.AgentModelInfo.
type agentModel struct {
	ID                string   `json:"id"`
	Label             string   `json:"label"`
	Provider          string   `json:"provider,omitempty"`
	IsDefault         bool     `json:"isDefault,omitempty"`
	Efforts           []string `json:"efforts,omitempty"`
	DefaultEffort     string   `json:"defaultEffort,omitempty"`
	UnavailableReason string   `json:"unavailableReason,omitempty"`
}

// agentModelCatalog mirrors the part of ports.AgentModelCatalog the CLI shows.
type agentModelCatalog struct {
	AgentID          string       `json:"agentId"`
	SelectionMode    string       `json:"selectionMode"`
	CustomModelEntry string       `json:"customModelEntry,omitempty"`
	Models           []agentModel `json:"models"`
	Stale            bool         `json:"stale"`
	RefreshState     string       `json:"refreshState,omitempty"`
	RefreshError     string       `json:"refreshError,omitempty"`
	Warning          string       `json:"warning,omitempty"`
}

// agentModelList is what `ao agent models --json` prints.
type agentModelList struct {
	agentModelCatalog
	CanReview bool `json:"canReview"`
}

func newAgentModelsCommand(ctx *commandContext) *cobra.Command {
	var project string
	var refresh, asJSON bool
	cmd := &cobra.Command{
		Use:   "models <agent>",
		Short: "List the models an agent offers, for ao spawn and ao review trigger",
		Long: `List the models one agent offers here: the list the app's model pickers show,
without the models switched off in Settings.

Pass an id to --model on "ao spawn" or "ao review trigger". Both read this same
list. --refresh asks the agent again instead of showing the saved list.`,
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			agent := strings.TrimSpace(args[0])
			if agent == "" {
				return usageError{fmt.Errorf("usage: agent is required")}
			}
			if project == "" {
				project = strings.TrimSpace(os.Getenv("AO_PROJECT_ID"))
			}
			path := "agents/" + url.PathEscape(agent) + "/models"
			query := ""
			if project != "" {
				query = "?" + url.Values{"projectId": {project}}.Encode()
			}
			list := agentModelList{CanReview: domain.ReviewerHarness(agent).IsKnown()}
			var err error
			if refresh {
				err = ctx.postJSON(cmd.Context(), path+"/refresh"+query, struct{}{}, &list.agentModelCatalog)
			} else {
				err = ctx.getJSON(cmd.Context(), path+query, &list.agentModelCatalog)
			}
			if err != nil {
				return err
			}
			var settings agentDefaultsDTO
			if err := ctx.getJSON(cmd.Context(), "settings", &settings); err == nil {
				disabled := settings.HarnessDefaults[agent].DisabledModels
				list.Models = slices.DeleteFunc(list.Models, func(m agentModel) bool { return slices.Contains(disabled, m.ID) })
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), list)
			}
			return writeAgentModels(cmd, agent, list)
		},
	}
	cmd.Flags().StringVar(&project, "project", "", "Project whose agent settings apply (default: this session's project)")
	cmd.Flags().BoolVar(&refresh, "refresh", false, "Ask the agent for its models again")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func writeAgentModels(cmd *cobra.Command, agent string, list agentModelList) error {
	out := cmd.OutOrStdout()
	if len(list.Models) == 0 {
		if _, err := fmt.Fprintf(out, "No models listed for %s.\n", agent); err != nil {
			return err
		}
	} else {
		tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
		if _, err := fmt.Fprintln(tw, "MODEL\tNAME\tEFFORT\tSTATUS"); err != nil {
			return err
		}
		for _, m := range list.Models {
			efforts := "-"
			if len(m.Efforts) > 0 {
				efforts = strings.Join(m.Efforts, ",")
			}
			status := "available"
			switch {
			case m.UnavailableReason != "":
				status = "unavailable: " + domain.CapSingleLine(m.UnavailableReason, 200)
			case m.IsDefault:
				status = "default"
			}
			if _, err := fmt.Fprintf(tw, "%s\t%s\t%s\t%s\n", m.ID, m.Label, efforts, status); err != nil {
				return err
			}
		}
		if err := tw.Flush(); err != nil {
			return err
		}
	}
	var notes []string
	if list.Stale {
		notes = append(notes, "This list may be out of date; run `ao agent models "+agent+" --refresh`.")
	}
	for _, problem := range []string{list.Warning, list.RefreshError} {
		if problem = domain.CapSingleLine(domain.SanitizeControlChars(problem), 300); problem != "" && !slices.Contains(notes, problem) {
			notes = append(notes, problem)
		}
	}
	if list.CustomModelEntry == "direct" {
		notes = append(notes, "Other model ids can be passed too; "+agent+" decides if it can run them.")
	}
	if !list.CanReview {
		notes = append(notes, agent+" cannot be used as a reviewer.")
	}
	for _, note := range notes {
		if _, err := fmt.Fprintln(out, note); err != nil {
			return err
		}
	}
	return nil
}
