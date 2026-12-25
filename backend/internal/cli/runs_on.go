package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

const (
	runsOnAuto  = "auto"
	runsOnHere  = "here"
	runsOnCloud = "cloud"

	runsOnUsage = "Where the worker runs: auto, here (this computer), cloud, or the name of another of your computers that has the project (default: the orchestrator's setting, else auto)"
)

// workerPlace is where a new worker runs.
type workerPlace struct {
	Place string `json:"place"`
	Name  string `json:"name"`
	// Why says what decided, when nobody named the place.
	Why string `json:"why,omitempty"`
}

func (p workerPlace) String() string {
	text := "Runs in Cloud."
	if p.Place != runsOnCloud {
		text = "Runs on " + p.Name + "."
	}
	if p.Why != "" {
		text += " " + p.Why
	}
	return text
}

func here(why string) *workerPlace {
	return &workerPlace{Place: domain.WorkersRunOnComputer, Name: "this computer", Why: why}
}

// newWorker is a worker that may start in another place.
type newWorker struct {
	name, prompt, model, effort, permission, output string
	// harness is the agent asked for, else the project's. Only one that was
	// asked for is never swapped for an agent that Cloud has a login for.
	harness      string
	harnessAsked bool
	// temporaryBrowser starts its browser signed out, which Cloud can't do.
	temporaryBrowser bool
	// hereOnly names the given flags that only work on this computer.
	hereOnly []string
}

// placeWorker decides where a new worker of a project of this computer runs and
// starts it when that is another place. Without an id the caller starts it
// here. place is nil while projects run in one place only.
func (c *commandContext) placeWorker(ctx context.Context, project projectDetails, runsOn string, w newWorker) (place *workerPlace, id string, err error) {
	runsOn = strings.TrimSpace(runsOn)
	if c.host != "" {
		if runsOn != "" {
			return nil, "", usageError{errors.New("--runs-on and --host cannot be used together: --host already names the computer")}
		}
		return nil, "", nil
	}
	if c.dryRun {
		return nil, "", nil
	}
	if strings.EqualFold(runsOn, runsOnHere) || strings.EqualFold(runsOn, domain.WorkersRunOnComputer) {
		return here(""), "", nil
	}
	named := runsOn != "" && !strings.EqualFold(runsOn, runsOnAuto)
	if os.Getenv(agentTokenEnv) != "" {
		if named {
			return nil, "", exitError{code: exitRefused, err: errors.New("--runs-on " + runsOn + " is refused while " + agentTokenEnv + " is set: it would run as your signed-in account, not as the token")}
		}
		return nil, "", nil
	}
	if !named && !project.OtherPlaces {
		return nil, "", nil
	}
	known, err := c.placesOf(ctx, project.ID)
	if err != nil {
		if !named {
			return nil, "", nil
		}
		return nil, "", err
	}
	var local localProject
	if err := c.getJSON(ctx, "projects/"+url.PathEscape(project.ID), &local); err != nil {
		return nil, "", err
	}
	if runsOn == "" {
		runsOn = cmp.Or(local.Project.Identity.WorkersRunOn, runsOnAuto)
	}
	switch {
	case runsOn == domain.WorkersRunOnComputer, runsOn == known.HostID:
		return here(""), "", nil
	case strings.EqualFold(runsOn, runsOnAuto):
		return c.autoPlace(ctx, project, local, known, w)
	case strings.EqualFold(runsOn, runsOnCloud):
		id, err := c.startInCloud(ctx, project, local, known, w, true)
		return &workerPlace{Place: runsOnCloud, Name: "Cloud"}, id, err
	}
	return c.startOnComputer(ctx, project, known, runsOn, w)
}

// placesOf reads where a project's sessions can run, or fails when that is
// only this computer.
func (c *commandContext) placesOf(ctx context.Context, project string) (linkedProjects, error) {
	known, err := c.linkedProjects(ctx, project)
	var refused apiResponseError
	if err != nil && (!errors.As(err, &refused) || refused.StatusCode != http.StatusNotFound) {
		return known, err
	}
	if err != nil || !known.Available {
		return known, hintedError{errors.New("this computer is not connected to Orchestrator Cloud, so its projects run only here"), "sign in to Orchestrator Cloud in the app, or stay on this computer with `here`"}
	}
	return known, nil
}

// computer finds another computer that has the project, by name or id.
func (l linkedProjects) computer(project, name string) (linkedPlace, error) {
	var found []linkedPlace
	for _, p := range l.Projects {
		for _, place := range p.Places {
			if place.Place != domain.PlaceCloud && place.Place != l.HostID && (place.Place == name || strings.EqualFold(place.Name, name)) {
				found = append(found, place)
			}
		}
	}
	switch len(found) {
	case 1:
		return found[0], nil
	case 0:
		return linkedPlace{}, hintedError{fmt.Errorf("none of your other computers named %q has project %s", name, project),
			"`ao session ls --everywhere` shows where it runs; choose `here`, or ask the user"}
	}
	return linkedPlace{}, hintedError{fmt.Errorf("%d of your computers are named %q", len(found), name), "pass the ID of one from `ao hosts`"}
}

// workersRunOnValue is what the orchestrator's setting stores for a place that
// a person writes as in --runs-on.
func (c *commandContext) workersRunOnValue(ctx context.Context, project, runsOn string) (string, error) {
	runsOn = strings.TrimSpace(runsOn)
	switch strings.ToLower(runsOn) {
	case "", runsOnAuto:
		return domain.WorkersRunOnAuto, nil
	case runsOnHere, domain.WorkersRunOnComputer:
		return domain.WorkersRunOnComputer, nil
	}
	known, err := c.placesOf(ctx, project)
	if err != nil || strings.EqualFold(runsOn, runsOnCloud) {
		return domain.WorkersRunOnCloud, err
	}
	place, err := known.computer(project, runsOn)
	return place.Place, err
}

// autoPlace keeps a worker on this computer, unless it is busy and Cloud can
// take the worker. When both are full it starts nothing: that is a question for
// the user.
func (c *commandContext) autoPlace(ctx context.Context, project projectDetails, local localProject, known linkedProjects, w newWorker) (*workerPlace, string, error) {
	if !c.computerBusy(ctx) {
		return here("It is not busy."), "", nil
	}
	id, err := c.startInCloud(ctx, project, local, known, w, false)
	var maybe unconfirmedStartError
	var full cloudFullError
	switch {
	case err == nil:
		return &workerPlace{Place: runsOnCloud, Name: "Cloud", Why: "This computer is busy."}, id, nil
	case errors.As(err, &maybe):
		// It may run there, and it must not run twice.
		return nil, "", err
	case errors.As(err, &full):
		return nil, "", hintedError{exitError{code: exitRefused, err: fmt.Errorf("this computer is busy, and Cloud has no room for another worker: %w", full)},
			"ask the user what to do: wait until a worker finishes, run it here anyway (--runs-on here), or upgrade the plan"}
	}
	return here("It is busy, but Cloud can't take this worker: " + strings.TrimSuffix(err.Error(), ".") + "."), "", nil
}

// computerBusy says that the desktop app reports this computer as strained.
// Only an agent in a session can ask; any other caller works here by default.
func (c *commandContext) computerBusy(ctx context.Context) bool {
	var advice cloudAdviceDTO
	err := c.cloudRequest(ctx, http.MethodGet, "/advice", nil, &advice)
	return err == nil && advice.Available && advice.Signals != nil && advice.Signals.Strained
}

// cloudFullError says that the plan has no room for one more worker now.
type cloudFullError struct{ message string }

func (e cloudFullError) Error() string { return e.message }

// unconfirmedStartError says that a worker may have started in another place.
type unconfirmedStartError struct {
	place string
	err   error
}

func (e unconfirmedStartError) Error() string {
	return "could not confirm that the worker started " + e.place + ": " + e.err.Error()
}
func (e unconfirmedStartError) Unwrap() error { return e.err }
func (unconfirmedStartError) errorHint() string {
	return "check `ao session ls --everywhere` before starting it again, so it does not run twice"
}

// startInCloud starts the worker in the project's Cloud place. asked says that
// the user, or their setting, wants it there: then a missing Cloud place is
// made, and a full plan is a question for the user.
func (c *commandContext) startInCloud(ctx context.Context, project projectDetails, local localProject, known linkedProjects, w newWorker, asked bool) (string, error) {
	if w.temporaryBrowser {
		return "", usageError{errors.New("--temporary-browser does not work in Cloud; leave it out or pass --runs-on here")}
	}
	if len(w.hereOnly) > 0 {
		return "", usageError{fmt.Errorf("%s only on this computer; leave it out or pass --runs-on here", joinedFlags(w.hereOnly))}
	}
	id, err := c.startThroughApp(ctx, project.ID, w, asked)
	var maybe unconfirmedStartError
	if errors.Is(err, errNoCloudApp) && !errors.As(err, &maybe) {
		id, err = c.startSignedIn(ctx, project, local, known, w, asked)
	}
	var full cloudFullError
	if asked && errors.As(err, &full) {
		return "", hintedError{exitError{code: exitRefused, err: fmt.Errorf("nothing started: Cloud has no room for another worker: %w", full)},
			"ask the user what to do: wait until a Cloud worker finishes, run it on this computer (--runs-on here), or upgrade the plan"}
	}
	if err != nil {
		return "", err
	}
	c.reportsHere(ctx, project.ID, runsOnCloud, id)
	return id, nil
}

// errNoCloudApp says that the desktop app cannot start a worker in Cloud for
// this command, and has not.
var errNoCloudApp = fmt.Errorf("the Orchestrator app cannot start a worker in Cloud now: %w", errNotDelivered)

// appCloudStartTimeout is over the two minutes that the daemon waits for the app.
const appCloudStartTimeout = 150 * time.Second

// startThroughApp has the desktop app, which is signed in to Orchestrator
// Cloud, start the worker there. Only an agent in a session can ask it.
func (c *commandContext) startThroughApp(ctx context.Context, project string, w newWorker, asked bool) (string, error) {
	session, capability := strings.TrimSpace(os.Getenv("AO_SESSION_ID")), strings.TrimSpace(os.Getenv("AO_BROWSER_CAPABILITY"))
	if session == "" || capability == "" {
		return "", errNoCloudApp
	}
	req := cloudWorkerRequestDTO{
		ProjectID: project, ClientRequestID: uuid.NewString(), Prompt: w.prompt, DisplayName: w.name, Harness: w.harness, HarnessAsked: w.harnessAsked,
		Model: w.model, ReasoningEffort: w.effort, ApprovalMode: w.permission, RequestedOutput: w.output, Asked: asked,
	}
	id, err := startOnce(ctx, "in Cloud", func() (string, error) {
		var out struct {
			SessionID string `json:"sessionId"`
		}
		err := c.doJSONPathWithHeadersAndTimeout(ctx, http.MethodPost, "/api/v1/desktop/cloud-workers/sessions/"+url.PathEscape(session)+"/requests", req, &out,
			map[string]string{browserCapabilityHeader: capability}, appCloudStartTimeout)
		var refused apiResponseError
		if errors.As(err, &refused) && (refused.ErrorBody.Code == "CLOUD_APP_UNAVAILABLE" || refused.StatusCode == http.StatusNotFound || refused.StatusCode == http.StatusNotImplemented) {
			return "", errNoCloudApp
		}
		return out.SessionID, err
	})
	var refused apiResponseError
	if errors.As(err, &refused) && refused.ErrorBody.Details.Full {
		return "", cloudFullError{refused.ErrorBody.Message}
	}
	return id, err
}

// cloudWorkerRequestDTO mirrors controllers.StartCloudWorkerRequest.
type cloudWorkerRequestDTO struct {
	ProjectID       string `json:"projectId"`
	ClientRequestID string `json:"clientRequestId"`
	Prompt          string `json:"prompt"`
	DisplayName     string `json:"displayName,omitempty"`
	Harness         string `json:"harness,omitempty"`
	HarnessAsked    bool   `json:"harnessAsked,omitempty"`
	Model           string `json:"model,omitempty"`
	ReasoningEffort string `json:"reasoningEffort,omitempty"`
	ApprovalMode    string `json:"approvalMode,omitempty"`
	RequestedOutput string `json:"requestedOutput,omitempty"`
	Asked           bool   `json:"asked"`
}

// startSignedIn starts the worker in Cloud with this CLI's own sign-in.
func (c *commandContext) startSignedIn(ctx context.Context, project projectDetails, local localProject, known linkedProjects, w newWorker, asked bool) (string, error) {
	if len(known.Projects) > 0 {
		c.org = known.Projects[0].OrgID
	}
	account, err := c.cloudLogin(ctx, false)
	if errors.Is(err, errNotSignedIn) {
		return "", hintedError{errors.New("nothing here is signed in to Orchestrator Cloud"), "open the Orchestrator app and sign in to Orchestrator Cloud, or run `ao login`"}
	}
	if err != nil {
		return "", err
	}
	if !slices.Contains(account.features, "project-computers") {
		return "", linkingUnavailable(apiResponseError{StatusCode: http.StatusNotFound})
	}
	harness, err := c.cloudWorkerHarness(ctx, w)
	if err != nil {
		return "", err
	}
	var billing cloudBillingWire
	// The control plane has the last word when the worker starts.
	if err := c.cloudCall(ctx, http.MethodGet, "/billing", nil, "", &billing); err == nil {
		if reason := billing.full(); reason != "" {
			if !asked && len(known.Projects) == 0 {
				// Without a place there, room in Cloud would not help.
				if id, err := c.sameOrchestratorInCloud(ctx, local); err != nil || id == "" {
					return "", cmp.Or(err, errNoCloudPlace)
				}
			}
			return "", cloudFullError{reason}
		}
	}
	cloudProject, err := c.cloudPlace(ctx, project, local, known, asked)
	if err != nil {
		return "", err
	}
	body := map[string]any{
		"projectId": cloudProject, "kind": string(domain.KindWorker), "harness": harness, "displayName": w.name, "prompt": w.prompt,
		"forOrchestrator": true, // reportsHere
	}
	for field, value := range map[string]string{"model": w.model, "reasoningEffort": w.effort, "approvalMode": w.permission, "requestedOutput": w.output} {
		if value != "" {
			body[field] = value
		}
	}
	key := uuid.NewString()
	id, err := startOnce(ctx, "in Cloud", func() (string, error) { return c.cloudCreateSession(ctx, body, key) })
	var refused apiResponseError
	if errors.As(err, &refused) && cloudFullCodes[refused.ErrorBody.Code] {
		return "", cloudFullError{refused.ErrorBody.Message}
	}
	return id, err
}

// startOnce runs start, and a second time when the answer was lost. start sends
// one key both times, so that the second try finds the worker of the first.
func startOnce(ctx context.Context, place string, start func() (string, error)) (string, error) {
	id, err := start()
	lost := answerLost(err)
	if lost && ctx.Err() == nil {
		id, err = start()
	}
	switch {
	case err != nil && (lost || answerLost(err)):
		return "", unconfirmedStartError{place, err}
	case err == nil && id == "":
		return "", unconfirmedStartError{place, errors.New("the answer names no session")}
	}
	return id, err
}

// answerLost says that a failed request may have been carried out.
func answerLost(err error) bool {
	var refused apiResponseError
	if errors.As(err, &refused) {
		return refused.StatusCode >= http.StatusInternalServerError
	}
	return err != nil && !errors.Is(err, errNotDelivered)
}

// cloudFullCodes are the control plane's refusals for a plan with no room.
var cloudFullCodes = map[string]bool{
	"WORKER_SLOTS_FULL": true, "SESSION_LIMIT_REACHED": true, "WINDOW_LIMIT_REACHED": true, "WEEKLY_LIMIT_REACHED": true,
	"PLAN_REQUIRED": true, "FREE_CLOUD_USED": true, "CREDITS_REQUIRED": true,
}

// cloudBillingWire is the part of Orchestrator Cloud's billing summary that
// says whether one more worker fits.
type cloudBillingWire struct {
	Enabled     bool   `json:"enabled"`
	BillingMode string `json:"billingMode"`
	Exempt      bool   `json:"exempt"`
	Entitled    bool   `json:"entitled"`
	Limits      *struct {
		MaxActiveSandboxes  int `json:"maxActiveSandboxes"`
		MaxRunningSandboxes int `json:"maxRunningSandboxes"`
		OrchestratorSlots   int `json:"orchestratorSlots"`
	} `json:"limits"`
	Usage *struct {
		WindowUsedMinutes   int `json:"windowUsedMinutes"`
		WindowLimitMinutes  int `json:"windowLimitMinutes"`
		WeeklyUsedMinutes   int `json:"weeklyUsedMinutes"`
		WeeklyLimitMinutes  int `json:"weeklyLimitMinutes"`
		ActiveOrchestrators int `json:"activeOrchestrators"`
		ActiveWorkers       int `json:"activeWorkers"`
		RunningWorkers      int `json:"runningWorkers"`
	} `json:"usage"`
	FreeCloud *struct {
		Eligible    bool `json:"eligible"`
		MinutesLeft int  `json:"minutesLeft"`
	} `json:"freeCloud"`
	Credits *struct {
		Enabled         bool  `json:"enabled"`
		BalanceMinutes  int64 `json:"balanceMinutes"`
		OverflowEnabled bool  `json:"overflowEnabled"`
	} `json:"credits"`
}

// full says why the plan has no room for one more worker now, or "" when it
// has, or when that is not known.
func (b cloudBillingWire) full() string {
	if !b.Enabled || b.Exempt || (b.BillingMode != "" && b.BillingMode != "self_serve") {
		return ""
	}
	if !b.Entitled {
		if free := b.FreeCloud; free != nil && free.Eligible && free.MinutesLeft > 0 {
			return ""
		}
		return "there is no active plan."
	}
	if b.Limits == nil || b.Usage == nil {
		return ""
	}
	reached := func(used, limit int) bool { return limit > 0 && used >= limit }
	limits, usage := b.Limits, b.Usage
	onCredits := b.Credits != nil && b.Credits.Enabled && b.Credits.OverflowEnabled && b.Credits.BalanceMinutes > 0
	if !onCredits && (reached(usage.WeeklyUsedMinutes, usage.WeeklyLimitMinutes) || reached(usage.WindowUsedMinutes, usage.WindowLimitMinutes)) {
		return "the plan's session hours are used up for now."
	}
	running := cmp.Or(limits.MaxRunningSandboxes, limits.MaxActiveSandboxes)
	if reached(usage.ActiveOrchestrators+usage.ActiveWorkers, limits.MaxActiveSandboxes) || (running > 0 && usage.RunningWorkers >= running-limits.OrchestratorSlots) {
		return "every worker slot of the plan is in use."
	}
	return ""
}

// cloudWorkerHarness is the agent the worker runs in Cloud: its own when that
// has a login there, else another one unless the caller asked for this one.
func (c *commandContext) cloudWorkerHarness(ctx context.Context, w newWorker) (string, error) {
	wanted := w.harness
	// Orchestrator Cloud's opencode is OpenCode 2.
	if wanted == string(domain.HarnessOpenCodeV2) {
		wanted = string(domain.HarnessOpenCode)
	}
	harness, err := c.cloudHarness(ctx, wanted)
	if err != nil || harness == wanted || wanted == "" {
		return harness, err
	}
	if w.harnessAsked || w.model != "" || w.effort != "" {
		return "", hintedError{fmt.Errorf("%s has no login in Orchestrator Cloud", wanted), "connect it there, or pass --agent " + harness}
	}
	return harness, nil
}

var errNoCloudPlace = errors.New("this project has no place in Cloud yet, and `--runs-on cloud` makes one")

// cloudPlace returns the Cloud project that is this one, with its repositories.
// Without a link it is the one with the same orchestrator, which it links. With
// create, one is made when there is none.
func (c *commandContext) cloudPlace(ctx context.Context, project projectDetails, local localProject, known linkedProjects, create bool) (string, error) {
	var repos projectReposResult
	if err := c.getJSON(ctx, "projects/"+url.PathEscape(project.ID)+"/repos", &repos); err != nil {
		return "", err
	}
	var wanted []string
	for _, repo := range repos.Repos {
		if key := domain.RepositoryKey(repo.Repo); strings.HasPrefix(key, "github.com/") && !slices.Contains(wanted, key) {
			wanted = append(wanted, key)
		}
	}
	if len(wanted) == 0 && len(known.Projects) == 0 {
		return "", errors.New("this project has no GitHub repository yet, and Cloud works from GitHub")
	}
	id := ""
	if len(known.Projects) > 0 {
		id = known.Projects[0].CloudProjectID
	}
	linked := id != ""
	var err error
	if !linked {
		if id, err = c.sameOrchestratorInCloud(ctx, local); err != nil {
			return "", err
		}
	}
	if id == "" {
		if !create {
			return "", errNoCloudPlace
		}
		if id, err = c.makeCloudProject(ctx, project.ID, local); err != nil {
			// The app may have made it at the same moment.
			made, findErr := c.sameOrchestratorInCloud(ctx, local)
			if findErr != nil || made == "" {
				return "", err
			}
			id = made
		} else if choices := cloudAgentChoices(project); len(choices) > 0 {
			// Without them it works too, with Cloud's own defaults.
			_ = c.cloudCall(ctx, http.MethodPatch, "/projects/"+url.PathEscape(id)+"/settings", map[string]any{"config": choices}, "", nil)
		}
	}
	if err := c.addCloudRepositories(ctx, id, wanted); err != nil {
		return "", err
	}
	if !linked {
		link := struct {
			LocalProjectID string `json:"localProjectId"`
			OwnWorkers     bool   `json:"ownWorkers"`
		}{project.ID, true}
		if err := c.cloudCall(ctx, http.MethodPut, projectComputerPath(id, known.HostID), link, "", nil); err != nil {
			return "", linkingUnavailable(err)
		}
		c.nudgeLinkedProjects(ctx, "")
	}
	return id, nil
}

// cloudAgentChoices are the agents, models and efforts chosen for a project
// here, as Cloud keeps them. Permissions stay out: each place has its own default.
func cloudAgentChoices(project projectDetails) map[string]any {
	if project.Config == nil {
		return nil
	}
	choices := map[string]any{}
	for role, own := range map[string]roleOverride{"worker": project.Config.Worker, "orchestrator": project.Config.Orchestrator} {
		agent := cmp.Or(own.Agent, project.Agent)
		if agent == string(domain.HarnessOpenCodeV2) {
			agent = string(domain.HarnessOpenCode)
		}
		// The daemon gives every agent the project's own choice, and a role's over it.
		config := map[string]string{}
		if model := cmp.Or(own.AgentConfig.Model, project.Config.AgentConfig.Model); model != "" {
			config["model"] = model
		}
		if effort := cmp.Or(own.AgentConfig.Effort, project.Config.AgentConfig.Effort); effort != "" {
			config["effort"] = effort
		}
		if !slices.Contains(cloudHarnessPriority, agent) || own.Agent == "" && len(config) == 0 {
			continue
		}
		choices[role] = map[string]any{"agent": agent, "agentConfig": config}
	}
	return choices
}

// sameOrchestratorInCloud is the Cloud project with this project's permanent
// orchestrator id, or "". Name and repository never join two projects.
func (c *commandContext) sameOrchestratorInCloud(ctx context.Context, local localProject) (string, error) {
	orchestrator := local.Project.Identity.OrchestratorID
	if orchestrator == "" {
		return "", nil
	}
	projects, err := cloudPages[cloudProjectWire](ctx, c, "/projects", url.Values{})
	for _, p := range projects {
		if p.Identity.OrchestratorID == orchestrator {
			return p.ID, nil
		}
	}
	return "", err
}

func (c *commandContext) addCloudRepositories(ctx context.Context, cloudProject string, wanted []string) error {
	path := "/projects/" + url.PathEscape(cloudProject) + "/repos"
	var has struct {
		Repositories []struct {
			URL string `json:"url"`
		} `json:"repositories"`
	}
	if err := c.cloudCall(ctx, http.MethodGet, path, nil, "", &has); err != nil {
		return err
	}
	missing := slices.DeleteFunc(slices.Clone(wanted), func(key string) bool {
		return slices.ContainsFunc(has.Repositories, func(repo struct {
			URL string `json:"url"`
		}) bool {
			return domain.RepositoryKey(repo.URL) == key
		})
	})
	if len(missing) == 0 {
		return nil
	}
	granted, err := cloudPages[struct {
		ID      string `json:"githubRepositoryId"`
		HTMLURL string `json:"htmlUrl"`
	}](ctx, c, "/github/repositories", url.Values{})
	if err != nil {
		return err
	}
	ids := map[string]string{}
	for _, repo := range granted {
		ids[domain.RepositoryKey(repo.HTMLURL)] = repo.ID
	}
	var refused []string
	for _, key := range missing {
		if ids[key] == "" {
			refused = append(refused, strings.TrimPrefix(key, "github.com/"))
		}
	}
	if len(refused) > 0 {
		return fmt.Errorf("give the Orchestrator GitHub App access to %s first", strings.Join(refused, ", "))
	}
	// One at a time: the first to join an empty project becomes its main one.
	for _, key := range missing {
		err := c.cloudCall(ctx, http.MethodPost, path, map[string]string{"githubRepositoryId": ids[key]}, "", nil)
		var refusal apiResponseError
		if err != nil && (!errors.As(err, &refusal) || refusal.ErrorBody.Code != "repository_already_added") {
			return err
		}
	}
	return nil
}

// startOnComputer starts the worker on another computer that has the project.
func (c *commandContext) startOnComputer(ctx context.Context, project projectDetails, known linkedProjects, name string, w newWorker) (*workerPlace, string, error) {
	place, err := known.computer(project.ID, name)
	if err != nil {
		return nil, "", err
	}
	if len(w.hereOnly) > 0 {
		return nil, "", usageError{fmt.Errorf("%s only on this computer; leave it out or pass --runs-on here", joinedFlags(w.hereOnly))}
	}
	harness := ""
	if w.harnessAsked {
		harness = w.harness
	}
	req := spawnRequest{
		ProjectID: place.LocalProjectID, Kind: string(domain.KindWorker), Harness: harness, Prompt: w.prompt, Model: w.model, Effort: w.effort,
		ApprovalMode: w.permission, RequestedOutput: w.output, DisplayName: w.name, DisplayNameExplicit: true, BrowserTemporary: w.temporaryBrowser, Async: true, ClientRequestID: uuid.NewString(),
	}
	c.host = place.Place
	id, err := startOnce(ctx, "on "+place.Name, func() (string, error) {
		var res spawnResult
		err := c.postSetupJSON(ctx, "sessions", req, &res)
		return res.Session.ID, err
	})
	c.host, c.hostID = "", ""
	if err != nil {
		return nil, "", fmt.Errorf("start the worker on %s: %w", place.Name, err)
	}
	c.reportsHere(ctx, project.ID, place.Place, id)
	return &workerPlace{Place: place.Place, Name: place.Name}, id, nil
}

// reportsHere has this computer take the reports of a worker it started in
// another place. The worker runs either way, so a failure is a warning.
func (c *commandContext) reportsHere(ctx context.Context, project, place, session string) {
	ctx = context.WithoutCancel(ctx)
	path := "linked-projects/" + url.PathEscape(project) + "/workers"
	worker := sessionRef{Place: place, SessionID: session}
	err := c.postJSON(ctx, path, worker, nil)
	if err != nil {
		err = c.postJSON(ctx, path, worker, nil)
	}
	if err != nil {
		_, _ = fmt.Fprintf(c.deps.Err, "warning: session %s runs, but its reports may not arrive here (%v); check it with `ao session get %s --place %s`\n", session, err, session, shellQuote(place))
	}
}

// startedElsewhere is the result of a spawn in another place.
func startedElsewhere(place *workerPlace, id, name string) spawnResult {
	return spawnResult{Session: spawnedSession{ID: id, Status: "starting", DisplayName: name}, RunsOn: place}
}

func joinedFlags(flags []string) string {
	if len(flags) == 1 {
		return flags[0] + " works"
	}
	return strings.Join(flags[:len(flags)-1], ", ") + " and " + flags[len(flags)-1] + " work"
}
