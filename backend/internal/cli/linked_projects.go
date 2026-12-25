package cli

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/google/uuid"
	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

// linkedProjects mirrors the daemon's LinkedProjectsResponse.
type linkedProjects struct {
	HostID string `json:"hostId"`
	// Available says that projects of this computer can run in other places too.
	Available bool            `json:"available,omitempty"`
	Projects  []linkedProject `json:"projects"`
}

type linkedProject struct {
	projectLink
	Sessions []remoteSession `json:"sessions"`
}

// projectLink says which Cloud project a local project is and where else it runs.
type projectLink struct {
	ProjectID      string        `json:"projectId"`
	OrgID          string        `json:"orgId"`
	CloudProjectID string        `json:"cloudProjectId"`
	LinkedAt       time.Time     `json:"linkedAt"`
	SyncedAt       time.Time     `json:"syncedAt"`
	Places         []linkedPlace `json:"places"`
}

type linkedPlace struct {
	Place          string     `json:"place"`
	Name           string     `json:"name"`
	LocalProjectID string     `json:"localProjectId,omitempty"`
	SyncedAt       *time.Time `json:"syncedAt,omitempty"`
	Reachable      bool       `json:"reachable"`
}

type sessionRef struct {
	Place     string `json:"place"`
	SessionID string `json:"sessionId"`
}

// remoteSession is a session of a linked project that runs in another place.
type remoteSession struct {
	ID           string              `json:"id"`
	ProjectID    string              `json:"projectId"`
	Kind         string              `json:"kind"`
	Title        string              `json:"title"`
	Harness      string              `json:"harness"`
	Status       string              `json:"status"`
	Ended        bool                `json:"ended,omitempty"`
	Branch       string              `json:"branch,omitempty"`
	PullRequests []remotePullRequest `json:"pullRequests,omitempty"`
	Parent       *sessionRef         `json:"parent,omitempty"`
	Place        string              `json:"place"`
	PlaceName    string              `json:"placeName"`
	SyncedAt     *time.Time          `json:"syncedAt,omitempty"`
	Reachable    bool                `json:"reachable"`
	LastReport   *remoteReport       `json:"lastReport,omitempty"`
	CreatedAt    time.Time           `json:"createdAt"`
	UpdatedAt    time.Time           `json:"updatedAt"`
	// ReportsHere is true when the project's orchestrator on this computer gets the session's reports.
	ReportsHere bool `json:"reportsHere,omitempty"`
	reportsTo   string
}

type remotePullRequest struct {
	URL    string `json:"url"`
	Number int    `json:"number"`
	State  string `json:"state"`
}

type remoteReport struct {
	ID    string    `json:"id"`
	State string    `json:"state"`
	Text  string    `json:"text"`
	At    time.Time `json:"at"`
}

func (c *commandContext) linkedProjects(ctx context.Context, project string) (linkedProjects, error) {
	var out linkedProjects
	path := "linked-projects"
	if project != "" {
		path += "?" + url.Values{"project": {project}}.Encode()
	}
	if err := c.getJSON(ctx, path, &out); err != nil {
		return out, err
	}
	for _, p := range out.Projects {
		names := map[string]string{out.HostID: "on this computer"}
		for _, place := range p.Places {
			names[place.Place] = onPlace(place.Name)
		}
		for i := range p.Sessions {
			sess := &p.Sessions[i]
			sess.ProjectID = p.ProjectID
			if sess.Parent != nil {
				sess.reportsTo = sess.Parent.SessionID + " " + cmp.Or(names[sess.Parent.Place], "on "+sess.Parent.Place)
			} else if sess.ReportsHere {
				sess.reportsTo = "the orchestrator on this computer"
			}
		}
	}
	return out, nil
}

// onlyPerson refuses an agent: a link shows a project's sessions in other places.
func (c *commandContext) onlyPerson(verb string) error {
	var who string
	switch {
	case c.fromSession != "":
		who = "an agent in a session"
	case os.Getenv(agentTokenEnv) != "":
		who = "an agent token"
	default:
		return nil
	}
	return exitError{code: exitRefused, err: fmt.Errorf("%s may not %s a project; ask the user to run this command in their own terminal", who, verb)}
}

type projectLinkOptions struct {
	cloudProject string
	create       bool
	computer     string
	json         bool
}

type projectLinkResult struct {
	ProjectID      string `json:"projectId"`
	HostID         string `json:"hostId"`
	CloudProjectID string `json:"cloudProjectId"`
	// Created is true when --new made the Cloud project.
	Created bool `json:"created,omitempty"`
}

func newProjectLinkCommand(ctx *commandContext) *cobra.Command {
	var opts projectLinkOptions
	cmd := &cobra.Command{
		Use:   "link <project>",
		Short: "Make a project on one of your computers the same project as one on Orchestrator Cloud",
		Long: `Make a project on one of your computers the same project as one on Orchestrator Cloud.

Every place that has the project then lists the sessions of the others, and
their agents can message and report to each other. Nothing moves: a session
keeps running where it is. Link the same Cloud project from two computers to
join those two; it does not need a session in Cloud.

The Cloud project must be yours alone. --new makes one with this project's
orchestrator name, look and objective, and no repository.

Only you can link a project. An agent has to ask you.`,
		Example: `  ao project link web --cloud-project 5f0c...
  ao project link web --new
  ao project link web-app --computer Studio --cloud-project 5f0c...`,
		Args:        configIDArg("project"),
		Annotations: map[string]string{cloudOrgAnnotation: "true"},
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := ctx.onlyPerson("link"); err != nil {
				return err
			}
			opts.cloudProject = strings.TrimSpace(opts.cloudProject)
			if (opts.cloudProject != "") == opts.create {
				return usageError{errors.New("usage: pass --cloud-project <id> or --new")}
			}
			return ctx.linkProject(cmd, strings.TrimSpace(args[0]), opts)
		},
	}
	cmd.Flags().StringVar(&opts.cloudProject, "cloud-project", "", "The Cloud project's id, from `ao project ls --host cloud`")
	cmd.Flags().BoolVar(&opts.create, "new", false, "Make a new Cloud project for it")
	cmd.Flags().StringVar(&opts.computer, "computer", "", "The computer that has the project, by name or id from `ao hosts` (default: this one)")
	ctx.bindJSON(cmd, &opts.json)
	return cmd
}

func (c *commandContext) linkProject(cmd *cobra.Command, id string, opts projectLinkOptions) error {
	ctx := cmd.Context()
	computer, err := c.projectComputer(ctx, opts.computer)
	if err != nil {
		return err
	}
	var local localProject
	err = c.getJSON(ctx, "projects/"+url.PathEscape(id), &local)
	if err != nil && (opts.create || opts.computer == "" || !errors.Is(err, errDaemonUnavailable)) {
		return err
	}
	res := projectLinkResult{ProjectID: id, HostID: computer.HostID, CloudProjectID: opts.cloudProject, Created: opts.create}
	if opts.create {
		if err := c.checkNewLink(ctx, id, computer.HostID); err != nil {
			return err
		}
		if res.CloudProjectID, err = c.makeCloudProject(ctx, id, local); err != nil {
			return err
		}
	}
	err = c.cloudCall(ctx, http.MethodPut, projectComputerPath(res.CloudProjectID, computer.HostID), map[string]string{"localProjectId": id}, "", nil)
	if err != nil {
		err = linkingUnavailable(err)
		if opts.create {
			err = hintedError{fmt.Errorf("made Cloud project %s, but it is not linked yet: %w", res.CloudProjectID, err), "to try again, pass --cloud-project " + res.CloudProjectID + " instead of --new"}
		}
		return err
	}
	c.nudgeLinkedProjects(ctx, opts.computer)
	return c.printResult(cmd.OutOrStdout(), res, fmt.Sprintf("linked project %s on %s to Cloud project %s\nSee the sessions of every place with `ao session ls --everywhere`.", id, computer.Label, res.CloudProjectID))
}

// checkNewLink refuses what the link would refuse, before --new makes a Cloud
// project for it. A Cloud project keeps its orchestrator's id even when it is
// deleted, so one that is made for nothing also stops the next --new.
func (c *commandContext) checkNewLink(ctx context.Context, id, hostID string) error {
	account, err := c.cloudLogin(ctx, false)
	if err != nil {
		return err
	}
	if !slices.Contains(account.features, "project-computers") {
		return linkingUnavailable(apiResponseError{StatusCode: http.StatusNotFound})
	}
	var directory accountHostDirectory
	if err := c.cloudCall(ctx, http.MethodGet, "/me/hosts", nil, "", &directory); err != nil {
		return err
	}
	if !slices.ContainsFunc(directory.Hosts, func(h accountHost) bool { return h.HostID == hostID }) {
		return hintedError{errors.New("your account does not list this computer"), "run `ao remote on` on it"}
	}
	if known, err := c.linkedProjects(ctx, id); err == nil && len(known.Projects) > 0 {
		return fmt.Errorf("project %s is already linked to Cloud project %s; unlink it first", id, known.Projects[0].CloudProjectID)
	}
	return nil
}

type localProject struct {
	Project struct {
		Name     string `json:"name"`
		Identity struct {
			OrchestratorID string `json:"orchestratorId"`
			Name           string `json:"name"`
			Color          string `json:"color"`
			Objective      string `json:"objective"`
			WorkersRunOn   string `json:"workersRunOn"`
		} `json:"identity"`
	} `json:"project"`
}

// makeCloudProject makes a Cloud project with the project's orchestrator.
func (c *commandContext) makeCloudProject(ctx context.Context, id string, local localProject) (string, error) {
	identity := local.Project.Identity
	body := map[string]string{
		"name":  cmp.Or(identity.Name, local.Project.Name, id),
		"color": cmp.Or(identity.Color, domain.OrchestratorDefaultColors[0]),
	}
	if identity.Objective != "" {
		body["objective"] = identity.Objective
	}
	if identity.OrchestratorID != "" {
		body["orchestratorId"] = identity.OrchestratorID
	}
	var made struct {
		Project struct {
			ID string `json:"id"`
		} `json:"project"`
	}
	err := c.cloudCall(ctx, http.MethodPost, "/orchestrators", body, uuid.NewString(), &made)
	var refused apiResponseError
	// The control plane looks at the name first, and this orchestrator's own Cloud project has both.
	if !errors.As(err, &refused) || refused.ErrorBody.Code != "orchestrator_id_taken" && refused.ErrorBody.Code != "orchestrator_name_taken" {
		return made.Project.ID, err
	}
	projects, listErr := cloudPages[cloudProjectWire](ctx, c, "/projects", url.Values{})
	if listErr != nil {
		return "", listErr
	}
	for _, p := range projects {
		if p.Identity.OrchestratorID != "" && p.Identity.OrchestratorID == identity.OrchestratorID {
			return "", hintedError{fmt.Errorf("project %s already has a Cloud project with its orchestrator: %s", id, p.ID), "link that one: pass --cloud-project " + p.ID + " instead of --new"}
		}
	}
	if refused.ErrorBody.Code == "orchestrator_name_taken" {
		return "", err
	}
	// A deleted project has the id, and keeps it.
	delete(body, "orchestratorId")
	err = c.cloudCall(ctx, http.MethodPost, "/orchestrators", body, uuid.NewString(), &made)
	return made.Project.ID, err
}

func newProjectUnlinkCommand(ctx *commandContext) *cobra.Command {
	var opts projectLinkOptions
	cmd := &cobra.Command{
		Use:   "unlink <project>",
		Short: "Make a linked project on one of your computers a separate project again",
		Long: `Make a linked project on one of your computers a separate project again.

The other places stop listing that computer's sessions of the project, and it
stops listing theirs. No session ends.

Only you can unlink a project. An agent has to ask you.`,
		Args: configIDArg("project"),
		RunE: func(cmd *cobra.Command, args []string) error {
			if err := ctx.onlyPerson("unlink"); err != nil {
				return err
			}
			return ctx.unlinkProject(cmd, strings.TrimSpace(args[0]), opts)
		},
	}
	cmd.Flags().StringVar(&opts.computer, "computer", "", "The computer that has the project, by name or id from `ao hosts` (default: this one)")
	ctx.bindJSON(cmd, &opts.json)
	return cmd
}

func (c *commandContext) unlinkProject(cmd *cobra.Command, id string, opts projectLinkOptions) error {
	ctx := cmd.Context()
	here, hereErr := c.linkedProjects(ctx, "")
	computer, err := c.projectComputer(ctx, opts.computer)
	if err != nil {
		return err
	}
	// This computer knows the links of the projects it shares, also while the
	// other one is asleep.
	find := func(known linkedProjects) (projectLink, bool) {
		for _, p := range known.Projects {
			if known.HostID == computer.HostID && p.ProjectID == id || slices.ContainsFunc(p.Places, func(at linkedPlace) bool {
				return at.Place == computer.HostID && at.LocalProjectID == id
			}) {
				return p.projectLink, true
			}
		}
		return projectLink{}, false
	}
	link, found := find(here)
	if !found && opts.computer != "" {
		here, hereErr = c.linkedProjects(ctx, id)
		link, found = find(here)
	}
	if hereErr != nil && !found {
		return hereErr
	}
	if !found {
		return fmt.Errorf("project %s on %s is not linked", id, computer.Label)
	}
	c.org = link.OrgID
	if err := c.cloudCall(ctx, http.MethodDelete, projectComputerPath(link.CloudProjectID, computer.HostID), nil, "", nil); err != nil {
		return linkingUnavailable(err)
	}
	c.nudgeLinkedProjects(ctx, opts.computer)
	return c.printResult(cmd.OutOrStdout(), projectLinkResult{ProjectID: id, HostID: computer.HostID, CloudProjectID: link.CloudProjectID},
		fmt.Sprintf("unlinked project %s on %s from Cloud project %s", id, computer.Label, link.CloudProjectID))
}

func projectComputerPath(cloudProject, hostID string) string {
	return "/projects/" + url.PathEscape(cloudProject) + "/computers/" + url.PathEscape(hostID)
}

// projectComputer finds the computer a link is about. Daemon calls after it go
// to that computer.
func (c *commandContext) projectComputer(ctx context.Context, name string) (accountHost, error) {
	if c.host != "" {
		return accountHost{}, usageError{errors.New("--host does not apply here; name the project's computer with --computer")}
	}
	if c.dryRun {
		return accountHost{}, usageError{errors.New("--dry-run is not available here")}
	}
	if name = strings.TrimSpace(name); name != "" {
		c.host = name
		return c.pinHost(ctx, true)
	}
	var status remoteHostStatus
	if err := c.getJSON(ctx, "mobile/status", &status); err != nil {
		return accountHost{}, remoteHostDaemonError(err)
	}
	if (!status.Enabled && !status.ProjectSync) || !status.AccountLinked || status.AccountLinkRefused {
		return accountHost{}, hintedError{errors.New("this computer is not connected to your Orchestrator account"), "run `ao remote on`"}
	}
	return accountHost{HostID: status.HostID, Label: "this computer"}, nil
}

// nudgeLinkedProjects has this computer follow the change now. AO Cloud asks
// another computer itself.
func (c *commandContext) nudgeLinkedProjects(ctx context.Context, computer string) {
	if computer == "" {
		_ = c.postJSON(ctx, "projects/sync-nudge", nil, nil)
	}
}

func linkingUnavailable(err error) error {
	var refused apiResponseError
	if errors.As(err, &refused) && refused.StatusCode == http.StatusNotFound && refused.ErrorBody.Code == "" {
		refused.ErrorBody.Message = "Orchestrator Cloud does not link projects to computers yet"
		return refused
	}
	return err
}

func writeProjectLink(out io.Writer, p linkedProject, now time.Time) error {
	if _, err := fmt.Fprintf(out, "  linked: Cloud project %s, synced %s\n", p.CloudProjectID, sessionAge(now, p.SyncedAt)); err != nil {
		return err
	}
	for _, place := range p.Places {
		running := 0
		for _, sess := range p.Sessions {
			if sess.Place == place.Place && !sess.Ended {
				running++
			}
		}
		line := fmt.Sprintf("    %s: %d session%s", place.Name, running, pluralS(running))
		if place.LocalProjectID != "" {
			line += ", project " + place.LocalProjectID
		}
		if _, err := fmt.Fprintf(out, "%s, %s\n", line, placeSeen(place.SyncedAt, place.Reachable, now)); err != nil {
			return err
		}
	}
	return nil
}

func placeSeen(at *time.Time, reachable bool, now time.Time) string {
	if at == nil {
		return "not seen yet"
	}
	if !reachable {
		return "not reachable, last seen " + sessionAge(now, *at)
	}
	return "seen " + sessionAge(now, *at)
}

// elsewhere picks the sessions in other places that a session list shows. With
// parent it keeps those that a session of this computer started.
func (known linkedProjects) elsewhere(opts sessionListOptions, agent, parent string) []remoteSession {
	out := []remoteSession{}
	for _, p := range known.Projects {
		for _, sess := range p.Sessions {
			switch {
			case opts.project != "" && p.ProjectID != opts.project,
				agent != "" && sess.Harness != agent,
				sess.Ended && !opts.includeTerminated,
				sess.Kind == "orchestrator" && !opts.all,
				parent != "" && (sess.Parent == nil || *sess.Parent != sessionRef{Place: known.HostID, SessionID: parent}):
				continue
			}
			out = append(out, sess)
		}
	}
	return out
}

// elsewhereHint is the footer that names the sessions of other places, or ""
// when there are none.
func elsewhereHint(sessions []remoteSession) string {
	if len(sessions) == 0 {
		return ""
	}
	var places []string
	count := map[string]int{}
	for _, sess := range sessions {
		count[sess.PlaceName]++
		if count[sess.PlaceName] == 1 {
			places = append(places, sess.PlaceName)
		}
	}
	slices.Sort(places)
	for i, place := range places {
		places[i] = fmt.Sprintf("%d %s", count[place], onPlace(place))
	}
	return fmt.Sprintf("%d session%s in other places (%s). Use --everywhere to show.", len(sessions), pluralS(len(sessions)), strings.Join(places, ", "))
}

func onPlace(name string) string {
	if name == "Cloud" {
		return "in Cloud"
	}
	return "on " + name
}

func writeRemoteSessions(out io.Writer, sessions []remoteSession, now time.Time) error {
	if len(sessions) == 0 {
		_, err := fmt.Fprintln(out, "\n(no sessions in other places)")
		return err
	}
	table := tabwriter.NewWriter(out, 0, 0, 2, ' ', 0)
	project := ""
	for _, sess := range sessions {
		if sess.ProjectID != project {
			project = sess.ProjectID
			if _, err := fmt.Fprintf(table, "\n%s, in other places:\n  SESSION\tPLACE\tROLE\tBRANCH\tPR\tSTATUS\tLAST REPORT\tREPORTS TO\tSEEN\tNAME\n", project); err != nil {
				return err
			}
		}
		prs := make([]string, len(sess.PullRequests))
		for i, pr := range sess.PullRequests {
			prs[i] = fmt.Sprintf("#%d", pr.Number)
		}
		report := "-"
		if sess.LastReport != nil {
			report = cmp.Or(sess.LastReport.State, "information") + " " + sessionAge(now, sess.LastReport.At)
		}
		if _, err := fmt.Fprintf(table, "  %s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%q\n", sess.ID, sess.PlaceName, sess.Kind, emptyDash(sess.Branch),
			emptyDash(strings.Join(prs, ",")), remoteStatus(sess), report, emptyDash(sess.reportsTo), placeSeen(sess.SyncedAt, sess.Reachable, now), sess.Title); err != nil {
			return err
		}
	}
	return table.Flush()
}

func remoteStatus(sess remoteSession) string {
	switch {
	case sess.Ended:
		return "ended"
	case !sess.Reachable:
		return "was " + emptyDash(sess.Status)
	default:
		return emptyDash(sess.Status)
	}
}

func (known linkedProjects) find(id, place string) (remoteSession, error) {
	var found []remoteSession
	for _, p := range known.Projects {
		for _, sess := range p.Sessions {
			if sess.ID == id && (place == "" || sess.Place == place || strings.EqualFold(sess.PlaceName, place)) {
				found = append(found, sess)
			}
		}
	}
	if live := slices.DeleteFunc(slices.Clone(found), func(sess remoteSession) bool { return sess.Ended }); len(live) > 0 {
		found = live
	}
	switch len(found) {
	case 1:
		return found[0], nil
	case 0:
		return remoteSession{}, hintedError{fmt.Errorf("%w: %s", errNotElsewhere, strings.TrimSpace(id+" "+place)), "list them with `ao session ls --everywhere --all --include-terminated`"}
	}
	flags := make([]string, len(found))
	for i, sess := range found {
		flags[i] = "--place " + sess.Place
	}
	return remoteSession{}, fmt.Errorf("session %s runs in more than one place; say which one: %s", id, strings.Join(flags, " or "))
}

var errNotElsewhere = errors.New("no such session in other places")

// getRemoteSession prints a session that runs in another place. Without a place
// it is a second look, so a computer that cannot answer it has no such session.
func (c *commandContext) getRemoteSession(ctx context.Context, cmd *cobra.Command, id, place string, opts sessionOptions) error {
	known, err := c.linkedProjects(ctx, opts.project)
	if err != nil {
		if place == "" {
			return errNotElsewhere
		}
		return err
	}
	sess, err := known.find(id, place)
	if err != nil {
		return err
	}
	if opts.json {
		return writeJSON(cmd.OutOrStdout(), map[string]remoteSession{"remoteSession": sess})
	}
	return writeRemoteSession(cmd.OutOrStdout(), sess, c.deps.Now())
}

// onlyHere explains why a session that this computer does not have cannot be
// steered or waited for, when it runs in another place.
func (c *commandContext) onlyHere(ctx context.Context, id string, err error) error {
	if sess, _, ok := c.runsElsewhere(ctx, id, err); ok {
		return usageError{fmt.Errorf("session %s runs %s; --steer and --wait reach only sessions on this computer, so send a plain message", id, onPlace(sess.PlaceName))}
	}
	return err
}

// killElsewhere says where a session runs that this computer does not have, and
// how to end it there.
func (c *commandContext) killElsewhere(ctx context.Context, id string, err error) error {
	sess, orgID, ok := c.runsElsewhere(ctx, id, err)
	if !ok || sess.Ended {
		return err
	}
	host := sess.Place
	if host == "cloud" {
		host += " --org " + orgID
	}
	return hintedError{fmt.Errorf("session %s runs %s, not on this computer. Nothing was ended", id, onPlace(sess.PlaceName)), fmt.Sprintf("end it there with `ao session kill %s --host %s`", id, host)}
}

// runsElsewhere finds the one session in another place, and its organization,
// that a command meant when err is this computer not having it.
func (c *commandContext) runsElsewhere(ctx context.Context, id string, err error) (sess remoteSession, orgID string, ok bool) {
	var refused apiResponseError
	if c.host != "" || !errors.As(err, &refused) || refused.ErrorBody.Code != "SESSION_NOT_FOUND" {
		return sess, "", false
	}
	known, err := c.linkedProjects(ctx, "")
	if err != nil {
		return sess, "", false
	}
	if sess, err = known.find(id, ""); err != nil {
		return sess, "", false
	}
	for _, p := range known.Projects {
		if p.ProjectID == sess.ProjectID {
			orgID = p.OrgID
		}
	}
	return sess, orgID, true
}

func writeRemoteSession(out io.Writer, sess remoteSession, now time.Time) error {
	where := onPlace(sess.PlaceName) + ", " + placeSeen(sess.SyncedAt, sess.Reachable, now)
	if !sess.Reachable && !sess.Ended {
		where += "; it may still be running"
	}
	fields := [][2]string{
		{"id", sess.ID}, {"project", sess.ProjectID}, {"name", fmt.Sprintf("%q", sess.Title)}, {"role", sess.Kind},
		{"runs", where}, {"status", remoteStatus(sess)}, {"harness", sess.Harness}, {"branch", sess.Branch}, {"reports to", sess.reportsTo},
		{"created", sess.CreatedAt.Format(time.RFC3339)}, {"updated", sess.UpdatedAt.Format(time.RFC3339)},
	}
	for _, pr := range sess.PullRequests {
		fields = append(fields, [2]string{"pull request", fmt.Sprintf("#%d %s %s", pr.Number, pr.State, pr.URL)})
	}
	if r := sess.LastReport; r != nil {
		fields = append(fields, [2]string{"latest report", fmt.Sprintf("%s at %s:\n  %s", cmp.Or(r.State, "information"), r.At.Format(time.RFC3339), strings.ReplaceAll(r.Text, "\n", "\n  "))})
	}
	for _, field := range fields {
		if field[1] == "" {
			continue
		}
		if _, err := fmt.Fprintf(out, "%s: %s\n", field[0], field[1]); err != nil {
			return err
		}
	}
	return nil
}
