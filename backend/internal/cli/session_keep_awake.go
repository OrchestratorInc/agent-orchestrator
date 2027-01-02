package cli

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"time"

	"github.com/spf13/cobra"
)

const (
	defaultKeepAwake = 4 * time.Hour
	minKeepAwake     = 5 * time.Minute
	maxKeepAwake     = 24 * time.Hour
)

type sessionKeepAwakeOptions struct {
	duration time.Duration
	off      bool
	json     bool
}

type sessionKeepAwakeResponse struct {
	SessionID      string `json:"sessionId"`
	KeepAwakeUntil string `json:"keepAwakeUntil,omitempty"`
}

func newSessionKeepAwakeCommand(ctx *commandContext) *cobra.Command {
	var opts sessionKeepAwakeOptions
	cmd := &cobra.Command{
		Use:   "keep-awake <id>",
		Short: "Keep an AO Cloud session from its idle pause for a while",
		Long: "Keep an AO Cloud session's sandbox from pausing when idle, for a dev server or a long job nobody is watching. " +
			"It still pauses when paused by hand, when it ends, or when the plan's limits stop it, and the time is billed as usual. " +
			"--off lets it pause when idle again. Takes --host cloud.",
		Example: "  ao session keep-awake 3f2c... --host cloud\n  ao session keep-awake 3f2c... --host cloud --for 8h\n  ao session keep-awake 3f2c... --host cloud --off",
		Args:    oneSessionIDArg,
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := normalizeSessionID(args[0])
			if err != nil {
				return err
			}
			return ctx.keepSessionAwake(cmd.Context(), cmd, id, opts)
		},
	}
	cmd.Flags().DurationVar(&opts.duration, "for", defaultKeepAwake, "How long to keep it awake, 5m to 24h")
	cmd.Flags().BoolVar(&opts.off, "off", false, "Stop keeping it awake")
	ctx.bindJSON(cmd, &opts.json)
	return cmd
}

func (c *commandContext) keepSessionAwake(ctx context.Context, cmd *cobra.Command, id string, opts sessionKeepAwakeOptions) error {
	if !c.onCloud() {
		return usageError{errors.New("keep-awake applies to AO Cloud sessions; add --host cloud (a session on this computer never pauses when idle)")}
	}
	if opts.off && cmd.Flags().Changed("for") {
		return usageError{errors.New("--off and --for cannot be used together")}
	}
	rel := "/sessions/" + url.PathEscape(id) + "/keep-awake"
	var res sessionKeepAwakeResponse
	if opts.off {
		if err := c.cloudCall(ctx, http.MethodDelete, rel, nil, "", &res); err != nil {
			return err
		}
	} else {
		if opts.duration < minKeepAwake || opts.duration > maxKeepAwake || opts.duration%time.Minute != 0 {
			return usageError{fmt.Errorf("invalid --for %s; use whole minutes from 5m to 24h, such as 4h", opts.duration)}
		}
		body := map[string]int{"minutes": int(opts.duration / time.Minute)}
		if err := c.cloudCall(ctx, http.MethodPost, rel, body, "", &res); err != nil {
			return err
		}
		if res.KeepAwakeUntil == "" {
			return fmt.Errorf("AO Cloud did not confirm the keep-awake deadline. Check %s before deciding whether to set a new hold with --for %dm", c.sessionGetCommand(id), body["minutes"])
		}
	}
	if res.SessionID == "" {
		res.SessionID = id
	}
	if opts.json {
		return writeJSON(cmd.OutOrStdout(), res)
	}
	if res.KeepAwakeUntil == "" {
		_, err := fmt.Fprintf(cmd.OutOrStdout(), "session %s pauses when idle again\n", res.SessionID)
		return err
	}
	until := res.KeepAwakeUntil
	if parsed, err := time.Parse(time.RFC3339, until); err == nil {
		until = parsed.Local().Format("Jan 2 15:04 MST")
	}
	_, err := fmt.Fprintf(cmd.OutOrStdout(), "session %s kept awake until %s\n", res.SessionID, until)
	return err
}
