package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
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

	DiskFreeGB *float64 `json:"diskFreeGb,omitempty"`
	StrainDisk bool     `json:"strainDisk"`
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
	DiskFreeGB          int  `json:"diskFreeGb"`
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
	// Offload is added by the CLI: the daemon has no Orchestrator Cloud sign-in.
	Offload *cloudOffloadDTO `json:"offload,omitempty"`
}

// cloudOffloadDTO says whether an orchestrator may start cloud workers itself now, and if not, why.
type cloudOffloadDTO struct {
	Enabled              bool             `json:"enabled"`
	MaxCloudWorkers      cloudWorkerLimit `json:"maxCloudWorkers"`
	RunningCloudWorkers  *int             `json:"runningCloudWorkers,omitempty"`
	Plan                 string           `json:"plan,omitempty"`
	Entitled             *bool            `json:"entitled,omitempty"`
	PlanWorkersLeft      *int             `json:"planWorkersLeft,omitempty"`
	FreeCloudMinutesLeft *int             `json:"freeCloudMinutesLeft,omitempty"`
	// WorkersLeft is null when neither the plan nor the person sets a limit.
	WorkersLeft *int   `json:"workersLeft"`
	CanOffload  bool   `json:"canOffload"`
	Reason      string `json:"reason,omitempty"`
}

// cloudWorkerLimit is the person's own cloud worker limit; 0 is none, null in JSON.
type cloudWorkerLimit int

func (l cloudWorkerLimit) MarshalJSON() ([]byte, error) {
	if l == 0 {
		return []byte("null"), nil
	}
	return json.Marshal(int(l))
}

// Why advise refuses an offload.
const (
	offloadNotEnabled       = "not_enabled"
	offloadSignedOut        = "signed_out"
	offloadNoPlan           = "no_plan"
	offloadPlanFull         = "plan_full"
	offloadUserLimit        = "user_limit"
	offloadCloudUnavailable = "cloud_unavailable"
)

// cloudOffloadSettingDTO mirrors controllers.CloudOffloadSettings.
type cloudOffloadSettingDTO struct {
	Enabled         bool             `json:"enabled"`
	MaxCloudWorkers cloudWorkerLimit `json:"maxCloudWorkers"`
}

// cloudOffloadSettingsDTO is the part of GET /api/v1/settings the offload commands read.
type cloudOffloadSettingsDTO struct {
	CloudEnabled bool                    `json:"cloudEnabled"`
	CloudOffload *cloudOffloadSettingDTO `json:"cloudOffload"`
}

func (s cloudOffloadSettingsDTO) offload() cloudOffloadSettingDTO {
	if s.CloudOffload == nil {
		return cloudOffloadSettingDTO{}
	}
	return *s.CloudOffload
}

// cloudOffloadChangeDTO mirrors controllers.UpdateCloudOffloadRequest: an absent limit is kept, null removes it.
type cloudOffloadChangeDTO struct {
	Enabled         *bool             `json:"enabled,omitempty"`
	MaxCloudWorkers *cloudWorkerLimit `json:"maxCloudWorkers,omitempty"`
	Source          string            `json:"source,omitempty"`
}

// cloudOffloadMaxWorkers matches the daemon's limit on maxCloudWorkers.
const cloudOffloadMaxWorkers = 20

// cloudBillingWire is the part of Orchestrator Cloud's BillingSummary advise reads.
type cloudBillingWire struct {
	Enabled     bool   `json:"enabled"`
	BillingMode string `json:"billingMode"`
	Exempt      bool   `json:"exempt"`
	Plan        string `json:"plan"`
	Entitled    bool   `json:"entitled"`
	Limits      *struct {
		MaxActiveSandboxes  int `json:"maxActiveSandboxes"`
		MaxRunningSandboxes int `json:"maxRunningSandboxes"`
	} `json:"limits"`
	Usage *struct {
		WindowUsedMinutes    int `json:"windowUsedMinutes"`
		WindowLimitMinutes   int `json:"windowLimitMinutes"`
		WeeklyUsedMinutes    int `json:"weeklyUsedMinutes"`
		WeeklyLimitMinutes   int `json:"weeklyLimitMinutes"`
		ActiveOrchestrators  int `json:"activeOrchestrators"`
		ActiveWorkers        int `json:"activeWorkers"`
		RunningOrchestrators int `json:"runningOrchestrators"`
		RunningWorkers       int `json:"runningWorkers"`
		// AllActiveWorkers counts workers the plan does not bill too (own
		// Coder, BYO compute); an older control plane does not send it.
		AllActiveWorkers *int `json:"allActiveWorkers"`
	} `json:"usage"`
	FreeCloud *struct {
		Enabled     bool `json:"enabled"`
		MinutesLeft int  `json:"minutesLeft"`
	} `json:"freeCloud"`
	Credits *struct {
		Enabled         bool  `json:"enabled"`
		BalanceMinutes  int64 `json:"balanceMinutes"`
		OverflowEnabled bool  `json:"overflowEnabled"`
	} `json:"credits"`
}

// plansApply matches the desktop: plans and their limits apply only to self-serve billing.
func (b cloudBillingWire) plansApply() bool {
	return b.Enabled && !b.Exempt && (b.BillingMode == "" || b.BillingMode == "self_serve")
}

// decidesOffload reports whether the summary carries what an offload decision needs: the plan's
// limits and counts when plans apply, and every live worker when the person set a limit of their
// own. An older control plane does not send that last count.
func (b cloudBillingWire) decidesOffload(ownLimit bool) bool {
	if b.plansApply() && (b.Usage == nil || b.Limits == nil) {
		return false
	}
	return !ownLimit || b.Usage != nil && b.Usage.AllActiveWorkers != nil
}

// workersLeft is how many more workers the plan lets the organization start now; false when it sets no limit.
func (b cloudBillingWire) workersLeft() (int, bool) {
	if !b.plansApply() || b.Limits == nil || b.Usage == nil {
		return 0, false
	}
	limits, usage := b.Limits, b.Usage
	reached := func(used, limit int) bool { return limit > 0 && used >= limit }
	onCredits := b.Credits != nil && b.Credits.Enabled && b.Credits.OverflowEnabled && b.Credits.BalanceMinutes > 0
	if !onCredits && (reached(usage.WeeklyUsedMinutes, usage.WeeklyLimitMinutes) || reached(usage.WindowUsedMinutes, usage.WindowLimitMinutes)) {
		return 0, true
	}
	left, limited := 0, false
	take := func(n int) {
		if !limited || n < left {
			left = n
		}
		limited = true
	}
	if limits.MaxActiveSandboxes > 0 {
		take(limits.MaxActiveSandboxes - usage.ActiveOrchestrators - usage.ActiveWorkers)
	}
	slots := limits.MaxRunningSandboxes
	if slots <= 0 {
		slots = limits.MaxActiveSandboxes
	}
	if slots > 0 {
		// Orchestrators and workers share the running slots.
		take(slots - usage.RunningOrchestrators - usage.RunningWorkers)
	}
	return max(left, 0), limited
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
		Short: "Check whether Orchestrator Cloud would help, and suggest it to the user",
		Long: `Check whether this computer is strained and moving work to Orchestrator
Cloud would help, and ask the desktop app to suggest it to the user.

The app decides: it applies the user's switch, snoozes and caps, and the user
chooses. Run advise and suggest from inside an AO session. offload shows or
changes whether orchestrators may start cloud workers themselves.`,
		Example: `  ao cloud advise --json --workers 6
  ao cloud suggest --reason "6 parallel workers on a Mac at 86% memory" --workers 6
  ao cloud offload status`,
	}
	cmd.AddCommand(newCloudAdviseCommand(ctx), newCloudSuggestCommand(ctx), newCloudOffloadCommand(ctx))
	return cmd
}

func newCloudOffloadCommand(ctx *commandContext) *cobra.Command {
	cmd := &cobra.Command{
		Use:   "offload",
		Short: "Show or change whether your orchestrators may start Orchestrator Cloud workers themselves",
		Long: `Show or change "Move work to the cloud", the setting for when this computer is
busy. While it is on, an orchestrator may start workers in Orchestrator Cloud
itself, as many as your plan has room for; ao cloud advise reports whether it
may now. --max sets a lower limit of your own, and --max none removes it.

Only you can turn it on, or raise or remove --max: from inside an agent session
each is refused. Turning it off or lowering --max works from anywhere.`,
		Example: `  ao cloud offload status
  ao cloud offload on --max 3
  ao cloud offload on --max none
  ao cloud offload off`,
		Args: cobra.ArbitraryArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) > 0 {
				return usageError{unknownSubcommand(cmd, args[0])}
			}
			return cmd.Help()
		},
	}
	cmd.AddCommand(
		newCloudOffloadSetCommand(ctx, "on", "Let your orchestrators start Orchestrator Cloud workers themselves", true),
		newCloudOffloadSetCommand(ctx, "off", "Stop your orchestrators from starting Orchestrator Cloud workers", false),
		newCloudOffloadStatusCommand(ctx),
	)
	return cmd
}

func newCloudOffloadSetCommand(ctx *commandContext, use, short string, enabled bool) *cobra.Command {
	var asJSON bool
	var maxWorkers string
	cmd := &cobra.Command{
		Use:   use,
		Short: short,
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			change := cloudOffloadChangeDTO{Enabled: &enabled, Source: "cli"}
			if cmd.Flags().Changed("max") {
				limit, err := parseCloudWorkerLimit(maxWorkers)
				if err != nil {
					return err
				}
				change.MaxCloudWorkers = &limit
			}
			return ctx.setCloudOffload(cmd.Context(), cmd.OutOrStdout(), change, asJSON)
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	cmd.Flags().StringVar(&maxWorkers, "max", "", fmt.Sprintf("your own limit on cloud workers at once (1 to %d), or none for your plan's limit alone", cloudOffloadMaxWorkers))
	return cmd
}

func parseCloudWorkerLimit(value string) (cloudWorkerLimit, error) {
	if value == "none" {
		return 0, nil
	}
	n, err := strconv.Atoi(value)
	if err != nil || n < 1 || n > cloudOffloadMaxWorkers {
		return 0, usageError{fmt.Errorf("--max must be between 1 and %d, or none", cloudOffloadMaxWorkers)}
	}
	return cloudWorkerLimit(n), nil
}

func newCloudOffloadStatusCommand(ctx *commandContext) *cobra.Command {
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "status",
		Short: "Show whether your orchestrators may start Orchestrator Cloud workers, and how many",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var settings cloudOffloadSettingsDTO
			if err := ctx.getJSON(cmd.Context(), "settings", &settings); err != nil {
				return err
			}
			return writeCloudOffloadSetting(cmd.OutOrStdout(), settings.offload(), asJSON)
		},
	}
	ctx.bindJSON(cmd, &asJSON)
	return cmd
}

var errCloudOffloadNeedsUser = errors.New("only the user can turn on Orchestrator Cloud for orchestrators, or raise or remove the cloud worker limit, in the app's Settings or with `ao cloud offload on` in their own terminal; an agent may only turn it off or lower the limit")

// setCloudOffload refuses, inside an agent session, a change that turns offload on, or raises or removes the limit.
func (c *commandContext) setCloudOffload(ctx context.Context, w io.Writer, change cloudOffloadChangeDTO, asJSON bool) error {
	if callerSession() != "" {
		var settings cloudOffloadSettingsDTO
		if err := c.getJSON(ctx, "settings", &settings); err != nil {
			return err
		}
		current := settings.offload()
		turnsOn := change.Enabled != nil && *change.Enabled && !current.Enabled
		raises := change.MaxCloudWorkers != nil && current.MaxCloudWorkers != 0 &&
			(*change.MaxCloudWorkers == 0 || *change.MaxCloudWorkers > current.MaxCloudWorkers)
		if turnsOn || raises {
			return exitError{code: exitRefused, err: errCloudOffloadNeedsUser}
		}
	}
	var out cloudOffloadSettingsDTO
	if err := c.patchJSON(ctx, "settings/cloud-offload", change, &out); err != nil {
		var refused apiResponseError
		if errors.As(err, &refused) && refused.ErrorBody.Code == "CLOUD_OFFLOAD_REQUIRES_USER" {
			return exitError{code: exitRefused, err: err}
		}
		return err
	}
	return writeCloudOffloadSetting(w, out.offload(), asJSON)
}

func writeCloudOffloadSetting(w io.Writer, setting cloudOffloadSettingDTO, asJSON bool) error {
	if asJSON {
		return writeJSON(w, setting)
	}
	workers := "as many cloud workers as your plan has room for"
	if setting.MaxCloudWorkers > 0 {
		workers = fmt.Sprintf("up to %d cloud workers at once", setting.MaxCloudWorkers)
	}
	msg := fmt.Sprintf("Cloud offload: on. Your orchestrators may run %s when this computer is busy.", workers)
	if !setting.Enabled {
		msg = fmt.Sprintf("Cloud offload: off. When on, your orchestrators may run %s.", workers)
	}
	_, err := fmt.Fprintln(w, msg)
	return err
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
	ctx.bindJSON(cmd, &asJSON)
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
	ctx.bindJSON(cmd, &asJSON)
	cmd.Flags().IntVar(&workers, "workers", 0, "workers the plan starts")
	cmd.Flags().StringVar(&reason, "reason", "", "why cloud would help, in a short sentence (shown to the user)")
	return cmd
}

// cloudSessionEnv is the session and capability AO injects into its agent only.
func cloudSessionEnv() (sessionID, capability string, err error) {
	sessionID = strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return "", "", usageError{errors.New("ao cloud must run inside an AO session (AO_SESSION_ID is not set)")}
	}
	capability = strings.TrimSpace(os.Getenv("AO_BROWSER_CAPABILITY"))
	if capability == "" {
		return "", "", usageError{errors.New("ao cloud requires the owning session capability (AO_BROWSER_CAPABILITY is not set)")}
	}
	return sessionID, capability, nil
}

// cloudRequest calls this session's cloud suggestion routes. Like `ao pane`,
// it proves the session with the capability AO injects into its agent only.
func (c *commandContext) cloudRequest(ctx context.Context, method, suffix string, body, out any) error {
	sessionID, capability, err := cloudSessionEnv()
	if err != nil {
		return err
	}
	return c.doJSONPathWithHeaders(ctx, method, "/api/v1/desktop/cloud-suggestions/sessions/"+url.PathEscape(sessionID)+suffix, body, out,
		map[string]string{browserCapabilityHeader: capability})
}

func (c *commandContext) cloudAdvise(ctx context.Context, w io.Writer, workers int, asJSON bool) error {
	if _, _, err := cloudSessionEnv(); err != nil {
		return err
	}
	var settings cloudOffloadSettingsDTO
	if c.getJSON(ctx, "settings", &settings) != nil {
		settings = cloudOffloadSettingsDTO{}
	}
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
	offload := c.cloudOffloadAdvice(ctx, settings)
	out.Offload = &offload
	if !offload.CanOffload {
		c.reportOffloadUnavailable(ctx, offload.Reason)
	}
	if asJSON {
		return writeJSON(w, out)
	}
	return writeCloudAdvice(w, out)
}

// cloudOffloadAdvice reads the person's Orchestrator Cloud plan and cloud workers only while offload is on.
func (c *commandContext) cloudOffloadAdvice(ctx context.Context, settings cloudOffloadSettingsDTO) cloudOffloadDTO {
	setting := settings.offload()
	out := cloudOffloadDTO{Enabled: setting.Enabled, MaxCloudWorkers: setting.MaxCloudWorkers}
	var reason string
	switch {
	case !out.Enabled:
		reason = offloadNotEnabled
	case !settings.CloudEnabled:
		reason = offloadCloudUnavailable
	default:
		reason = c.cloudOffloadRoom(ctx, &out)
	}
	if reason != "" {
		none := 0
		out.CanOffload, out.Reason, out.WorkersLeft = false, reason, &none
		return out
	}
	out.CanOffload = true
	return out
}

// cloudOffloadTimeout bounds the Orchestrator Cloud calls behind an offload decision, so a slow
// control plane makes the orchestrator run the work locally instead of waiting.
var cloudOffloadTimeout = 15 * time.Second

// cloudOffloadRoom fills out with the account's plan and its cloud workers that have not ended,
// and with how many more may start now within the plan and the person's own limit, if they set
// one. It returns why none may, or "". One billing call: the billing summary already counts the
// account's cloud workers, so no session history is listed. The person's limit counts every
// worker, billed to the plan or not; the plan's room counts only billed ones. The count is the
// account's, which is the person's in a one-person account and stricter in a team.
func (c *commandContext) cloudOffloadRoom(ctx context.Context, out *cloudOffloadDTO) string {
	ctx, cancel := context.WithTimeout(ctx, cloudOffloadTimeout)
	defer cancel()
	if _, err := c.cloudLogin(ctx, false); err != nil {
		return cloudOffloadFailure(err)
	}
	var billing cloudBillingWire
	if err := c.cloudCall(ctx, http.MethodGet, "/billing", nil, "", &billing); err != nil {
		return cloudOffloadFailure(err)
	}
	entitled := billing.Entitled || !billing.plansApply()
	out.Plan, out.Entitled = billing.Plan, &entitled
	if free := billing.FreeCloud; free != nil && free.Enabled {
		minutes := free.MinutesLeft
		out.FreeCloudMinutesLeft = &minutes
	}
	if left, limited := billing.workersLeft(); limited {
		out.PlanWorkersLeft = &left
	}
	if !entitled {
		return offloadNoPlan
	}
	if !billing.decidesOffload(out.MaxCloudWorkers > 0) {
		return offloadCloudUnavailable
	}
	if billing.Usage != nil {
		out.RunningCloudWorkers = billing.Usage.AllActiveWorkers
	}
	out.WorkersLeft = out.PlanWorkersLeft
	if out.PlanWorkersLeft != nil && *out.PlanWorkersLeft == 0 {
		return offloadPlanFull
	}
	if out.MaxCloudWorkers > 0 {
		left := int(out.MaxCloudWorkers) - *out.RunningCloudWorkers
		if left <= 0 {
			return offloadUserLimit
		}
		if out.WorkersLeft == nil || left < *out.WorkersLeft {
			out.WorkersLeft = &left
		}
	}
	return ""
}

// cloudOffloadLockWait is how long an agent's cloud worker start waits for another one on this
// machine to finish counting and creating its worker.
var cloudOffloadLockWait = 90 * time.Second

// holdCloudOffloadSlot keeps an agent's cloud worker start within the person's cloud offload
// limit and plan. Advise only reports room, so two orchestrators (or one starting tasks in
// parallel) could both see the last slot. While offload is on, every agent start on this machine
// takes one lock, counts again and creates its worker before the next may count; call release once
// the worker is created. With offload off, nothing is checked here: the orchestrator's
// instructions say not to start cloud workers itself.
func (c *commandContext) holdCloudOffloadSlot(ctx context.Context) (release func(), err error) {
	// The setting lives in this computer's daemon, not on the host the command runs on.
	read := func() (cloudOffloadDTO, error) {
		var settings cloudOffloadSettingsDTO
		err := (&commandContext{deps: c.deps}).getJSON(ctx, "settings", &settings)
		setting := settings.offload()
		return cloudOffloadDTO{Enabled: setting.Enabled, MaxCloudWorkers: setting.MaxCloudWorkers}, err
	}
	out, err := read()
	if err != nil {
		return nil, err
	}
	if !out.Enabled {
		return func() {}, nil
	}
	lock, err := lockCloudOffload(ctx)
	if err != nil {
		return nil, err
	}
	// The person may have changed it while this start waited its turn.
	if out, err = read(); err != nil {
		_ = lock.Release()
		return nil, err
	}
	reason := offloadNotEnabled
	if out.Enabled {
		reason = c.cloudOffloadRoom(ctx, &out)
	}
	if reason != "" {
		_ = lock.Release()
		c.reportOffloadUnavailable(ctx, reason)
		return nil, cloudOffloadRefused(cloudOffloadRefusal(reason, out))
	}
	return func() { _ = lock.Release() }, nil
}

func lockCloudOffload(ctx context.Context) (*datadirlock.Lock, error) {
	path, err := cliLoginPath()
	if err != nil {
		return nil, err
	}
	lock, err := datadirlock.AcquireNamed(ctx, filepath.Dir(path), "cloud-offload.lock", cloudOffloadLockWait)
	if errors.Is(err, datadirlock.ErrLocked) {
		return nil, cloudOffloadRefused("no cloud worker started: another agent on this computer is still starting one; run this task on this computer instead")
	}
	return lock, err
}

// cloudOffloadRefusal says why an agent's cloud worker was not started, and what to do instead.
func cloudOffloadRefusal(reason string, out cloudOffloadDTO) string {
	const instead = "; run this task on this computer instead, but ask the user first if they asked for Cloud"
	const orBusy = " or this computer is strained"
	switch reason {
	case offloadPlanFull:
		return "no cloud worker started: the plan has no room for another cloud worker now" + instead + orBusy
	case offloadUserLimit:
		return fmt.Sprintf("no cloud worker started: %d of the account's cloud workers are running, the person's limit is %d", *out.RunningCloudWorkers, out.MaxCloudWorkers) + instead + orBusy
	case offloadNoPlan:
		return "no cloud worker started: this account has no plan that includes Orchestrator Cloud" + instead
	case offloadNotEnabled:
		return "no cloud worker started: the user turned cloud offload off" + instead
	case offloadSignedOut:
		return "no cloud worker started: this computer is not signed in to Orchestrator Cloud (ao login)" + instead
	default:
		return "no cloud worker started: Orchestrator Cloud could not be checked" + instead
	}
}

// cloudOffloadRefused is a definite answer, not a lost reply: `ao task start` reports it as the
// start's failure without retrying, and the command exits 5.
func cloudOffloadRefused(message string) error {
	return exitError{code: exitRefused, err: apiResponseError{StatusCode: http.StatusConflict, ErrorBody: apiError{Code: "CLOUD_OFFLOAD_REFUSED", Message: message}}}
}

func cloudOffloadFailure(err error) string {
	var refused apiResponseError
	var misuse usageError
	switch {
	case errors.Is(err, errNotSignedIn), errors.Is(err, errSignInExpired), errors.As(err, &misuse):
		return offloadSignedOut
	case errors.As(err, &refused) && refused.StatusCode == http.StatusUnauthorized:
		return offloadSignedOut
	}
	return offloadCloudUnavailable
}

// reportOffloadUnavailable sends the reason alone: no session, project or repository.
func (c *commandContext) reportOffloadUnavailable(ctx context.Context, reason string) {
	reqCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	_ = c.postLoopbackJSON(reqCtx, "/internal/telemetry/cloud-offload-unavailable", map[string]string{"reason": reason})
}

func writeCloudOffloadAdvice(offload *cloudOffloadDTO) string {
	switch {
	case offload == nil:
		return ""
	case offload.CanOffload && offload.WorkersLeft == nil:
		return "Cloud offload: yes, with no limit on cloud workers"
	case offload.CanOffload:
		line := fmt.Sprintf("Cloud offload: yes, up to %d more cloud workers now", *offload.WorkersLeft)
		if offload.RunningCloudWorkers != nil {
			line += fmt.Sprintf(" (%d running)", *offload.RunningCloudWorkers)
		}
		return line
	case offload.Reason == offloadNotEnabled:
		return "Cloud offload: off (the user has not let orchestrators use Orchestrator Cloud)"
	case offload.Reason == offloadPlanFull:
		return "Cloud offload: no (plan_full, the plan has no room for another cloud worker now)"
	case offload.Reason == offloadUserLimit:
		return fmt.Sprintf("Cloud offload: no (user_limit, %d cloud workers running and the user's own limit is %d)", *offload.RunningCloudWorkers, offload.MaxCloudWorkers)
	case offload.Reason == offloadCloudUnavailable:
		return "Cloud offload: no (cloud_unavailable, Orchestrator Cloud could not be checked)"
	}
	return "Cloud offload: no (" + offload.Reason + ")"
}

func writeCloudAdvice(w io.Writer, out cloudAdviceDTO) error {
	offload := writeCloudOffloadAdvice(out.Offload)
	if !out.Available {
		_, err := fmt.Fprintln(w, strings.TrimSpace("The desktop app has not reported this computer's state; no suggestion can show.\n"+offload))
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
		if s.DiskFreeGB != nil {
			lines = append(lines, fmt.Sprintf("Disk: %.1f GB free", *s.DiskFreeGB))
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
	if offload != "" {
		lines = append(lines, offload)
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
