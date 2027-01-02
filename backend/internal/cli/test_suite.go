package cli

import (
	"context"
	"fmt"
	"os"
	"time"

	"github.com/spf13/cobra"
)

// testSuiteEnv is the answer of the person's app, for a machine that cannot ask it: a Cloud session, or one in setup.
const testSuiteEnv = "AO_TEST_SUITE"

const testSuiteHelpTimeout = 2 * time.Second

// testSuiteHelp is what the help of a command says only while the preview is on.
type testSuiteHelp struct {
	of   func() *cobra.Command
	show func()
}

func (c *commandContext) testSuiteOn(ctx context.Context) (bool, error) {
	// The test of a run uses these commands too, also on a remote host.
	if os.Getenv(testSuiteEnv) == "1" || os.Getenv("AO_VERIFY_DIR") != "" {
		return true, nil
	}
	if os.Getenv(envSessionArtifactsDir) != "" {
		return false, nil
	}
	var settings struct {
		TestSuite bool `json:"testSuite"`
	}
	here := &commandContext{deps: c.deps}
	err := here.getJSON(ctx, "settings", &settings)
	return settings.TestSuite, err
}

// testSuiteCommand makes cmd and its subcommands part of the Test suite preview. offCode is their exit code while it is off.
func (c *commandContext) testSuiteCommand(cmd *cobra.Command, offCode int) *cobra.Command {
	cmd.Hidden = true
	cmd.Long = "Part of Test suite, a preview: turn it on in the app, in Settings > General with Developer mode on.\n\n" + cmd.Long
	c.testSuiteHelp = append(c.testSuiteHelp, testSuiteHelp{of: cmd.Parent, show: func() { cmd.Hidden = false }})
	c.needsTestSuite(cmd, offCode)
	return cmd
}

func (c *commandContext) needsTestSuite(cmd *cobra.Command, offCode int) {
	validate := cmd.Args
	// Before anything else is checked or sent.
	cmd.Args = func(cmd *cobra.Command, args []string) error {
		on, err := c.testSuiteOn(cmd.Context())
		if err != nil {
			return err
		}
		if !on {
			return exitError{code: offCode, err: fmt.Errorf("%s is part of Test suite, which is off: turn on Developer mode and then Test suite in the Orchestrator app, in Settings > General", cmd.CommandPath())}
		}
		if validate == nil {
			return nil
		}
		return validate(cmd, args)
	}
	for _, sub := range cmd.Commands() {
		c.needsTestSuite(sub, offCode)
	}
}

// showTestSuiteInHelp has the commands under root name the suite in their help while it is on.
func (c *commandContext) showTestSuiteInHelp(root *cobra.Command) {
	help := root.HelpFunc()
	root.SetHelpFunc(func(cmd *cobra.Command, args []string) {
		var more []func()
		for _, part := range c.testSuiteHelp {
			if part.of() == cmd {
				more = append(more, part.show)
			}
		}
		if len(more) > 0 && c.testSuiteOnForHelp(cmd.Context()) {
			for _, show := range more {
				show()
			}
		}
		help(cmd, args)
	})
}

func (c *commandContext) testSuiteOnForHelp(ctx context.Context) bool {
	if ctx == nil {
		ctx = context.Background()
	}
	ctx, cancel := context.WithTimeout(ctx, testSuiteHelpTimeout)
	defer cancel()
	on, err := c.testSuiteOn(ctx)
	return err == nil && on
}
