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
	"github.com/aoagents/agent-orchestrator/backend/pkg/modelvariants"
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
	// ConfiguredProviders and RunnableModels narrow a catalog that lists every known model.
	ConfiguredProviders []string `json:"configuredProviders,omitempty"`
	RunnableModels      []string `json:"runnableModels,omitempty"`
	Stale               bool     `json:"stale"`
	RefreshState        string   `json:"refreshState,omitempty"`
	RefreshError        string   `json:"refreshError,omitempty"`
	Warning             string   `json:"warning,omitempty"`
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
			_ = ctx.getJSON(cmd.Context(), "settings", &settings)
			list.Models = offeredAgentModels(list.agentModelCatalog, settings.HarnessDefaults[agent].DisabledModels)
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

// offeredAgentModels mirrors offeredCatalogModels in packages/shared/models:
// a step that would leave nothing to pick is skipped.
func offeredAgentModels(catalog agentModelCatalog, disabled []string) []agentModel {
	keep := func(models []agentModel, offered func(agentModel) bool) []agentModel {
		var out []agentModel
		for _, m := range models {
			if offered(m) {
				out = append(out, m)
			}
		}
		return out
	}
	models := catalog.Models
	usable := models
	if len(catalog.RunnableModels) > 0 {
		usable = keep(models, func(m agentModel) bool { return slices.Contains(catalog.RunnableModels, m.ID) })
	} else if len(catalog.ConfiguredProviders) > 0 {
		usable = keep(models, func(m agentModel) bool {
			return m.Provider == "" || slices.Contains(catalog.ConfiguredProviders, m.Provider)
		})
	}
	if len(usable) > 0 {
		models = usable
	}
	switchedOff := func(m agentModel) bool {
		return slices.Contains(disabled, m.ID) || len(m.Efforts) > 0 && !slices.ContainsFunc(m.Efforts, func(effort string) bool {
			return !slices.ContainsFunc(disabled, func(id string) bool {
				base, named, ok := modelvariants.Split(id)
				return ok && base == m.ID && named == effort
			})
		})
	}
	enabled := keep(models, func(m agentModel) bool { return !switchedOff(m) })
	if slices.ContainsFunc(enabled, func(m agentModel) bool { return m.UnavailableReason == "" }) {
		return enabled
	}
	return models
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
