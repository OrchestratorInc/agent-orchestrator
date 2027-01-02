package cli

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/skillassets"
)

func newSkillsCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "skills",
		Short: "Give an agent started outside the app the guide to the ao commands",
	}
	var dir string
	install := &cobra.Command{
		Use:   "install",
		Short: "Install the using-ao skill into your agents' skills folders",
		Long: `Install the using-ao skill into your agents' skills folders.

Sessions that Orchestrator starts already have this skill. This command gives
it to an agent you start yourself. It writes ~/.agents/skills/using-ao, which
Codex and other agents read, and ~/.claude/skills/using-ao when ~/.claude
exists. Run it again after an update to refresh the copy. A using-ao folder
that this command did not write is never replaced.`,
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			dirs := []string{dir}
			if !cmd.Flags().Changed("dir") {
				home, err := os.UserHomeDir()
				if err != nil {
					return err
				}
				dirs = []string{filepath.Join(home, ".agents", "skills")}
				if _, err := os.Stat(filepath.Join(home, ".claude")); err == nil {
					dirs = append(dirs, filepath.Join(home, ".claude", "skills"))
				} else if !errors.Is(err, os.ErrNotExist) {
					return err
				}
			} else if dir == "" {
				return usageError{errors.New("usage: --dir needs a folder")}
			}
			skillassets.SetTestSuite(os.Getenv(testSuiteEnv) == "1")
			installed := []string{}
			for _, d := range dirs {
				path, err := skillassets.InstallManaged(d)
				if err != nil {
					return err
				}
				installed = append(installed, path)
				if jsonFlag(cmd) {
					continue
				}
				if _, err := fmt.Fprintln(cmd.OutOrStdout(), "Installed "+path); err != nil {
					return err
				}
			}
			if jsonFlag(cmd) {
				return writeJSON(cmd.OutOrStdout(), map[string][]string{"installed": installed})
			}
			return nil
		},
	}
	markJSON(install)
	install.Flags().StringVar(&dir, "dir", "", "Install into this skills folder only")
	cmd.AddCommand(install)
	addPersonalSkillCommands(ctx, cmd)
	return cmd
}
