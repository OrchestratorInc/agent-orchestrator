package cli

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/spf13/cobra"
)

type cloudSpawnRequest struct {
	ProjectID       string `json:"projectId"`
	Kind            string `json:"kind"`
	Harness         string `json:"harness"`
	DisplayName     string `json:"displayName"`
	NameFromPrompt  bool   `json:"nameFromPrompt,omitempty"`
	Prompt          string `json:"prompt"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	ComputerID      string `json:"computerId,omitempty"`
	InterfaceMode   string `json:"interfaceMode,omitempty"`
}

type spawnedComputer struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func (c *commandContext) cloudSpawn(ctx context.Context, req cloudSpawnRequest, key string) (cloudSessionWire, error) {
	req.InterfaceMode = cmp.Or(req.InterfaceMode, "chat")
	var res struct {
		Session cloudSessionWire `json:"session"`
	}
	err := c.cloudCall(ctx, http.MethodPost, "/sessions", req, key, &res)
	return res.Session, err
}

func (c *commandContext) findCloudComputer(ctx context.Context, nameOrID string) (*cloudComputer, error) {
	if strings.HasPrefix(nameOrID, "c_") {
		var computer cloudComputer
		if err := c.cloudCall(ctx, http.MethodGet, computerPath(nameOrID, ""), nil, "", &computer); err != nil {
			return nil, err
		}
		return &computer, nil
	}
	computers, err := c.cloudComputers(ctx, nameOrID)
	if err != nil {
		return nil, err
	}
	for i := range computers {
		if computers[i].Name == nameOrID {
			return &computers[i], nil
		}
	}
	return nil, nil
}

func savedLinkedHost(name string) (byID, byLabel bool) {
	login, err := readCLILogin()
	if err != nil || login == nil {
		return false, false
	}
	byID = slices.ContainsFunc(login.Hosts, func(h accountHost) bool { return h.HostID == name })
	byLabel = slices.ContainsFunc(login.Hosts, func(h accountHost) bool { return strings.EqualFold(h.Label, name) })
	return byID, byLabel
}

func (c *commandContext) spawnPlacement(ctx context.Context, computerFlag string) (*cloudComputer, bool, error) {
	computerFlag = strings.TrimSpace(computerFlag)
	switch {
	case computerFlag != "" && c.host != "":
		return nil, false, usageError{errors.New("--computer and --host cannot be used together")}
	case computerFlag != "" && os.Getenv(agentTokenEnv) != "":
		return nil, false, exitError{code: exitRefused, err: errors.New("--computer is refused while " + agentTokenEnv + " is set: it would run as your signed-in account, not as the token")}
	case computerFlag != "":
		computer, err := c.findCloudComputer(ctx, computerFlag)
		if err != nil {
			return nil, false, oacError(err)
		}
		if computer == nil {
			return nil, false, apiResponseError{StatusCode: http.StatusNotFound, ErrorBody: apiError{Code: "COMPUTER_NOT_FOUND", Message: fmt.Sprintf("no cloud computer named %q", computerFlag)}}
		}
		c.host = "cloud"
		return computer, true, nil
	case c.host == "":
		return nil, false, nil
	case c.onCloud():
		return nil, true, nil
	}
	byID, linked := savedLinkedHost(c.host)
	if byID {
		return nil, false, nil
	}
	linked = linked && !strings.HasPrefix(c.host, "c_")
	computer, _ := c.findCloudComputer(ctx, c.host)
	if computer != nil && computer.ID != c.host && !linked {
		// The saved list of linked machines may predate a machine linked since;
		// a name is only taken for a cloud computer once the list is current.
		// Without a sign-in (an API key alone) no machine can be linked.
		if saved, _ := readCLILogin(); saved != nil {
			login, _, err := c.refreshAccountHostsSession(ctx)
			if err != nil {
				return nil, false, fmt.Errorf("could not check whether %q also names one of your linked machines (%w); pass --computer %s for the cloud computer, or the machine's id from `ao hosts --kind linked`", c.host, err, c.host)
			}
			if slices.ContainsFunc(login.Hosts, func(h accountHost) bool { return h.HostID == c.host }) {
				return nil, false, nil
			}
			linked = slices.ContainsFunc(login.Hosts, func(h accountHost) bool { return strings.EqualFold(h.Label, c.host) })
		}
	}
	switch {
	case linked && computer != nil:
		return nil, false, usageError{apiResponseError{StatusCode: http.StatusConflict, ErrorBody: apiError{Code: "HOST_AMBIGUOUS",
			Message: fmt.Sprintf("%q names both a linked machine and a cloud computer; pass the machine's id from `ao hosts`, or --computer %s for the cloud computer", c.host, c.host)}}}
	case computer != nil:
		c.host = "cloud"
		return computer, true, nil
	}
	return nil, false, nil
}

func (c *commandContext) cloudSpawnProject(ctx context.Context, explicit string, computer *cloudComputer) (cloudProjectWire, error) {
	explicit = strings.TrimSpace(explicit)
	if explicit == "" && computer != nil && computer.Project != nil {
		return c.cloudProject(ctx, computer.Project.ID)
	}
	projects, err := cloudPages[cloudProjectWire](ctx, c, "/projects", url.Values{})
	if err != nil {
		return cloudProjectWire{}, err
	}
	if explicit != "" {
		for _, p := range projects {
			if p.ID == explicit || strings.EqualFold(p.DisplayName, explicit) {
				return p, nil
			}
		}
		return cloudProjectWire{}, usageError{fmt.Errorf("no Orchestrator Cloud project %q; list them with `ao project ls --host cloud`", explicit)}
	}
	if len(projects) == 1 {
		return projects[0], nil
	}
	names := make([]string, 0, len(projects))
	for _, p := range projects {
		names = append(names, p.DisplayName)
	}
	return cloudProjectWire{}, usageError{fmt.Errorf("pass -p PROJECT: the organization has %d projects (%s)", len(projects), strings.Join(names, ", "))}
}

func (c *commandContext) spawnOnCloud(cmd *cobra.Command, opts spawnOptions, computer *cloudComputer) error {
	if c.dryRun {
		return usageError{errors.New("--dry-run is not available on Orchestrator Cloud")}
	}
	for _, unsupported := range []struct {
		flag string
		set  bool
	}{
		{"--standalone", opts.standalone}, {"--branch", opts.branch != ""}, {"--base", opts.baseBranch != ""}, {"--issue", opts.issue != ""},
		{"--claim-pr", opts.claimPR != ""}, {"--output", opts.output != ""}, {"--account", opts.account != ""}, {"--permission", opts.permission != ""},
	} {
		if unsupported.set {
			return usageError{fmt.Errorf("%s is not available for a session on Orchestrator Cloud", unsupported.flag)}
		}
	}
	ctx := cmd.Context()
	kind := cmp.Or(opts.kind, "worker")
	project, err := c.cloudSpawnProject(ctx, opts.project, computer)
	if err != nil {
		return err
	}
	harness := strings.TrimSpace(opts.harness)
	if harness == "" {
		harness = project.Config.Worker.Agent
		if kind == "orchestrator" {
			harness = project.Config.Orchestrator.Agent
		}
	}
	if harness == "" {
		if harness, err = c.cloudHarness(ctx, ""); err != nil {
			return err
		}
	}
	name, fromPrompt := strings.TrimSpace(opts.name), false
	if name == "" {
		cut := []rune(oneLine(opts.prompt))
		name = strings.TrimSpace(string(cut[:min(len(cut), maxDisplayNameLen)]))
		fromPrompt = name != "" && slices.Contains(c.cloud.features, "session.nameFromPrompt")
		name = cmp.Or(name, harness)
	}
	req := cloudSpawnRequest{ProjectID: project.ID, Kind: kind, Harness: harness, DisplayName: name, NameFromPrompt: fromPrompt, Prompt: opts.prompt,
		Model: strings.TrimSpace(opts.model), ReasoningEffort: strings.TrimSpace(opts.effort)}
	if opts.mode == "tui" {
		req.InterfaceMode = "tui"
	}
	var placed *spawnedComputer
	if computer != nil {
		req.ComputerID = computer.ID
		placed = &spawnedComputer{ID: computer.ID, Name: computer.Name}
	}
	session, err := c.cloudSpawn(ctx, req, uuid.NewString())
	if err != nil {
		return oacError(err)
	}
	dto := session.dto(c.cloud.orgID)
	res := spawnResult{Session: spawnedSession{ID: dto.ID, URL: dto.URL, Status: dto.Status, DisplayName: cmp.Or(dto.DisplayName, name), ProvisionState: dto.ProvisionState, ProvisionError: dto.ProvisionError}}
	out := cmd.OutOrStdout()
	if opts.json {
		return writeJSON(out, struct {
			spawnResult
			Computer *spawnedComputer `json:"computer,omitempty"`
		}{res, placed})
	}
	where := "on Orchestrator Cloud"
	if placed != nil {
		where = "on cloud computer " + placed.Name
		if computer.State != "awake" {
			where += " (" + computer.stateLabel() + "; it starts once the computer is awake)"
		}
	}
	_, err = fmt.Fprintf(out, "spawned session %s %q (%s) %s\n", res.Session.ID, res.Session.DisplayName, cmp.Or(res.Session.Status, "starting"), where)
	return err
}

func (c *commandContext) cloudSpawnFromDaemonRequest(ctx context.Context, payload []byte) (any, error) {
	var req struct {
		ProjectID   string `json:"projectId"`
		Kind        string `json:"kind"`
		Harness     string `json:"harness"`
		DisplayName string `json:"displayName"`
		Prompt      string `json:"prompt"`
		Model       string `json:"model"`
		Effort      string `json:"effort"`
		ComputerID  string `json:"computerId"`
	}
	if err := json.Unmarshal(payload, &req); err != nil {
		return nil, err
	}
	harness := req.Harness
	if harness == "" {
		var err error
		if harness, err = c.cloudHarness(ctx, ""); err != nil {
			return nil, err
		}
	}
	session, err := c.cloudSpawn(ctx, cloudSpawnRequest{ProjectID: req.ProjectID, Kind: cmp.Or(req.Kind, "worker"), Harness: harness,
		DisplayName: cmp.Or(strings.TrimSpace(req.DisplayName), harness), Prompt: req.Prompt, Model: req.Model, ReasoningEffort: req.Effort, ComputerID: req.ComputerID}, uuid.NewString())
	if err != nil {
		return nil, err
	}
	dto := session.dto(c.cloud.orgID)
	return spawnResult{Session: spawnedSession{ID: dto.ID, URL: dto.URL, Status: dto.Status, DisplayName: dto.DisplayName, ProvisionState: dto.ProvisionState, ProvisionError: dto.ProvisionError}}, nil
}
