package cli

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/sessiondesktop"
)

func newDesktopCommand(c *commandContext) *cobra.Command {
	return markJSON(&cobra.Command{
		Use:   "desktop <launch /path [args...]|browser|screenshot|click X Y|key KEY|type TEXT>",
		Short: "Use this session's Linux desktop (screenshot writes JPEG to stdout)",
		Args:  cobra.MinimumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, key, data := callerSession(), os.Getenv(sessiondesktop.AgentEnv), os.Getenv("AO_DATA_DIR")

			if c.host != "" || id == "" || key == "" || data == "" || os.Getenv("AO_TOKEN") != "" {
				return errors.New("requires an opted-in host session, without --host or AO_TOKEN")
			}
			conn, err := net.DialTimeout("unix", sessiondesktop.Socket(data, key), time.Second)
			if err != nil {
				return errors.New("open Desktop in this session and allow the agent")
			}
			defer func() { _ = conn.Close() }()
			_ = conn.SetDeadline(time.Now().Add(6 * time.Second))
			if err := json.NewEncoder(conn).Encode(map[string]any{"key": key, "session": id, "args": args}); err != nil {
				return err
			}
			var reply struct {
				Error string
				JPEG  []byte
			}
			if err := json.NewDecoder(conn).Decode(&reply); err != nil {
				return err
			}
			if reply.Error != "" {
				return errors.New(reply.Error)
			}
			if c.json {
				return writeJSON(cmd.OutOrStdout(), map[string]any{"session": id, "jpeg": reply.JPEG})
			}
			if len(reply.JPEG) > 0 {
				_, err := cmd.OutOrStdout().Write(reply.JPEG)
				return err
			}
			return nil
		},
	})
}
