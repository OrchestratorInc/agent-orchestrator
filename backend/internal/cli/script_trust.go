package cli

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/spf13/cobra"
)

func operatorTerminal(cmd *cobra.Command) (*os.File, error) {
	input, ok := cmd.InOrStdin().(*os.File)
	if !ok || callerSession() != "" || os.Getenv(agentTokenEnv) != "" || os.Getenv("AO_SESSION_KEY") != "" {
		return nil, errors.New("trust requires an operator terminal")
	}
	if info, err := input.Stat(); err != nil || info.Mode()&os.ModeCharDevice == 0 {
		return nil, errors.New("interactive operator terminal required")
	}
	return input, nil
}

func newTrustClaudeCommand(c *commandContext) *cobra.Command {
	var revoke, status bool
	cmd := &cobra.Command{
		Use:   "trust-claude PROJECT",
		Short: "Allow Claude Code worker chats in this checkout to load project settings, hooks and MCP servers",
		Args:  configIDArg("project"),
		RunE: func(cmd *cobra.Command, args []string) error {
			path := "projects/" + url.PathEscape(strings.TrimSpace(args[0]))
			var res struct {
				ProjectTrustDigest   string
				ClaudeSettingsDigest string
				Project              struct {
					ID, Path, ConfigRevision string
					Config                   domain.ProjectConfig
				}
			}
			if err := c.getJSON(cmd.Context(), path+"?reviewClaude="+fmt.Sprint(!revoke)+"&reviewTrust="+fmt.Sprint(status), &res); err != nil {
				return err
			}
			project := res.Project
			if project.ID != strings.TrimSpace(args[0]) || project.ConfigRevision == "" {
				return errors.New("a valid saved project is required")
			}
			cfg := project.Config
			if status {
				state := "restricted"
				if cfg.ProjectTrust != "" {
					state = "restricted (project settings changed or unreadable)"
					if cfg.ProjectTrust == res.ProjectTrustDigest {
						state = "trusted (project trust)"
					}
				} else if cfg.ClaudeTrust != "" {
					state = "restricted (settings changed or unreadable)"
					if cfg.ClaudeTrust == res.ClaudeSettingsDigest {
						state = "trusted"
					}
				}
				_, err := fmt.Fprintf(cmd.OutOrStdout(), "Claude settings for future worker chats in %q: %s\n", project.Path, state)
				return err
			}
			if cfg.ProjectTrust != "" {
				return errors.New("this project uses shared Codex and Claude trust. Manage it in Project settings → General")
			}
			input, err := operatorTerminal(cmd)
			if err != nil {
				return err
			}
			cfg.ClaudeTrust = ""
			if !revoke {
				digest := res.ClaudeSettingsDigest
				if len(digest) != 64 {
					return errors.New("cannot review Claude settings. Check the daemon version and use a single repository with readable, regular settings files")
				}
				fmt.Fprintf(cmd.ErrOrStderr(), "Project %q in %q\nClaude Code workers will load user, project and local settings, skills, agents, hooks and MCP servers. Hooks and servers can run commands as you and access the network. Review .claude/settings.json, .claude/settings.local.json, .mcp.json and the programs they invoke.\nType trust %s to approve: ", project.ID, project.Path, digest[:12])
				answer, err := bufio.NewReader(input).ReadString('\n')
				if err != nil || strings.TrimSpace(answer) != "trust "+digest[:12] {
					return errors.New("Claude trust unchanged")
				}
				cfg.ClaudeTrust = digest
			}
			if err := c.putJSON(cmd.Context(), path+"/config", map[string]any{"config": cfg, "baseRevision": project.ConfigRevision}, nil); err != nil {
				return err
			}
			_, err = fmt.Fprintf(cmd.OutOrStdout(), "Claude project settings enabled for future worker chat launches in %q: %t. Running agents keep their current settings.\n", project.ID, !revoke)
			return err
		},
	}
	cmd.Flags().BoolVar(&revoke, "revoke", false, "Restore restricted Claude settings for future worker chat launches")
	cmd.Flags().BoolVar(&status, "status", false, "Show whether the current checkout and settings are trusted")
	cmd.MarkFlagsMutuallyExclusive("revoke", "status")
	return cmd
}

func newTrustScriptsCommand(c *commandContext) *cobra.Command {
	return &cobra.Command{Use: "trust-scripts PROJECT", Short: "Review and trust this project's exact setup, cleanup and environment", Args: cobra.ExactArgs(1), RunE: func(cmd *cobra.Command, args []string) error {
		input, err := operatorTerminal(cmd)
		if err != nil {
			return err
		}
		path := "projects/" + url.PathEscape(args[0])
		var res struct {
			Project struct {
				ID, Path, ConfigRevision string
				Config                   domain.ProjectConfig
			}
		}
		if err := c.getJSON(cmd.Context(), path, &res); err != nil {
			return err
		}
		project := res.Project
		cfg := project.Config
		digest := domain.ScriptTrustDigest(project.ID, project.Path, cfg)
		if digest == "" || project.ConfigRevision == "" {
			return errors.New("a valid saved project is required")
		}
		details, err := json.MarshalIndent(map[string]any{"project": project.ID, "directory": project.Path, "setup": cfg.PostCreate, "cleanup": cfg.PreRemove, "symlinks": cfg.Symlinks, "environment": cfg.Env}, "", "  ")
		if err != nil {
			return err
		}
		fmt.Fprintf(cmd.ErrOrStderr(), "The local daemon will run these commands with your OS permissions for this project until the configuration changes.\n%s\nType trust %s to approve: ", details, digest[:12])
		answer, err := bufio.NewReader(input).ReadString('\n')
		if err != nil || strings.TrimSpace(answer) != "trust "+digest[:12] {
			return errors.New("project scripts remain untrusted")
		}
		cfg.ScriptTrust = digest
		return c.putJSON(cmd.Context(), path+"/config", map[string]any{"config": cfg, "baseRevision": project.ConfigRevision}, nil)
	}}
}
