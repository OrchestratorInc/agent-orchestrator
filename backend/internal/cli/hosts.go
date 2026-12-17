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
	"slices"
	"strconv"
	"strings"
	"sync"
	"text/tabwriter"
	"time"

	"github.com/google/uuid"
	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/pkg/oacfile"
)

type accountHostJSON struct {
	Name        string        `json:"name"`
	HostID      string        `json:"hostId"`
	URL         string        `json:"url"`
	Online      bool          `json:"online"`
	ThisMachine bool          `json:"thisMachine"`
	Kind        string        `json:"kind"`
	State       string        `json:"state,omitempty"`
	Owner       string        `json:"owner,omitempty"`
	Image       string        `json:"image,omitempty"`
	Sessions    *hostSessions `json:"sessions,omitempty"`
	ManagedBy   string        `json:"managedBy,omitempty"`
}

type hostSessions struct {
	Running int `json:"running"`
	Max     int `json:"max"`
}

type computerPerson struct {
	ID    string `json:"id"`
	Email string `json:"email"`
}

type cloudComputer struct {
	ID         string          `json:"id"`
	Name       string          `json:"name"`
	State      string          `json:"state"`
	Transition string          `json:"transition"`
	Owner      *computerPerson `json:"owner"`
	Shared     *struct {
		All     bool             `json:"all"`
		Members []computerPerson `json:"members"`
	} `json:"shared"`
	Image struct {
		Name           string `json:"name"`
		Version        int    `json:"version"`
		DesiredVersion int    `json:"desiredVersion"`
	} `json:"image"`
	MaxSessions int `json:"maxSessions"`
	Sessions    struct {
		Running int `json:"running"`
	} `json:"sessions"`
	Project *struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"project"`
	ManagedBy string `json:"managedBy"`
	LastError *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"lastError"`
}

func (c cloudComputer) stateLabel() string {
	if c.Transition != "" {
		return c.State + " (" + c.Transition + ")"
	}
	return c.State
}

func (c cloudComputer) ownerLabel() string {
	switch {
	case c.Owner != nil:
		return c.Owner.Email
	case c.Shared != nil && c.Shared.All:
		return "org"
	}
	return "shared"
}

func (c cloudComputer) imageLabel() string {
	label := c.Image.Name + "@" + strconv.Itoa(c.Image.Version)
	if c.Image.DesiredVersion > c.Image.Version {
		label += " -> @" + strconv.Itoa(c.Image.DesiredVersion)
	}
	return label
}

func (c cloudComputer) hostJSON() accountHostJSON {
	return accountHostJSON{
		Name: c.Name, HostID: c.ID, Online: c.State != "error" && c.State != "deleted", Kind: "cloud", State: c.State,
		Owner: c.ownerLabel(), Image: c.imageLabel(), Sessions: &hostSessions{Running: c.Sessions.Running, Max: c.MaxSessions}, ManagedBy: c.ManagedBy,
	}
}

func newHostsCommand(ctx *commandContext) *cobra.Command {
	var kind string
	cmd := markJSON(&cobra.Command{
		Use:   "hosts",
		Short: "List your Orchestrator account's machines and cloud computers",
		Long: "List your Orchestrator account's machines and whether each one answers now, and your organization's cloud computers with their state. Run a command on one with --host NAME, for example `ao session ls --host build-box` or `ao spawn --host qa-box --prompt \"...\"`.\n\n" +
			"Run `ao login` first. `ao remote on` adds this machine to the list; `ao hosts create` makes a cloud computer.",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			if kind != "" && kind != "linked" && kind != "cloud" {
				return usageError{fmt.Errorf("--kind must be linked or cloud, not %q", kind)}
			}
			return ctx.listAccountHosts(cmd, kind)
		},
	})
	cmd.Flags().StringVar(&kind, "kind", "", "Only linked machines or only cloud computers")
	ctx.cloudCommand(cmd)
	// Listing machines is not refused under AO_TOKEN; changing a computer is.
	delete(cmd.Annotations, accountAnnotation)
	cmd.AddCommand(newHostsCreateCommand(ctx), newHostsSetCommand(ctx), newHostsSleepCommand(ctx), newHostsWakeCommand(ctx), newHostsRebuildCommand(ctx), newHostsRemoveCommand(ctx))
	return cmd
}

func (c *commandContext) listLinkedHosts(cmd *cobra.Command) ([]accountHostJSON, error) {
	login, session, err := c.refreshAccountHostsSession(cmd.Context())
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(os.Getenv(cloudKeyEnv)) == "" {
		c.pendingCloud = &cloudAccount{root: strings.TrimRight(login.CloudURL, "/"), token: session.AccessToken}
	}
	var local remoteHostStatus
	_ = c.doJSON(cmd.Context(), http.MethodGet, "mobile/status", nil, &local)
	client := *c.deps.HTTPClient
	client.Timeout = 2 * time.Second
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	online := make([]bool, len(login.Hosts))
	var wg sync.WaitGroup
	for i, host := range login.Hosts {
		if host.URL == "" {
			continue
		}
		wg.Go(func() {
			online[i] = c.checkHostIdentity(cmd.Context(), &client, host, strings.TrimRight(host.URL, "/")) == nil
		})
	}
	wg.Wait()
	hosts := make([]accountHostJSON, len(login.Hosts))
	for i, host := range login.Hosts {
		hosts[i] = accountHostJSON{Name: host.Label, HostID: host.HostID, URL: host.URL, Online: online[i], ThisMachine: local.HostID != "" && host.HostID == local.HostID, Kind: "linked"}
	}
	return hosts, nil
}

func (c *commandContext) cloudComputers(ctx context.Context, name string) ([]cloudComputer, error) {
	rel := "/computers"
	if name != "" {
		rel += "?" + url.Values{"name": {name}}.Encode()
	}
	var res struct {
		Computers []cloudComputer `json:"computers"`
	}
	err := c.cloudCall(ctx, http.MethodGet, rel, nil, "", &res)
	return res.Computers, err
}

func (c *commandContext) listAccountHosts(cmd *cobra.Command, kind string) error {
	keyOnly := false
	var linked []accountHostJSON
	if kind != "cloud" {
		var err error
		linked, err = c.listLinkedHosts(cmd)
		switch {
		case errors.Is(err, errNotSignedIn) && strings.TrimSpace(os.Getenv(cloudKeyEnv)) != "" && kind == "":
			keyOnly = true
		case err != nil:
			return err
		}
	}
	var computers []cloudComputer
	if kind != "linked" {
		var err error
		computers, err = c.cloudComputers(cmd.Context(), "")
		if err != nil && (kind == "cloud" || keyOnly) {
			return oacError(err)
		}
	}
	out := cmd.OutOrStdout()
	if c.json {
		hosts := append([]accountHostJSON{}, linked...)
		for _, computer := range computers {
			hosts = append(hosts, computer.hostJSON())
		}
		return writeJSON(out, map[string][]accountHostJSON{"hosts": hosts})
	}
	if keyOnly {
		if _, err := fmt.Fprintln(cmd.ErrOrStderr(), "Linked machines need `ao login`; listing cloud computers only."); err != nil {
			return err
		}
	}
	if len(computers) == 0 && kind != "cloud" && !keyOnly {
		return writeLinkedHosts(out, linked)
	}
	if len(computers) == 0 && len(linked) == 0 {
		_, err := fmt.Fprintln(out, "No cloud computers. Make one with `ao hosts create NAME --image IMAGE`, or declare one in orchestrator.yaml.")
		return err
	}
	writer := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	if _, err := fmt.Fprintln(writer, "NAME\tKIND\tSTATE\tOWNER\tIMAGE\tSESSIONS\tMANAGED BY"); err != nil {
		return err
	}
	for _, host := range linked {
		name, state := host.Name, "offline"
		if host.ThisMachine {
			name += " (this machine)"
		}
		if host.Online {
			state = "online"
		}
		if _, err := fmt.Fprintf(writer, "%s\tlinked\t%s\tyou\t-\t-\t-\n", name, state); err != nil {
			return err
		}
	}
	for _, computer := range computers {
		if _, err := fmt.Fprintf(writer, "%s\tcloud\t%s\t%s\t%s\t%d/%d\t%s\n", computer.Name, computer.stateLabel(), computer.ownerLabel(), computer.imageLabel(), computer.Sessions.Running, computer.MaxSessions, dash(computer.ManagedBy)); err != nil {
			return err
		}
	}
	return writer.Flush()
}

func writeLinkedHosts(out io.Writer, hosts []accountHostJSON) error {
	if len(hosts) == 0 {
		_, err := fmt.Fprintln(out, "No machines on your account. On a machine, run `ao remote on`.")
		return err
	}
	writer := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	if _, err := fmt.Fprintln(writer, "NAME\tID\tSTATUS\tADDRESS"); err != nil {
		return err
	}
	for _, host := range hosts {
		name := host.Name
		if host.ThisMachine {
			name += " (this machine)"
		}
		status := "offline"
		if host.Online {
			status = "online"
		}
		if _, err := fmt.Fprintf(writer, "%s\t%s\t%s\t%s\n", name, host.HostID, status, host.URL); err != nil {
			return err
		}
	}
	return writer.Flush()
}

type computerFlags struct {
	image, size, sleepAfter, deepSleepAfter, shared, project string
	desktop                                                  bool
	maxSessions                                              int
}

func (f *computerFlags) register(cmd *cobra.Command) {
	fl := cmd.Flags()
	fl.StringVar(&f.image, "image", "", "The image it runs, by name (see `ao images`)")
	fl.StringVar(&f.size, "size", "", "small, default, large or xlarge")
	fl.BoolVar(&f.desktop, "desktop", false, "Give it a desktop (needs an image with one)")
	fl.IntVar(&f.maxSessions, "max-sessions", 0, "Sessions it runs at once, 1 to 16")
	fl.StringVar(&f.sleepAfter, "sleep-after", "", "Idle time before it sleeps, such as 15m (5m to 7d)")
	fl.StringVar(&f.deepSleepAfter, "deep-sleep-after", "", "Time asleep before deep sleep, such as 24h (1h to 30d), or never")
	fl.StringVar(&f.project, "project", "", "Default project for sessions started on it, by id or name")
}

func (f *computerFlags) body(cmd *cobra.Command) (map[string]any, error) {
	body := map[string]any{}
	changed := cmd.Flags().Changed
	if changed("image") {
		body["image"] = f.image
	}
	if changed("size") {
		if !slices.Contains(oacfile.Sizes, f.size) {
			return nil, usageError{fmt.Errorf("--size must be small, default, large or xlarge, not %q", f.size)}
		}
		body["size"] = f.size
	}
	if changed("desktop") {
		body["desktop"] = f.desktop
	}
	if changed("max-sessions") {
		if f.maxSessions < 1 || f.maxSessions > 16 {
			return nil, usageError{errors.New("--max-sessions must be from 1 to 16")}
		}
		body["maxSessions"] = f.maxSessions
	}
	if changed("sleep-after") {
		if _, err := oacfile.ParseDuration(f.sleepAfter); err != nil {
			return nil, usageError{fmt.Errorf("--sleep-after: %w", err)}
		}
		body["sleepAfter"] = f.sleepAfter
	}
	if changed("deep-sleep-after") {
		if _, err := oacfile.ParseDuration(f.deepSleepAfter); err != nil && f.deepSleepAfter != oacfile.Never {
			return nil, usageError{fmt.Errorf("--deep-sleep-after: %w, or never", err)}
		}
		body["deepSleepAfter"] = f.deepSleepAfter
	}
	if changed("project") {
		if f.project == "" {
			body["project"] = nil
		} else {
			body["project"] = f.project
		}
	}
	if changed("shared") {
		if f.shared == "org" {
			body["shared"] = "org"
		} else {
			var members []string
			for _, email := range strings.Split(f.shared, ",") {
				if email = strings.TrimSpace(email); email != "" {
					members = append(members, email)
				}
			}
			if len(members) == 0 {
				return nil, usageError{errors.New("--shared takes member emails separated by commas, or org")}
			}
			body["shared"] = members
		}
	}
	return body, nil
}

func (c *commandContext) printComputer(cmd *cobra.Command, raw json.RawMessage, verb string) error {
	if c.json {
		return writeJSON(cmd.OutOrStdout(), raw)
	}
	var computer cloudComputer
	if err := json.Unmarshal(raw, &computer); err != nil {
		return err
	}
	_, err := fmt.Fprintf(cmd.OutOrStdout(), "%s %s: %s, %s, %d/%d sessions.\n", verb, computer.Name, computer.stateLabel(), computer.imageLabel(), computer.Sessions.Running, computer.MaxSessions)
	return err
}

func computerPath(name, action string) string {
	path := "/computers/" + url.PathEscape(name)
	if action != "" {
		path += "/" + action
	}
	return path
}

func newHostsCreateCommand(ctx *commandContext) *cobra.Command {
	var f computerFlags
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "create NAME",
		Short: "Make a cloud computer",
		Long:  "Make a cloud computer outside any orchestrator file (`ao adopt computer NAME` brings it under one). It is yours unless --shared names members (or org), which needs an organization owner or admin.",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !cmd.Flags().Changed("image") {
				return usageError{errors.New("--image is required; list images with `ao images`")}
			}
			body, err := f.body(cmd)
			if err != nil {
				return err
			}
			body["name"] = args[0]
			var raw json.RawMessage
			if err := ctx.cloudCall(cmd.Context(), http.MethodPost, "/computers", body, uuid.NewString(), &raw); err != nil {
				return oacError(err)
			}
			return ctx.printComputer(cmd, raw, "Created")
		},
	}
	f.register(cmd)
	cmd.Flags().StringVar(&f.shared, "shared", "", "Share it: member emails separated by commas, or org for every member")
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}

func newHostsSetCommand(ctx *commandContext) *cobra.Command {
	var f computerFlags
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "set NAME",
		Short: "Change a cloud computer",
		Long:  "Change a cloud computer's settings. A new image or size takes effect at its next wake from deep sleep or `ao hosts rebuild`, keeping /workspace. On a computer an orchestrator file manages, the next `ao plan` shows the change as drift. --project \"\" clears the default project.",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			body, err := f.body(cmd)
			if err != nil {
				return err
			}
			if len(body) == 0 {
				return usageError{errors.New("nothing to change; pass a flag such as --max-sessions 2")}
			}
			var raw json.RawMessage
			if err := ctx.cloudCall(cmd.Context(), http.MethodPatch, computerPath(args[0], ""), body, "", &raw); err != nil {
				return oacError(err)
			}
			return ctx.printComputer(cmd, raw, "Changed")
		},
	}
	f.register(cmd)
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}

func newHostsSleepCommand(ctx *commandContext) *cobra.Command {
	var deep, force, asJSON bool
	cmd := &cobra.Command{
		Use:   "sleep NAME",
		Short: "Put a cloud computer to sleep",
		Long:  "Put a cloud computer to sleep now, keeping memory and disk, or into deep sleep with --deep (the VM is removed, the disk kept; waking takes longer). With sessions running on it, --force pauses them first.",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			var raw json.RawMessage
			if err := ctx.cloudCall(cmd.Context(), http.MethodPost, computerPath(args[0], "sleep"), map[string]bool{"deep": deep, "force": force}, "", &raw); err != nil {
				return oacError(err)
			}
			return ctx.printComputer(cmd, raw, "Sleeping")
		},
	}
	cmd.Flags().BoolVar(&deep, "deep", false, "Deep sleep: remove the VM and keep the disk")
	cmd.Flags().BoolVar(&force, "force", false, "Pause the sessions running on it first")
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}

func (c *commandContext) computerAction(cmd *cobra.Command, name, action string, wait bool, timeout time.Duration) error {
	var raw json.RawMessage
	if err := c.cloudCall(cmd.Context(), http.MethodPost, computerPath(name, action), nil, "", &raw); err != nil {
		return oacError(err)
	}
	verb := map[string]string{"wake": "Waking", "rebuild": "Rebuilding"}[action]
	if !wait {
		return c.printComputer(cmd, raw, verb)
	}
	deadline := c.deps.Now().Add(timeout)
	for {
		var computer cloudComputer
		if err := json.Unmarshal(raw, &computer); err != nil {
			return err
		}
		switch {
		case computer.State == "awake" && computer.Transition == "":
			return c.printComputer(cmd, raw, "Awake:")
		case computer.State == "error":
			reason := "unknown error"
			if computer.LastError != nil {
				reason = strings.TrimSpace(computer.LastError.Code + " " + computer.LastError.Message)
			}
			return fmt.Errorf("%s is in error: %s; retry with `ao hosts wake %s`", computer.Name, reason, computer.Name)
		case c.deps.Now().After(deadline):
			return exitError{code: exitTimedOut, err: fmt.Errorf("%s is still %s after %s", computer.Name, computer.stateLabel(), timeout)}
		}
		c.deps.Sleep(oacPollInterval)
		raw = nil
		if err := c.cloudCall(cmd.Context(), http.MethodGet, computerPath(name, ""), nil, "", &raw); err != nil {
			return err
		}
	}
}

func newHostsWakeCommand(ctx *commandContext) *cobra.Command {
	var wait, asJSON bool
	var timeout time.Duration
	cmd := &cobra.Command{
		Use:   "wake NAME",
		Short: "Wake a cloud computer",
		Long:  "Wake a cloud computer (or retry one in error). --wait returns once it is awake.",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.computerAction(cmd, args[0], "wake", wait, timeout)
		},
	}
	cmd.Flags().BoolVar(&wait, "wait", false, "Wait until it is awake")
	cmd.Flags().DurationVar(&timeout, "timeout", 15*time.Minute, "How long --wait waits")
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}

func newHostsRebuildCommand(ctx *commandContext) *cobra.Command {
	var wait, asJSON bool
	var timeout time.Duration
	cmd := &cobra.Command{
		Use:   "rebuild NAME",
		Short: "Move a cloud computer to its new image or size now",
		Long:  "Move a cloud computer to its desired image version and size now: its sessions are paused, /workspace (repositories, home, logins) is kept, everything else is replaced. --wait returns once it is awake again.",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.computerAction(cmd, args[0], "rebuild", wait, timeout)
		},
	}
	cmd.Flags().BoolVar(&wait, "wait", false, "Wait until it is awake again")
	cmd.Flags().DurationVar(&timeout, "timeout", 30*time.Minute, "How long --wait waits")
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}

func newHostsRemoveCommand(ctx *commandContext) *cobra.Command {
	var force, asJSON bool
	cmd := &cobra.Command{
		Use:   "rm NAME",
		Short: "Delete a cloud computer",
		Long:  "Delete a cloud computer with its disk and snapshots. Needs --force. A computer an orchestrator file manages is deleted only by applying that file with --prune --allow-destroy.",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !force {
				return usageError{fmt.Errorf("deleting %s removes its disk; pass --force", args[0])}
			}
			if err := ctx.cloudCall(cmd.Context(), http.MethodDelete, computerPath(args[0], "")+"?force=true", nil, "", nil); err != nil {
				return oacError(err)
			}
			return ctx.printResult(cmd.OutOrStdout(), map[string]string{"deleted": args[0]}, "Deleting "+args[0]+".")
		},
	}
	cmd.Flags().BoolVar(&force, "force", false, "Confirm the deletion")
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}

type cloudImage struct {
	Name           string `json:"name"`
	CurrentVersion int    `json:"currentVersion"`
	Versions       []struct {
		Version int `json:"version"`
		Builds  []struct {
			ID    string `json:"id"`
			Size  string `json:"size"`
			State string `json:"state"`
		} `json:"builds"`
	} `json:"versions"`
	ManagedBy string `json:"managedBy"`
}

func newImagesCommand(ctx *commandContext) *cobra.Command {
	cmd := markJSON(&cobra.Command{
		Use:   "images",
		Short: "List your organization's computer images",
		Long:  "List the images cloud computers run, with their current version. Images are declared in orchestrator.yaml.",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			var raw json.RawMessage
			if err := ctx.cloudCall(cmd.Context(), http.MethodGet, "/images", nil, "", &raw); err != nil {
				return oacError(err)
			}
			if ctx.json {
				return writeJSON(cmd.OutOrStdout(), raw)
			}
			var res struct {
				Images []cloudImage `json:"images"`
			}
			if err := json.Unmarshal(raw, &res); err != nil {
				return err
			}
			if len(res.Images) == 0 {
				_, err := fmt.Fprintln(cmd.OutOrStdout(), "No images. Declare one under images: in orchestrator.yaml and apply it.")
				return err
			}
			writer := tabwriter.NewWriter(cmd.OutOrStdout(), 0, 4, 2, ' ', 0)
			if _, err := fmt.Fprintln(writer, "NAME\tVERSION\tBUILDS\tMANAGED BY"); err != nil {
				return err
			}
			for _, image := range res.Images {
				var builds []string
				for _, v := range image.Versions {
					if v.Version != image.CurrentVersion {
						continue
					}
					for _, b := range v.Builds {
						builds = append(builds, b.Size+" "+b.State)
					}
				}
				if _, err := fmt.Fprintf(writer, "%s\t@%d\t%s\t%s\n", image.Name, image.CurrentVersion, dash(strings.Join(builds, ", ")), dash(image.ManagedBy)); err != nil {
					return err
				}
			}
			return writer.Flush()
		},
	})
	ctx.cloudCommand(cmd)
	cmd.AddCommand(newImagesLogsCommand(ctx), newImagesBuildCommand(ctx))
	return cmd
}

func newImagesLogsCommand(ctx *commandContext) *cobra.Command {
	var size string
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "logs NAME[@VERSION]",
		Short: "Show what an image build printed",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			name, versionText, pinned := strings.Cut(args[0], "@")
			var image cloudImage
			if err := ctx.cloudCall(cmd.Context(), http.MethodGet, "/images/"+url.PathEscape(name), nil, "", &image); err != nil {
				return oacError(err)
			}
			version := image.CurrentVersion
			if pinned {
				n, err := strconv.Atoi(versionText)
				if err != nil || n < 1 {
					return usageError{fmt.Errorf("%q is not a version; use NAME@4", args[0])}
				}
				version = n
			}
			buildID := ""
			for _, v := range image.Versions {
				for _, b := range v.Builds {
					if v.Version == version && b.Size == size {
						buildID = b.ID
					}
				}
			}
			if buildID == "" {
				return fmt.Errorf("%s@%d has no %s build", name, version, size)
			}
			var raw json.RawMessage
			if err := ctx.cloudCall(cmd.Context(), http.MethodGet, "/images/"+url.PathEscape(name)+"/builds/"+url.PathEscape(buildID)+"/log", nil, "", &raw); err != nil {
				return oacError(err)
			}
			if ctx.json {
				return writeJSON(cmd.OutOrStdout(), raw)
			}
			var log struct {
				Steps []struct {
					Command  string `json:"command"`
					ExitCode *int   `json:"exitCode"`
					Output   string `json:"output"`
				} `json:"steps"`
			}
			if err := json.Unmarshal(raw, &log); err != nil {
				return err
			}
			out := cmd.OutOrStdout()
			for _, step := range log.Steps {
				exit := "not run"
				if step.ExitCode != nil {
					exit = "exit " + strconv.Itoa(*step.ExitCode)
				}
				if _, err := fmt.Fprintf(out, "$ %s\n%s(%s)\n\n", step.Command, step.Output, exit); err != nil {
					return err
				}
			}
			return nil
		},
	}
	cmd.Flags().StringVar(&size, "size", "default", "The build's size")
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}

func newImagesBuildCommand(ctx *commandContext) *cobra.Command {
	var size string
	var version int
	var asJSON bool
	cmd := &cobra.Command{
		Use:   "build NAME",
		Short: "Build an image now",
		Long:  "Build an image's current version (or --version) for a size now, instead of when a computer first needs it. Organization owners and admins only.",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			body := map[string]any{"size": size}
			if version > 0 {
				body["version"] = version
			}
			var raw json.RawMessage
			if err := ctx.cloudCall(cmd.Context(), http.MethodPost, "/images/"+url.PathEscape(args[0])+"/builds", body, "", &raw); err != nil {
				return oacError(err)
			}
			if ctx.json {
				return writeJSON(cmd.OutOrStdout(), raw)
			}
			var build struct {
				Version int    `json:"version"`
				Size    string `json:"size"`
				State   string `json:"state"`
			}
			if err := json.Unmarshal(raw, &build); err != nil {
				return err
			}
			_, err := fmt.Fprintf(cmd.OutOrStdout(), "Build of %s@%d (%s): %s. Follow it with `ao images logs %s@%d --size %s`.\n", args[0], build.Version, build.Size, build.State, args[0], build.Version, build.Size)
			return err
		},
	}
	cmd.Flags().StringVar(&size, "size", "default", "The size to build")
	cmd.Flags().IntVar(&version, "version", 0, "The version to build (default: the current one)")
	ctx.bindJSON(cmd, &asJSON)
	return ctx.cloudCommand(cmd)
}
