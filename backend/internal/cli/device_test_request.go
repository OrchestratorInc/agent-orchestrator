package cli

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"time"

	"github.com/spf13/cobra"
)

type deviceTestRequestDTO struct {
	ID          string          `json:"id"`
	SessionID   string          `json:"sessionId"`
	HostID      string          `json:"hostId"`
	Platform    string          `json:"platform"`
	BuildRef    string          `json:"buildRef"`
	TestPlan    string          `json:"testPlan"`
	DataCapture string          `json:"dataCapture"`
	DeviceID    string          `json:"deviceId,omitempty"`
	Duration    int             `json:"durationSeconds,omitempty"`
	Status      string          `json:"status"`
	ExpiresAt   time.Time       `json:"expiresAt"`
	Result      json.RawMessage `json:"result,omitempty"`
	CreatedAt   time.Time       `json:"createdAt"`
	UpdatedAt   time.Time       `json:"updatedAt"`
}

func newDeviceTestRequestCommand(ctx *commandContext, jsonOutput *bool) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "test-request",
		Short: "Request a mobile device test on a linked host (Cloud sessions only)",
		Long: "Request a test on a real or emulated device attached to the session creator's\n" +
			"linked Mac. The request goes to the host owner for approval, and nothing runs\n" +
			"until they approve it with a device and duration.",
		Args: noArgs,
	}

	var hostID, platform, buildRef, testPlan, dataCapture string
	create := &cobra.Command{
		Use:   "create",
		Short: "Create a new device test request on a linked host",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			sessionID, err := deviceSessionID()
			if err != nil {
				return err
			}
			body := map[string]any{
				"hostId":   hostID,
				"platform": platform,
				"testPlan": testPlan,
			}
			if buildRef != "" {
				body["buildRef"] = buildRef
			}
			if dataCapture != "" {
				body["dataCapture"] = dataCapture
			}
			path := "sessions/" + url.PathEscape(sessionID) + "/device-test-requests"
			var resp struct {
				Request deviceTestRequestDTO `json:"request"`
			}
			if err := ctx.postJSON(cmd.Context(), path, body, &resp); err != nil {
				return err
			}
			if *jsonOutput {
				return writeJSON(cmd.OutOrStdout(), resp)
			}
			return writeDeviceTestRequest(cmd.OutOrStdout(), resp.Request)
		},
	}
	create.Flags().StringVar(&hostID, "host", "", "host ID or label of the linked Mac (required)")
	create.Flags().StringVar(&platform, "platform", "", "ios or android (required)")
	create.Flags().StringVar(&buildRef, "build-ref", "", "pinned build artifact or PR revision")
	create.Flags().StringVar(&testPlan, "test-plan", "", "description of the proposed test (required)")
	create.Flags().StringVar(&dataCapture, "data-capture", "", "what data the test captures")
	_ = create.MarkFlagRequired("host")
	_ = create.MarkFlagRequired("platform")
	_ = create.MarkFlagRequired("test-plan")
	cmd.AddCommand(create)

	cmd.AddCommand(&cobra.Command{
		Use:   "list",
		Short: "List this session's device test requests",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			sessionID, err := deviceSessionID()
			if err != nil {
				return err
			}
			path := "sessions/" + url.PathEscape(sessionID) + "/device-test-requests"
			var resp struct {
				Requests []deviceTestRequestDTO `json:"requests"`
			}
			if err := ctx.getJSON(cmd.Context(), path, &resp); err != nil {
				return err
			}
			if *jsonOutput {
				return writeJSON(cmd.OutOrStdout(), resp)
			}
			if len(resp.Requests) == 0 {
				_, err := fmt.Fprintln(cmd.OutOrStdout(), "No device test requests.")
				return err
			}
			for _, r := range resp.Requests {
				if err := writeDeviceTestRequest(cmd.OutOrStdout(), r); err != nil {
					return err
				}
				fmt.Fprintln(cmd.OutOrStdout())
			}
			return nil
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "get [request-id]",
		Short: "Get the status of a device test request",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := deviceSessionID()
			if err != nil {
				return err
			}
			path := "sessions/" + url.PathEscape(sessionID) + "/device-test-requests/" + url.PathEscape(args[0])
			var resp struct {
				Request deviceTestRequestDTO `json:"request"`
			}
			if err := ctx.getJSON(cmd.Context(), path, &resp); err != nil {
				return err
			}
			if *jsonOutput {
				return writeJSON(cmd.OutOrStdout(), resp)
			}
			return writeDeviceTestRequest(cmd.OutOrStdout(), resp.Request)
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "dispatch [request-id]",
		Short: "Dispatch an approved request to the linked host for execution",
		Long: "Sends the approved test request to the linked host's daemon for\n" +
			"constrained execution. The host runs the test with the pinned build\n" +
			"and returns host-authenticated results. The requesting session cannot\n" +
			"self-certify success.",
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := deviceSessionID()
			if err != nil {
				return err
			}
			path := "sessions/" + url.PathEscape(sessionID) + "/device-test-requests/" + url.PathEscape(args[0]) + "/dispatch"
			var resp struct {
				Request deviceTestRequestDTO `json:"request"`
			}
			if err := ctx.postJSON(cmd.Context(), path, nil, &resp); err != nil {
				return err
			}
			if *jsonOutput {
				return writeJSON(cmd.OutOrStdout(), resp)
			}
			return writeDeviceTestRequest(cmd.OutOrStdout(), resp.Request)
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "result [request-id]",
		Short: "Retrieve the host-authenticated results of a completed request",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := deviceSessionID()
			if err != nil {
				return err
			}
			path := "sessions/" + url.PathEscape(sessionID) + "/device-test-requests/" + url.PathEscape(args[0]) + "/result"
			var resp struct {
				Request deviceTestRequestDTO `json:"request"`
			}
			if err := ctx.getJSON(cmd.Context(), path, &resp); err != nil {
				return err
			}
			if *jsonOutput {
				return writeJSON(cmd.OutOrStdout(), resp)
			}
			return writeDeviceTestRequest(cmd.OutOrStdout(), resp.Request)
		},
	})

	return cmd
}

func writeDeviceTestRequest(w io.Writer, r deviceTestRequestDTO) error {
	_, err := fmt.Fprintf(w, "Request %s  [%s]\n  host: %s  platform: %s\n  test: %s\n",
		r.ID, r.Status, r.HostID, r.Platform, r.TestPlan)
	if err != nil {
		return err
	}
	if r.BuildRef != "" {
		fmt.Fprintf(w, "  build: %s\n", r.BuildRef)
	}
	if r.DeviceID != "" {
		fmt.Fprintf(w, "  device: %s  duration: %ds\n", r.DeviceID, r.Duration)
	}
	if !r.ExpiresAt.IsZero() {
		fmt.Fprintf(w, "  expires: %s\n", r.ExpiresAt.Format(time.RFC3339))
	}
	return nil
}
