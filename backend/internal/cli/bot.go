package cli

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/spf13/cobra"
)

// These DTOs mirror the daemon's bot API without importing controller types.
type botRoleDTO struct {
	Agent string `json:"agent,omitempty"`
}

type botSettingsDTO struct {
	Version           int        `json:"version,omitempty"`
	Worker            botRoleDTO `json:"worker,omitempty"`
	Orchestrator      botRoleDTO `json:"orchestrator,omitempty"`
	AutoReview        bool       `json:"autoReview,omitempty"`
	Rules             string     `json:"rules,omitempty"`
	AskBeforeSessions int        `json:"askBeforeSessions,omitempty"`
	Role              string     `json:"role,omitempty"`
	RoleDetail        string     `json:"roleDetail,omitempty"`
}

// botRoles are the values --role takes; the daemon checks them again.
var botRoles = []string{"orchestrator", "quick", "custom"}

// botRoleFlags checks --role and --role-detail.
func botRoleFlags(role, detail string) (string, string, error) {
	role = strings.ToLower(strings.TrimSpace(role))
	detail = strings.TrimSpace(detail)
	if role == "" {
		if detail != "" {
			return "", "", usageError{errors.New("--role-detail needs --role custom")}
		}
		return "", "", nil
	}
	if !slices.Contains(botRoles, role) {
		return "", "", usageError{fmt.Errorf("--role must be one of %s", strings.Join(botRoles, ", "))}
	}
	if role == "custom" && detail == "" {
		return "", "", usageError{errors.New("--role custom needs --role-detail describing the role")}
	}
	if role != "custom" && detail != "" {
		return "", "", usageError{errors.New("--role-detail is only for --role custom")}
	}
	return role, detail, nil
}

type botRepoDTO struct {
	ID            string    `json:"id"`
	Name          string    `json:"name"`
	Path          string    `json:"path"`
	OriginURL     string    `json:"originUrl,omitempty"`
	DefaultBranch string    `json:"defaultBranch,omitempty"`
	AddedAt       time.Time `json:"addedAt"`
}

type botDTO struct {
	ID            string         `json:"id"`
	Name          string         `json:"name"`
	Color         string         `json:"color"`
	Objective     string         `json:"objective,omitempty"`
	Settings      botSettingsDTO `json:"settings"`
	Runtime       string         `json:"runtime"`
	HomeSessionID string         `json:"homeSessionId,omitempty"`
	Repos         []botRepoDTO   `json:"repos"`
	CreatedAt     time.Time      `json:"createdAt"`
	UpdatedAt     time.Time      `json:"updatedAt"`
}

type botEnvelopeDTO struct {
	Bot botDTO `json:"bot"`
}

type botListDTO struct {
	Bots []botDTO `json:"bots"`
}

type botRepoRequestDTO struct {
	Path string `json:"path"`
}

type botCreateDTO struct {
	Name      string              `json:"name"`
	Color     string              `json:"color,omitempty"`
	Objective string              `json:"objective,omitempty"`
	Settings  *botSettingsDTO     `json:"settings,omitempty"`
	Repos     []botRepoRequestDTO `json:"repos,omitempty"`
}

func newBotCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:     "bot",
		Aliases: []string{"bots"},
		Short:   "Create, list, show and delete bots",
		Long: "A bot is a standing assistant with its own repos and a home chat session.\n" +
			"Bots have no project. Deleting a bot stops its sessions and removes its folder, keeping any session folder with uncommitted changes; bots are never archived.",
	}
	cmd.AddCommand(newBotListCommand(ctx), newBotCreateCommand(ctx), newBotShowCommand(ctx), newBotDeleteCommand(ctx))
	// TODO(bots): a command that asks a bot to do something (it calls the bot
	// service's Invoke) belongs here with the external and @-tag invocation
	// work. Until then the bot's own chat is its only caller.
	return cmd
}

func newBotListCommand(ctx *commandContext) *cobra.Command {
	var jsonOutput bool
	cmd := &cobra.Command{
		Use:     "ls",
		Aliases: []string{"list"},
		Short:   "List bots",
		Args:    usageArgs(cobra.NoArgs),
		RunE: func(cmd *cobra.Command, _ []string) error {
			var res botListDTO
			if err := ctx.getJSON(cmd.Context(), "bots", &res); err != nil {
				return err
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			if len(res.Bots) == 0 {
				_, err := fmt.Fprintln(cmd.OutOrStdout(), "no bots")
				return err
			}
			writer := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
			_, _ = fmt.Fprintln(writer, "ID\tNAME\tREPOS\tHOME SESSION")
			for _, bot := range res.Bots {
				_, _ = fmt.Fprintf(writer, "%s\t%s\t%s\t%s\n", bot.ID, bot.Name, botRepoNames(bot.Repos), orDash(bot.HomeSessionID))
			}
			return writer.Flush()
		},
	}
	cmd.Flags().BoolVar(&jsonOutput, "json", false, "Print JSON")
	return cmd
}

func newBotCreateCommand(ctx *commandContext) *cobra.Command {
	var repos []string
	var objective, color, agent, workerAgent, role, roleDetail string
	var jsonOutput bool
	cmd := &cobra.Command{
		Use:   "create <name>",
		Short: "Create a bot and start its home session",
		Long: "Create a bot with its repos and start its home chat session.\n\n" +
			"--repo takes the path of a local git repository and can be repeated. Workers name a repo by its folder name with `ao spawn --repo`.\n" +
			"--agent is the agent for the home session and for workers; --worker-agent overrides it for workers. One of them is required.\n" +
			"--role is how the bot works: orchestrator (plans and coordinates long-running work across its repos), quick (small tasks, one worker each) or custom. Without it the bot picks how to work per message. " +
			"--role-detail is the text of a custom role.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			name := strings.TrimSpace(args[0])
			if name == "" {
				return usageError{errors.New("bot name is required")}
			}
			home, err := knownAgentFlag(agent)
			if err != nil {
				return err
			}
			worker, err := knownAgentFlag(workerAgent)
			if err != nil {
				return err
			}
			if home == "" && worker == "" {
				return usageError{errors.New("--agent or --worker-agent is required: a bot needs an agent to start its home session")}
			}
			role, roleDetail, err := botRoleFlags(role, roleDetail)
			if err != nil {
				return err
			}
			body := botCreateDTO{Name: name, Color: strings.TrimSpace(color), Objective: objective}
			settings := botSettingsDTO{Orchestrator: botRoleDTO{Agent: home}, Worker: botRoleDTO{Agent: home}, Role: role, RoleDetail: roleDetail}
			if worker != "" {
				settings.Worker.Agent = worker
			}
			body.Settings = &settings
			for _, raw := range repos {
				path := strings.TrimSpace(raw)
				if path == "" {
					return usageError{errors.New("--repo needs a path")}
				}
				abs, err := filepath.Abs(path)
				if err != nil {
					return usageError{fmt.Errorf("--repo %s: %w", raw, err)}
				}
				body.Repos = append(body.Repos, botRepoRequestDTO{Path: abs})
			}
			var res botEnvelopeDTO
			// Creating a bot starts its home session, so it can take as long as a spawn.
			if err := ctx.postSetupJSON(cmd.Context(), "bots", body, &res); err != nil {
				return err
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), res)
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "created bot %s %q (home session %s, repos: %s)\n", res.Bot.ID, res.Bot.Name, orDash(res.Bot.HomeSessionID), botRepoNames(res.Bot.Repos))
			return err
		},
	}
	f := cmd.Flags()
	f.StringArrayVar(&repos, "repo", nil, "Path of a local git repository the bot works on (repeatable)")
	f.StringVar(&objective, "objective", "", "What the bot is for")
	f.StringVar(&role, "role", "", "How the bot works: orchestrator, quick or custom (default: picks per message)")
	f.StringVar(&roleDetail, "role-detail", "", "The text of a custom role (needs --role custom)")
	f.StringVar(&color, "color", "", "Color token, for example violet (default: blue)")
	f.StringVar(&agent, "agent", "", "Agent for the home session and workers, for example claude-code")
	f.StringVar(&workerAgent, "worker-agent", "", "Agent for workers when it differs from --agent")
	f.BoolVar(&jsonOutput, "json", false, "Print JSON")
	return cmd
}

func newBotShowCommand(ctx *commandContext) *cobra.Command {
	var jsonOutput bool
	cmd := &cobra.Command{
		Use:   "show <bot>",
		Short: "Show a bot's settings and repos (by id or name)",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			bot, err := ctx.resolveBot(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			if jsonOutput {
				return writeJSON(cmd.OutOrStdout(), botEnvelopeDTO{Bot: bot})
			}
			return writeBot(cmd, bot)
		},
	}
	cmd.Flags().BoolVar(&jsonOutput, "json", false, "Print JSON")
	return cmd
}

func newBotDeleteCommand(ctx *commandContext) *cobra.Command {
	var yes bool
	cmd := &cobra.Command{
		Use:   "delete <bot>",
		Short: "Delete a bot: stop its sessions, remove its folder, then the bot",
		Long: "Delete a bot by id or name. Every session of the bot is stopped (home session first), " +
			"the bot's folder under the data directory is removed, then the bot and its repo list. " +
			"As when archiving a session, a session folder with uncommitted changes is kept, inside the bot's folder. " +
			"The sessions stay in history and branches stay in your repos. Bots are never archived. " +
			"The bot disappears at once; stopping its sessions and removing its folder finish in the background.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			bot, err := ctx.resolveBot(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			if !yes {
				confirmed, err := confirmTyped(cmd, fmt.Sprintf("Delete bot %s (%s), stop its sessions and remove its folder? Type yes to confirm: ", bot.Name, bot.ID))
				if err != nil {
					return err
				}
				if !confirmed {
					_, err := fmt.Fprintln(out, "aborted")
					return err
				}
			}
			// Deleting stops every session of the bot, so it can take as long as a spawn.
			if err := ctx.doJSONPathWithHeadersAndTimeout(cmd.Context(), http.MethodDelete, "/api/v1/bots/"+url.PathEscape(bot.ID), nil, nil, nil, 0); err != nil {
				return err
			}
			_, err = fmt.Fprintf(out, "deleted bot %s %q; its sessions are stopping in the background (session folders with uncommitted changes, if any, are kept)\n", bot.ID, bot.Name)
			return err
		},
	}
	cmd.Flags().BoolVarP(&yes, "yes", "y", false, "Delete without asking")
	return cmd
}

// resolveBot finds a bot by id, or else by its exact name.
func (c *commandContext) resolveBot(ctx context.Context, ref string) (botDTO, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return botDTO{}, usageError{errors.New("bot id or name is required")}
	}
	var res botListDTO
	if err := c.getJSON(ctx, "bots", &res); err != nil {
		return botDTO{}, err
	}
	for _, bot := range res.Bots {
		if bot.ID == ref {
			return bot, nil
		}
	}
	for _, bot := range res.Bots {
		if bot.Name == ref {
			return bot, nil
		}
	}
	return botDTO{}, usageError{fmt.Errorf("no bot with id or name %q; run ao bot ls", ref)}
}

func writeBot(cmd *cobra.Command, bot botDTO) error {
	writer := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
	rows := [][2]string{
		{"ID", bot.ID},
		{"Name", bot.Name},
		{"Color", bot.Color},
		{"Role", botRoleLabel(bot.Settings.Role)},
		{"Role detail", orDash(bot.Settings.RoleDetail)},
		{"Objective", orDash(bot.Objective)},
		{"Home session", orDash(bot.HomeSessionID)},
		{"Agent", orDash(bot.Settings.Orchestrator.Agent)},
		{"Worker agent", orDash(bot.Settings.Worker.Agent)},
		{"Created", bot.CreatedAt.Local().Format(time.RFC3339)},
	}
	for _, row := range rows {
		_, _ = fmt.Fprintf(writer, "%s:\t%s\n", row[0], row[1])
	}
	if err := writer.Flush(); err != nil {
		return err
	}
	out := cmd.OutOrStdout()
	if len(bot.Repos) == 0 {
		_, err := fmt.Fprintln(out, "Repos: none")
		return err
	}
	if _, err := fmt.Fprintln(out, "Repos:"); err != nil {
		return err
	}
	writer = tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	_, _ = fmt.Fprintln(writer, "  NAME\tDEFAULT BRANCH\tPATH")
	for _, repo := range bot.Repos {
		_, _ = fmt.Fprintf(writer, "  %s\t%s\t%s\n", repo.Name, orDash(repo.DefaultBranch), repo.Path)
	}
	return writer.Flush()
}

func botRepoNames(repos []botRepoDTO) string {
	if len(repos) == 0 {
		return "-"
	}
	names := make([]string, 0, len(repos))
	for _, repo := range repos {
		names = append(names, repo.Name)
	}
	return strings.Join(names, ",")
}

func orDash(s string) string {
	if strings.TrimSpace(s) == "" {
		return "-"
	}
	return s
}

// botRoleLabel is how ao bot show names a role.
func botRoleLabel(role string) string {
	switch role {
	case "":
		return "- (picks per message)"
	case "quick":
		return "quick tasks"
	}
	return role
}
