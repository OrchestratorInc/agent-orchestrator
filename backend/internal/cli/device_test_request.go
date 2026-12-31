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
	BuildDigest string          `json:"buildDigest,omitempty"`
	TestPlan    string          `json:"testPlan"`
	DataCapture string          `json:"dataCapture"`
	DeviceID    string          `json:"deviceId,omitempty"`
	Duration    int             `json:"durationSeconds,omitempty"`
	Status      string          `json:"status"`
	CancelState string          `json:"cancelState,omitempty"`
	ExpiresAt   time.Time       `json:"expiresAt"`
	Result      json.RawMessage `json:"result,omitempty"`
	CreatedAt   time.Time       `json:"createdAt"`
	UpdatedAt   time.Time       `json:"updatedAt"`
}

type deviceTestResultDTO struct {
	Passed  bool   `json:"passed"`
	Summary string `json:"summary"`
	Logs    string `json:"logs,omitempty"`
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

	var hostID, platform, buildRef, buildDigest, testPlan, dataCapture string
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
				"hostId":      hostID,
				"platform":    platform,
				"buildRef":    buildRef,
				"buildDigest": buildDigest,
				"testPlan":    testPlan,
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
	create.Flags().StringVar(&hostID, "target", "", "host ID or label of the linked Mac (required)")
	create.Flags().StringVar(&platform, "platform", "", "ios or android (required)")
	create.Flags().StringVar(&buildRef, "build-ref", "", "session artifact path of the pinned build (required)")
	create.Flags().StringVar(&buildDigest, "build-digest", "", "sha256:<hex> digest of the trusted build artifact (required)")
	create.Flags().StringVar(&testPlan, "test-plan", "", "Android component (pkg/runner) or iOS bundle identifier (required)")
	create.Flags().StringVar(&dataCapture, "data-capture", "", "what data the test captures")
	_ = create.MarkFlagRequired("target")
	_ = create.MarkFlagRequired("platform")
	_ = create.MarkFlagRequired("build-ref")
	_ = create.MarkFlagRequired("build-digest")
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
			for i, r := range resp.Requests {
				if err := writeDeviceTestRequest(cmd.OutOrStdout(), r); err != nil {
					return err
				}
				if i < len(resp.Requests)-1 {
					if _, err := fmt.Fprintln(cmd.OutOrStdout()); err != nil {
						return err
					}
				}
			}
			return nil
		},
	})

	cmd.AddCommand(&cobra.Command{
		Use:   "get [request-id]",
		Short: "Get the status of a device test request",
		Args:  exactArgs(1),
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
		Short: "Start an approved request on the linked host",
		Long: "Sends a bounded START to the linked host's daemon. The host acks\n" +
			"immediately and runs the test in the background. Use 'poll' to\n" +
			"collect host-authenticated results when the test completes.\n" +
			"Idempotent: calling dispatch on an already-running request returns\n" +
			"the current state without starting the test twice.",
		Args: exactArgs(1),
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
		Use:   "poll [request-id]",
		Short: "Poll the host for results of a running test",
		Long: "Asks the host daemon whether a running test has completed. When the\n" +
			"host returns results, they are stored and the request moves to\n" +
			"completed. If still running, returns the current running state.\n" +
			"Use after 'dispatch' to collect results for tests that run longer\n" +
			"than the relay timeout.",
		Args: exactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := deviceSessionID()
			if err != nil {
				return err
			}
			path := "sessions/" + url.PathEscape(sessionID) + "/device-test-requests/" + url.PathEscape(args[0]) + "/poll"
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
		Args:  exactArgs(1),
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
	if _, err := fmt.Fprintf(w, "Request %s  [%s]\n  host: %s  platform: %s\n  test: %s\n",
		r.ID, r.Status, r.HostID, r.Platform, r.TestPlan); err != nil {
		return err
	}
	switch r.CancelState {
	case "confirmed":
		if _, err := fmt.Fprintf(w, "  cancel: confirmed by host\n"); err != nil {
			return err
		}
	case "stopping":
		if _, err := fmt.Fprintf(w, "  cancel: stop sent, awaiting host confirmation\n"); err != nil {
			return err
		}
	case "unknown":
		if _, err := fmt.Fprintf(w, "  cancel: stop attempted, host unreachable\n"); err != nil {
			return err
		}
	}
	if r.BuildRef != "" {
		if _, err := fmt.Fprintf(w, "  build: %s\n", r.BuildRef); err != nil {
			return err
		}
	}
	if r.DataCapture != "" {
		if _, err := fmt.Fprintf(w, "  captures: %s\n", r.DataCapture); err != nil {
			return err
		}
	}
	if r.DeviceID != "" {
		if _, err := fmt.Fprintf(w, "  device: %s  duration: %ds\n", r.DeviceID, r.Duration); err != nil {
			return err
		}
	}
	if !r.ExpiresAt.IsZero() {
		if _, err := fmt.Fprintf(w, "  expires: %s\n", r.ExpiresAt.Format(time.RFC3339)); err != nil {
			return err
		}
	}
	if len(r.Result) > 0 && string(r.Result) != "null" {
		var result deviceTestResultDTO
		if err := json.Unmarshal(r.Result, &result); err == nil {
			verdict := "FAIL"
			if result.Passed {
				verdict = "PASS"
			}
			if _, err := fmt.Fprintf(w, "  result: %s — %s\n", verdict, result.Summary); err != nil {
				return err
			}
			if result.Logs != "" {
				if _, err := fmt.Fprintf(w, "  logs:\n    %s\n", result.Logs); err != nil {
					return err
				}
			}
		}
	}
	return nil
}
