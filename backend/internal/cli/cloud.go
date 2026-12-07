package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
)

// cloudSignalsDTO mirrors controllers.CloudSuggestionSignals.
type cloudSignalsDTO struct {
	MemoryUsedPct        *int   `json:"memoryUsedPct,omitempty"`
	MemoryPressure       string `json:"memoryPressure,omitempty"`
	OnBattery            *bool  `json:"onBattery,omitempty"`
	BatteryPct           *int   `json:"batteryPct,omitempty"`
	Charging             *bool  `json:"charging,omitempty"`
	Thermal              string `json:"thermal,omitempty"`
	LidClosedKeepAwake   *bool  `json:"lidClosedKeepAwake,omitempty"`
	RunningLocalSessions int    `json:"runningLocalSessions"`
	SignedIn             bool   `json:"signedIn"`
	Entitled             *bool  `json:"entitled,omitempty"`
	FreeCloudMinutesLeft *int   `json:"freeCloudMinutesLeft,omitempty"`
	Strained             bool   `json:"strained"`
	StrainMemory         bool   `json:"strainMemory"`
	StrainBattery        bool   `json:"strainBattery"`
}

// cloudConfigDTO mirrors controllers.CloudSuggestionConfig.
type cloudConfigDTO struct {
	Enabled             bool `json:"enabled"`
	UserEnabled         bool `json:"userEnabled"`
	WorkersMin          int  `json:"workersMin"`
	MemoryUsedPct       int  `json:"memoryUsedPct"`
	OnBattery           bool `json:"onBattery"`
	ParallelSessionsMin int  `json:"parallelSessionsMin"`
	LongSessionMinutes  int  `json:"longSessionMinutes"`
	BatteryLowPct       int  `json:"batteryLowPct"`
	SnoozeDays          int  `json:"snoozeDays"`
	MaxPerSession       int  `json:"maxPerSession"`
	RequireGithubRemote bool `json:"requireGithubRemote"`
}

// cloudRequestDTO mirrors controllers.CloudSuggestionRequestView.
type cloudRequestDTO struct {
	ID          string `json:"id"`
	SessionID   string `json:"sessionId"`
	Reason      string `json:"reason"`
	Workers     int    `json:"workers"`
	RequestedAt string `json:"requestedAt"`
	Outcome     string `json:"outcome,omitempty"`
	BlockedBy   string `json:"blockedBy,omitempty"`
	ResolvedAt  string `json:"resolvedAt,omitempty"`
}

// cloudAdviceDTO mirrors controllers.CloudAdviceResponse.
type cloudAdviceDTO struct {
	SessionID   string           `json:"sessionId"`
	Available   bool             `json:"available"`
	ReportedAt  string           `json:"reportedAt,omitempty"`
	Recommend   bool             `json:"recommend"`
	Reasons     []string         `json:"reasons"`
	WouldShow   bool             `json:"wouldShow"`
	BlockedBy   string           `json:"blockedBy,omitempty"`
	Showing     string           `json:"showing,omitempty"`
	Signals     *cloudSignalsDTO `json:"signals,omitempty"`
	Config      *cloudConfigDTO  `json:"config,omitempty"`
	LastRequest *cloudRequestDTO `json:"lastRequest,omitempty"`
}

// cloudSuggestRequestDTO mirrors controllers.CloudSuggestionRequest.
type cloudSuggestRequestDTO struct {
	Reason  string `json:"reason"`
	Workers *int   `json:"workers,omitempty"`
}

// cloudSuggestResponseDTO mirrors controllers.CloudSuggestionSubmitResponse.
type cloudSuggestResponseDTO struct {
	Request   cloudRequestDTO `json:"request"`
	WouldShow bool            `json:"wouldShow"`
	BlockedBy string          `json:"blockedBy,omitempty"`
}

// cloudReasonMaxRunes matches the daemon's limit, so a too-long reason is a
// usage error here rather than a silent cut there.
const cloudReasonMaxRunes = 140

func newCloudCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "cloud",
		Short: "Start Orchestrator Cloud standalone agents, manage cloud sessions, or suggest cloud",
		Long: `Work with Orchestrator Cloud from the terminal.

login, logout, whoami, org, agent and session sign in to Orchestrator Cloud
with a code you approve on any device, start standalone agents and manage
cloud sessions. They need no desktop app or daemon.

advise and suggest check whether this computer is strained and moving work to
Orchestrator Cloud would help, and ask the desktop app to suggest it to the
user. The app decides: it applies the user's switch, snoozes and caps, and the
user chooses. Run those from inside an AO session.`,
		Example: `  ao cloud login
  ao cloud agent spawn --harness claude-code "Summarize the latest Go release notes"
  ao cloud advise --json --workers 6
  ao cloud suggest --reason "6 parallel workers on a Mac at 86% memory" --workers 6`,
	}
	cmd.AddCommand(newCloudAdviseCommand(ctx), newCloudSuggestCommand(ctx))
	addCloudCLICommands(ctx, cmd)
	return cmd
}

func newCloudAdviseCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	var workers int
	cmd := &cobra.Command{
		Use:   "advise",
		Short: "Show this computer's load and whether a cloud suggestion would show",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if workers < 0 || workers > 100 {
				return usageError{errors.New("--workers must be between 0 and 100")}
			}
			return ctx.cloudAdvise(cmd.Context(), cmd.OutOrStdout(), workers, asJSON)
		},
	}
	cmd.Flags().BoolVar(&asJSON, "json", false, "print JSON")
	cmd.Flags().IntVar(&workers, "workers", 0, "workers you are about to start (0 for one long task)")
	return cmd
}

func newCloudSuggestCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	var workers int
	var reason string
	cmd := &cobra.Command{
		Use:   "suggest",
		Short: "Ask the desktop app to suggest running this work in Orchestrator Cloud",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			reason = strings.TrimSpace(reason)
			if reason == "" {
				return usageError{errors.New("--reason is required: say in a short sentence why cloud would help")}
			}
			if n := len([]rune(reason)); n > cloudReasonMaxRunes {
				return usageError{fmt.Errorf("--reason is %d characters; keep it to %d or fewer", n, cloudReasonMaxRunes)}
			}
			if workers < 0 || workers > 100 {
				return usageError{errors.New("--workers must be between 0 and 100")}
			}
			req := cloudSuggestRequestDTO{Reason: reason}
			if cmd.Flags().Changed("workers") {
				req.Workers = &workers
			}
			return ctx.cloudSuggest(cmd.Context(), cmd.OutOrStdout(), req, asJSON)
		},
	}
	cmd.Flags().BoolVar(&asJSON, "json", false, "print JSON")
	cmd.Flags().IntVar(&workers, "workers", 0, "workers the plan starts")
	cmd.Flags().StringVar(&reason, "reason", "", "why cloud would help, in a short sentence (shown to the user)")
	return cmd
}

// cloudRequest calls this session's cloud suggestion routes. Like `ao pane`,
// it proves the session with the capability AO injects into its agent only.
func (c *commandContext) cloudRequest(ctx context.Context, method, suffix string, body, out any) error {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return usageError{errors.New("ao cloud must run inside an AO session (AO_SESSION_ID is not set)")}
	}
	capability := strings.TrimSpace(os.Getenv("AO_BROWSER_CAPABILITY"))
	if capability == "" {
		return usageError{errors.New("ao cloud requires the owning session capability (AO_BROWSER_CAPABILITY is not set)")}
	}
	return c.doJSONPathWithHeaders(ctx, method, "/api/v1/desktop/cloud-suggestions/sessions/"+url.PathEscape(sessionID)+suffix, body, out,
		map[string]string{browserCapabilityHeader: capability})
}

func (c *commandContext) cloudAdvise(ctx context.Context, w io.Writer, workers int, asJSON bool) error {
	suffix := "/advice"
	if workers > 0 {
		suffix += "?workers=" + strconv.Itoa(workers)
	}
	var out cloudAdviceDTO
	if err := c.cloudRequest(ctx, http.MethodGet, suffix, nil, &out); err != nil {
		return err
	}
	if out.Reasons == nil {
		out.Reasons = []string{}
	}
	if asJSON {
		return writeJSON(w, out)
	}
	return writeCloudAdvice(w, out)
}

func writeCloudAdvice(w io.Writer, out cloudAdviceDTO) error {
	if !out.Available {
		_, err := fmt.Fprintln(w, "The desktop app has not reported this computer's state; no suggestion can show.")
		return err
	}
	lines := []string{}
	if out.Recommend {
		lines = append(lines, "Recommend: yes, Orchestrator Cloud would help ("+strings.Join(out.Reasons, ", ")+"). Run ao cloud suggest.")
	} else {
		lines = append(lines, "Recommend: no")
	}
	if out.WouldShow {
		lines = append(lines, "Suggestion: would show")
	} else {
		lines = append(lines, "Suggestion: would not show ("+out.BlockedBy+")")
	}
	if s := out.Signals; s != nil {
		if s.MemoryUsedPct != nil {
			lines = append(lines, fmt.Sprintf("Memory: %d%% used", *s.MemoryUsedPct))
		}
		if s.OnBattery != nil {
			power := "on power adapter"
			if *s.OnBattery {
				power = "on battery"
			}
			if s.BatteryPct != nil {
				power += fmt.Sprintf(", battery %d%%", *s.BatteryPct)
			}
			lines = append(lines, "Power: "+power)
		}
		lines = append(lines, fmt.Sprintf("Local sessions running: %d", s.RunningLocalSessions))
	}
	if r := out.LastRequest; r != nil {
		outcome := r.Outcome
		if outcome == "" {
			outcome = "waiting for the app"
		}
		lines = append(lines, "Last suggestion: "+outcome)
	}
	_, err := fmt.Fprintln(w, strings.Join(lines, "\n"))
	return err
}

func (c *commandContext) cloudSuggest(ctx context.Context, w io.Writer, req cloudSuggestRequestDTO, asJSON bool) error {
	var out cloudSuggestResponseDTO
	if err := c.cloudRequest(ctx, http.MethodPost, "/requests", req, &out); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(w, out)
	}
	msg := "Asked the desktop app to suggest Orchestrator Cloud. The user decides; ao cloud advise shows their answer."
	if !out.WouldShow {
		msg = "Asked the desktop app, but it would not show a suggestion now (" + out.BlockedBy + "). Carry on with your plan."
	}
	_, err := fmt.Fprintln(w, msg)
	return err
}
