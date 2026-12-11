package cli

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"
)

// agentModelCatalog is the part of GET /agents/{agent}/models the CLI reads.
type agentModelCatalog struct {
	AgentID string `json:"agentId"`
	Models  []struct {
		ID                string `json:"id"`
		Label             string `json:"label"`
		IsDefault         bool   `json:"isDefault"`
		UnavailableReason string `json:"unavailableReason"`
	} `json:"models"`
	// RunnableModels, when set, are the only models a session can start on;
	// the rest of Models is for browsing.
	RunnableModels []string `json:"runnableModels"`
	Warning        string   `json:"warning"`
	// RefreshState is "refreshing" or "queued" while the daemon is still
	// loading the list, for example on its first read after a start.
	RefreshState string `json:"refreshState"`
	// RefreshError is why the daemon's last load failed, with RefreshState
	// "error". Models then holds the last list it loaded, if any.
	RefreshError string `json:"refreshError"`
}

// refreshFailed is the daemon's reason its last load of the list failed.
func (cat agentModelCatalog) refreshFailed() string {
	if cat.RefreshState != "error" {
		return ""
	}
	if reason := strings.TrimSpace(cat.RefreshError); reason != "" {
		return reason
	}
	return "the daemon could not load the list"
}

// loading reports a catalog the daemon has not filled in yet.
func (cat agentModelCatalog) loading() bool {
	return len(cat.Models) == 0 && (cat.RefreshState == "refreshing" || cat.RefreshState == "queued")
}

// agentModelsLoadWait bounds how long `ao agent models` waits for a list the
// daemon is still loading.
var agentModelsLoadWait = 20 * time.Second

// agentModel is one model as `ao agent models` reports it.
type agentModel struct {
	ID          string `json:"id"`
	Label       string `json:"label,omitempty"`
	Default     bool   `json:"default"`
	Usable      bool   `json:"usable"`
	Unavailable string `json:"unavailable,omitempty"`
}

// agentModelsResult is `ao agent models --json`.
type agentModelsResult struct {
	Agent   string       `json:"agent"`
	Models  []agentModel `json:"models"`
	Warning string       `json:"warning,omitempty"`
	// Loading is true when the daemon was still loading the list when the
	// wait ended; run the command again.
	Loading bool `json:"loading,omitempty"`
	// RefreshError is set when the daemon's last load of the list failed;
	// Models is then the last list it loaded, possibly empty.
	RefreshError string `json:"refreshError,omitempty"`
}

// fetchAgentModels reads an agent's model catalog for this account.
func (c *commandContext) fetchAgentModels(ctx context.Context, agent, projectID string) (agentModelCatalog, error) {
	path := "agents/" + url.PathEscape(agent) + "/models"
	if projectID != "" {
		path += "?projectId=" + url.QueryEscape(projectID)
	}
	var catalog agentModelCatalog
	err := c.getJSON(ctx, path, &catalog)
	return catalog, err
}

// models lists the catalog's models, marking which this account can start a
// session on, the agent's default first.
func (cat agentModelCatalog) models() []agentModel {
	var out []agentModel
	for _, m := range cat.Models {
		id := strings.TrimSpace(m.ID)
		if id == "" || slices.ContainsFunc(out, func(o agentModel) bool { return o.ID == id }) {
			continue
		}
		model := agentModel{ID: id, Label: strings.TrimSpace(m.Label), Default: m.IsDefault, Unavailable: strings.TrimSpace(m.UnavailableReason)}
		model.Usable = model.Unavailable == "" && (len(cat.RunnableModels) == 0 || slices.Contains(cat.RunnableModels, id))
		if model.Default {
			out = append([]agentModel{model}, out...)
			continue
		}
		out = append(out, model)
	}
	return out
}

// usable lists the ids of the models a session can start on, leaving out
// skip, the agent's default first.
func (cat agentModelCatalog) usable(skip string) []string {
	var ids []string
	for _, m := range cat.models() {
		if m.Usable && m.ID != skip {
			ids = append(ids, m.ID)
		}
	}
	return ids
}

func newAgentModelsCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "models <agent>",
		Short: "List the models an agent offers this account",
		Long: `List the models an agent offers this account, as its own model picker does,
its default first. A model marked usable can be picked; for the others the
reason is shown. An agent can also accept models it does not list. Pass a
model to ` + "`ao session switch <id> --model <model>`" + ` or set it as the
project's model with ` + "`ao project set-config <project> --model <model>`" + `.

A list the daemon is still loading, as on its first read after a start, is
waited for up to 20 seconds.`,
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			agent := strings.TrimSpace(args[0])
			// One budget covers the whole wait, request time included, so a
			// slow read cannot carry it past agentModelsLoadWait.
			loadCtx, cancel := context.WithTimeout(cmd.Context(), agentModelsLoadWait)
			defer cancel()
			catalog, err := ctx.fetchAgentModels(loadCtx, agent, "")
			for deadline := ctx.deps.Now().Add(agentModelsLoadWait); err == nil && catalog.loading() && ctx.deps.Now().Before(deadline) && loadCtx.Err() == nil; {
				ctx.deps.Sleep(time.Second)
				next, nextErr := ctx.fetchAgentModels(loadCtx, agent, "")
				if nextErr != nil && loadCtx.Err() != nil && cmd.Context().Err() == nil {
					// The budget ran out mid-read: report the list as still loading.
					break
				}
				catalog, err = next, nextErr
			}
			if err != nil {
				return err
			}
			res := agentModelsResult{Agent: agent, Models: catalog.models(), Warning: strings.TrimSpace(catalog.Warning), Loading: catalog.loading(), RefreshError: catalog.refreshFailed()}
			if res.Models == nil {
				res.Models = []agentModel{}
			}
			if asJSON {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			return writeAgentModels(cmd, res)
		},
	}
	cmd.Flags().BoolVar(&asJSON, "json", false, "Output as JSON")
	return cmd
}

func writeAgentModels(cmd *cobra.Command, res agentModelsResult) error {
	out := cmd.OutOrStdout()
	if res.Warning != "" {
		if _, err := fmt.Fprintf(out, "warning: %s\n", res.Warning); err != nil {
			return err
		}
	}
	if res.RefreshError != "" {
		line := fmt.Sprintf("could not load %s's model list: %s\n", res.Agent, res.RefreshError)
		if len(res.Models) > 0 {
			line = fmt.Sprintf("could not refresh %s's model list (%s); showing the last list it loaded.\n", res.Agent, res.RefreshError)
		}
		if _, err := io.WriteString(out, line); err != nil || len(res.Models) == 0 {
			return err
		}
	}
	if len(res.Models) == 0 && res.Loading {
		_, err := fmt.Fprintf(out, "%s's model list is still loading; run this again in a few seconds.\n", res.Agent)
		return err
	}
	if len(res.Models) == 0 {
		_, err := fmt.Fprintf(out, "%s lists no models.\n", res.Agent)
		return err
	}
	tw := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	if _, err := fmt.Fprintln(tw, "MODEL\tLABEL\tSTATUS"); err != nil {
		return err
	}
	for _, m := range res.Models {
		status := "usable"
		switch {
		case !m.Usable && m.Unavailable != "":
			status = "unavailable: " + m.Unavailable
		case !m.Usable:
			status = "not for sessions"
		}
		if m.Default {
			status += " (default)"
		}
		if _, err := fmt.Fprintf(tw, "%s\t%s\t%s\n", m.ID, m.Label, status); err != nil {
			return err
		}
	}
	return tw.Flush()
}
