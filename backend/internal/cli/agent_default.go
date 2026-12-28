package cli

import (
	"fmt"
	"net/url"
	"sort"
	"strings"
	"text/tabwriter"

	"github.com/spf13/cobra"
)

// harnessDefaultDTO mirrors domain.HarnessDefault in GET /api/v1/settings.
type harnessDefaultDTO struct {
	DisabledModels []string `json:"disabledModels,omitempty"`
	DefaultModel   string   `json:"defaultModel,omitempty"`
	DefaultEffort  string   `json:"defaultEffort,omitempty"`
}

// standaloneDefaultDTO mirrors domain.StandaloneDefault.
type standaloneDefaultDTO struct {
	Agent  string `json:"agent"`
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
}

// agentDefaultsDTO is the part of GET /api/v1/settings these commands show.
type agentDefaultsDTO struct {
	HarnessDefaults   map[string]harnessDefaultDTO `json:"harnessDefaults,omitempty"`
	StandaloneDefault standaloneDefaultDTO         `json:"standaloneDefault"`
}

func newAgentDefaultCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "default",
		Short: "Show the default model per agent and the default for sessions without a project",
		Long: `Show the defaults new sessions start with when they name no model.

A session's model comes from, highest first: the model it is started with, its
project role's model, the standalone default (sessions without a project, on that
agent), then the agent's default model.`,
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var settings agentDefaultsDTO
			if err := ctx.getJSON(cmd.Context(), "settings", &settings); err != nil {
				return err
			}
			return writeAgentDefaults(cmd, settings, asJSON)
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	cmd.AddCommand(newAgentDefaultSetCommand(ctx), newAgentDefaultClearCommand(ctx), newAgentDefaultStandaloneCommand(ctx))
	return cmd
}

func newAgentDefaultSetCommand(ctx *commandContext) *cobra.Command {
	var model, effort string
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "set <agent>",
		Short: "Set the model (and effort) an agent's new sessions start with",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			body := map[string]string{}
			if cmd.Flags().Changed("model") {
				body["defaultModel"] = model
			}
			if cmd.Flags().Changed("effort") {
				body["defaultEffort"] = effort
			}
			if len(body) == 0 {
				return usageError{fmt.Errorf("pass --model, --effort, or both")}
			}
			return patchAgentDefault(cmd, ctx, args[0], body, asJSON)
		},
	}
	cmd.Flags().StringVar(&model, "model", "", "Default model id; empty clears it")
	cmd.Flags().StringVar(&effort, "effort", "", "Default effort where the agent takes one; empty clears it")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func newAgentDefaultClearCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "clear <agent>",
		Short: "Clear an agent's default model and effort",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return patchAgentDefault(cmd, ctx, args[0], map[string]string{"defaultModel": "", "defaultEffort": ""}, asJSON)
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func patchAgentDefault(cmd *cobra.Command, ctx *commandContext, agent string, body map[string]string, asJSON bool) error {
	var settings agentDefaultsDTO
	if err := ctx.patchJSON(cmd.Context(), "settings/harness-defaults/"+url.PathEscape(agent), body, &settings); err != nil {
		return err
	}
	return writeAgentDefaults(cmd, settings, asJSON)
}

func newAgentDefaultStandaloneCommand(ctx *commandContext) *cobra.Command {
	var value standaloneDefaultDTO
	var clearDefault, asJSON bool
	cmd := &cobra.Command{
		Use:   "standalone",
		Short: "Set the agent and model sessions without a project start with",
		Long: `Set the agent, model, and effort a session without a project starts with
when it names none. Without a standalone agent, the app keeps the last agent used.`,
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			value.Agent = strings.TrimSpace(value.Agent)
			if clearDefault && (cmd.Flags().Changed("model") || cmd.Flags().Changed("effort")) {
				return usageError{fmt.Errorf("--clear cannot be combined with --model or --effort")}
			}
			if clearDefault {
				value = standaloneDefaultDTO{}
			} else if value.Agent == "" {
				return usageError{fmt.Errorf("pass --agent, or --clear to remove the standalone default")}
			}
			var settings agentDefaultsDTO
			if err := ctx.putJSON(cmd.Context(), "settings/standalone-default", value, &settings); err != nil {
				return err
			}
			return writeAgentDefaults(cmd, settings, asJSON)
		},
	}
	cmd.Flags().StringVar(&value.Agent, "agent", "", "Agent id")
	cmd.Flags().StringVar(&value.Model, "model", "", "Model id; empty uses the agent's default model")
	cmd.Flags().StringVar(&value.Effort, "effort", "", "Effort where the agent takes one")
	cmd.Flags().BoolVar(&clearDefault, "clear", false, "Remove the standalone default")
	cmd.MarkFlagsMutuallyExclusive("clear", "agent")
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

func writeAgentDefaults(cmd *cobra.Command, settings agentDefaultsDTO, asJSON bool) error {
	if asJSON {
		return writeJSON(cmd.OutOrStdout(), settings)
	}
	tw := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
	orNone := func(value string) string {
		if value == "" {
			return "-"
		}
		return value
	}
	standalone := settings.StandaloneDefault
	if _, err := fmt.Fprintf(tw, "STANDALONE\t%s\t%s\t%s\n\n", orNone(standalone.Agent), orNone(standalone.Model), orNone(standalone.Effort)); err != nil {
		return err
	}
	if _, err := fmt.Fprintln(tw, "AGENT\tMODEL\tEFFORT"); err != nil {
		return err
	}
	agents := make([]string, 0, len(settings.HarnessDefaults))
	for agent, value := range settings.HarnessDefaults {
		if value.DefaultModel != "" || value.DefaultEffort != "" {
			agents = append(agents, agent)
		}
	}
	sort.Strings(agents)
	for _, agent := range agents {
		value := settings.HarnessDefaults[agent]
		if _, err := fmt.Fprintf(tw, "%s\t%s\t%s\n", agent, orNone(value.DefaultModel), orNone(value.DefaultEffort)); err != nil {
			return err
		}
	}
	return tw.Flush()
}
