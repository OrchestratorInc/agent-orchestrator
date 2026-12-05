package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"github.com/spf13/cobra"
)

// cloudProject is the part of a cloud Project the CLI reads; the rest of the
// object is passed through untouched in --json output.
type cloudProject struct {
	ID                 string         `json:"id"`
	OrgID              string         `json:"orgId"`
	DisplayName        string         `json:"displayName"`
	RepositoryURL      string         `json:"repositoryUrl"`
	DefaultBranch      string         `json:"defaultBranch"`
	GitHubRepositoryID string         `json:"githubRepositoryId,omitempty"`
	Standalone         bool           `json:"standalone,omitempty"`
	StandaloneAgent    bool           `json:"standaloneAgent,omitempty"`
	Config             map[string]any `json:"config"`
	CreatedAt          string         `json:"createdAt"`
	UpdatedAt          string         `json:"updatedAt"`
}

type cloudPage struct {
	HasMore    bool   `json:"hasMore"`
	NextCursor string `json:"nextCursor,omitempty"`
}

var envNamePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func (cc *cloudCLI) projectCommand() *cobra.Command {
	return groupCommand("project", "Cloud projects and their setup",
		"Cloud projects: list, inspect and create them, and change their settings, environment\nvariables and Setup/Cleanup commands.",
		cc.projectLsCommand(), cc.projectGetCommand(), cc.projectCreateCommand(), cc.projectSettingsCommand(),
		cc.projectDeleteCommand(), cc.projectEnvCommand(), cc.projectSetupCommand())
}

func (cc *cloudCLI) listProjects(ctx context.Context, limit int, cursor string) ([]json.RawMessage, cloudPage, error) {
	path, err := cc.orgPath(ctx, "/projects")
	if err != nil {
		return nil, cloudPage{}, err
	}
	q := url.Values{}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	var page struct {
		Items []json.RawMessage `json:"items"`
		Page  cloudPage         `json:"page"`
	}
	err = cc.do(ctx, http.MethodGet, path, nil, &page)
	return page.Items, page.Page, err
}

// resolveProject accepts a project id, or a project's exact name.
func (cc *cloudCLI) resolveProject(ctx context.Context, ref string) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", usageError{errors.New("name a project: its id from `ao cloud project ls`, or its name")}
	}
	if uuidText.MatchString(ref) {
		return strings.ToLower(ref), nil
	}
	var matches []cloudProject
	cursor := ""
	for range 20 {
		items, page, err := cc.listProjects(ctx, 100, cursor)
		if err != nil {
			return "", err
		}
		for _, raw := range items {
			var p cloudProject
			if json.Unmarshal(raw, &p) == nil && strings.EqualFold(p.DisplayName, ref) {
				matches = append(matches, p)
			}
		}
		if !page.HasMore || page.NextCursor == "" {
			break
		}
		cursor = page.NextCursor
	}
	switch len(matches) {
	case 0:
		return "", usageError{fmt.Errorf("no cloud project named %q; run `ao cloud project ls`", ref)}
	case 1:
		return matches[0].ID, nil
	}
	return "", usageError{fmt.Errorf("%d cloud projects are named %q; pass its id", len(matches), ref)}
}

func (cc *cloudCLI) getProject(ctx context.Context, id string) (map[string]any, cloudProject, error) {
	path, err := cc.orgPath(ctx, "/projects/%s", id)
	if err != nil {
		return nil, cloudProject{}, err
	}
	var res struct {
		Project map[string]any `json:"project"`
	}
	if err := cc.do(ctx, http.MethodGet, path, nil, &res); err != nil {
		return nil, cloudProject{}, err
	}
	var p cloudProject
	err = decodeInto(res.Project, &p)
	return res.Project, p, err
}

func projectRepo(p cloudProject) string {
	if p.Standalone {
		return "(no repository)"
	}
	return strings.TrimPrefix(strings.TrimSuffix(p.RepositoryURL, ".git"), "https://github.com/")
}

func (cc *cloudCLI) projectLsCommand() *cobra.Command {
	var limit int
	var cursor string
	cmd := &cobra.Command{
		Use:   "ls",
		Short: "List cloud projects",
		Args:  noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			items, page, err := cc.listProjects(cmd.Context(), limit, cursor)
			if err != nil {
				return err
			}
			return cc.output(cmd, map[string]any{"items": items, "page": page}, func(out io.Writer) error {
				if len(items) == 0 {
					_, err := fmt.Fprintln(out, "No cloud projects. Make one with `ao cloud project create --repo OWNER/NAME`.")
					return err
				}
				rows := make([][]string, 0, len(items))
				for _, raw := range items {
					var p cloudProject
					_ = json.Unmarshal(raw, &p)
					rows = append(rows, []string{p.DisplayName, projectRepo(p), or(p.DefaultBranch, "-"), p.ID})
				}
				if err := table(out, "NAME\tREPOSITORY\tBRANCH\tID", rows); err != nil {
					return err
				}
				return morePages(out, page)
			})
		},
	}
	cmd.Flags().IntVar(&limit, "limit", 50, "How many to list")
	cmd.Flags().StringVar(&cursor, "cursor", "", "Continue a listing from its next cursor")
	return cmd
}

func morePages(out io.Writer, page cloudPage) error {
	if !page.HasMore || page.NextCursor == "" {
		return nil
	}
	_, err := fmt.Fprintf(out, "More: --cursor %s\n", page.NextCursor)
	return err
}

func (cc *cloudCLI) projectGetCommand() *cobra.Command {
	return &cobra.Command{
		Use:   "get <project>",
		Short: "Show a cloud project",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := cc.resolveProject(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			raw, p, err := cc.getProject(cmd.Context(), id)
			if err != nil {
				return err
			}
			return cc.output(cmd, map[string]any{"project": raw}, func(out io.Writer) error {
				worker, orchestrator := roleAgent(p.Config, "worker"), roleAgent(p.Config, "orchestrator")
				return kv(out, "Name", p.DisplayName, "ID", p.ID, "Repository", projectRepo(p), "Default branch", p.DefaultBranch,
					"Worker agent", worker, "Orchestrator agent", orchestrator,
					"Setup steps", countSteps(p.Config["postCreate"]), "Cleanup steps", countSteps(p.Config["preRemove"]),
					"Created", shortTime(p.CreatedAt))
			})
		},
	}
}

func roleAgent(config map[string]any, role string) string {
	section, _ := config[role].(map[string]any)
	agent, _ := section["agent"].(string)
	if cfg, ok := section["agentConfig"].(map[string]any); ok {
		if model, _ := cfg["model"].(string); model != "" {
			agent += " (" + model + ")"
		}
	}
	return agent
}

func countSteps(v any) string {
	steps, _ := v.([]any)
	if len(steps) == 0 {
		return ""
	}
	return strconv.Itoa(len(steps))
}

func (cc *cloudCLI) projectCreateCommand() *cobra.Command {
	var repo, name string
	var standalone bool
	cmd := &cobra.Command{
		Use:   "create",
		Short: "Create a cloud project from a GitHub repository, or without one",
		Long: "Create a cloud project from a GitHub repository the organization's GitHub App can reach\n" +
			"(--repo OWNER/NAME, see `ao cloud github repos`), or a project with no repository\n" +
			"(--standalone --name NAME).",
		Args: noArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			ctx := cmd.Context()
			var body any
			var path string
			var err error
			switch {
			case standalone && repo != "":
				return usageError{errors.New("--standalone and --repo cannot be used together")}
			case standalone:
				if strings.TrimSpace(name) == "" {
					return usageError{errors.New("--name is required with --standalone")}
				}
				path, err = cc.orgPath(ctx, "/projects/standalone")
				body = map[string]any{"displayName": strings.TrimSpace(name)}
			case repo != "":
				repoID, findErr := cc.findRepository(ctx, repo)
				if findErr != nil {
					return findErr
				}
				path, err = cc.orgPath(ctx, "/github/projects")
				input := map[string]any{"githubRepositoryId": repoID}
				if strings.TrimSpace(name) != "" {
					input["displayName"] = strings.TrimSpace(name)
				}
				body = input
			default:
				return usageError{errors.New("pass --repo OWNER/NAME, or --standalone --name NAME")}
			}
			if err != nil {
				return err
			}
			var res struct {
				Project map[string]any `json:"project"`
			}
			if err := cc.doKey(ctx, http.MethodPost, path, idempotencyKeyOrNew(""), body, &res); err != nil {
				return err
			}
			var p cloudProject
			_ = decodeInto(res.Project, &p)
			return cc.output(cmd, res, func(out io.Writer) error {
				_, err := fmt.Fprintf(out, "Created cloud project %s (%s).\nStart a session: ao cloud session create --project %s --prompt \"...\"\n", p.DisplayName, p.ID, p.ID)
				return err
			})
		},
	}
	cmd.Flags().StringVar(&repo, "repo", "", "GitHub repository as OWNER/NAME (or its GitHub repository id)")
	cmd.Flags().StringVar(&name, "name", "", "Project name (default: the repository's name)")
	cmd.Flags().BoolVar(&standalone, "standalone", false, "Create a project with no repository")
	return cmd
}

// findRepository resolves OWNER/NAME to the GitHub repository id the
// organization's GitHub App granted. A bare number is taken as the id.
func (cc *cloudCLI) findRepository(ctx context.Context, repo string) (string, error) {
	repo = strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(repo), "https://github.com/"), ".git")
	if _, err := strconv.ParseUint(repo, 10, 64); err == nil {
		return repo, nil
	}
	if !strings.Contains(repo, "/") {
		return "", usageError{fmt.Errorf("--repo must be OWNER/NAME, got %q", repo)}
	}
	repos, err := cc.listRepositories(ctx)
	if err != nil {
		return "", err
	}
	for _, r := range repos {
		if strings.EqualFold(r.FullName, repo) {
			return r.GitHubRepositoryID, nil
		}
	}
	return "", needsUser(fmt.Errorf("the organization's GitHub App cannot reach %s; grant it with `ao cloud github connect`, then try again", repo))
}

type cloudRepo struct {
	GitHubRepositoryID string `json:"githubRepositoryId"`
	FullName           string `json:"fullName"`
	DefaultBranch      string `json:"defaultBranch"`
	Visibility         string `json:"visibility"`
	Access             string `json:"access"`
	IsArchived         bool   `json:"isArchived"`
}

func (cc *cloudCLI) listRepositories(ctx context.Context) ([]cloudRepo, error) {
	path, err := cc.orgPath(ctx, "/github/repositories")
	if err != nil {
		return nil, err
	}
	var all []cloudRepo
	cursor := ""
	for range 50 {
		q := url.Values{"limit": {"100"}}
		if cursor != "" {
			q.Set("cursor", cursor)
		}
		var page struct {
			Items []cloudRepo `json:"items"`
			Page  cloudPage   `json:"page"`
		}
		if err := cc.do(ctx, http.MethodGet, path+"?"+q.Encode(), nil, &page); err != nil {
			return nil, err
		}
		all = append(all, page.Items...)
		if !page.Page.HasMore || page.Page.NextCursor == "" {
			break
		}
		cursor = page.Page.NextCursor
	}
	return all, nil
}

func (cc *cloudCLI) projectSettingsCommand() *cobra.Command {
	var (
		name, branch, workerAgent, workerModel, orchAgent, orchModel, prefix string
		autoReview, agentRules, orchRules, startsIn, configJSON              string
		repos                                                                []string
	)
	cmd := &cobra.Command{
		Use:   "settings <project>",
		Short: "Change a cloud project's settings",
		Long: "Change a cloud project's settings. Only the flags you pass change.\n\n" +
			"--config FILE sends any other setting as JSON, in the API's ProjectSettingsConfigPatch shape\n" +
			"(\"-\" reads stdin). Owners and admins change repositories, rules and Setup.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			ctx := cmd.Context()
			config := map[string]any{}
			if configJSON != "" {
				text, err := readFileArg(cmd, configJSON)
				if err != nil {
					return err
				}
				if err := json.Unmarshal([]byte(text), &config); err != nil {
					return usageError{fmt.Errorf("--config: %w", err)}
				}
			}
			role := func(key, agent, model string) {
				if agent == "" && model == "" {
					return
				}
				section := map[string]any{}
				if agent != "" {
					section["agent"] = agent
				}
				if model != "" {
					section["agentConfig"] = map[string]any{"model": model}
				}
				config[key] = section
			}
			role("worker", workerAgent, workerModel)
			role("orchestrator", orchAgent, orchModel)
			f := cmd.Flags()
			if f.Changed("session-prefix") {
				config["sessionPrefix"] = prefix
			}
			if f.Changed("auto-review") {
				switch autoReview {
				case "on":
					config["autoReview"] = true
				case "off":
					config["autoReview"] = false
				default:
					return usageError{errors.New(`--auto-review must be "on" or "off"`)}
				}
			}
			for flag, key := range map[string]string{"agent-rules": "agentRules", "orchestrator-rules": "orchestratorRules"} {
				if !f.Changed(flag) {
					continue
				}
				path := agentRules
				if flag == "orchestrator-rules" {
					path = orchRules
				}
				text, err := readFileArg(cmd, path)
				if err != nil {
					return err
				}
				config[key] = text
			}
			if f.Changed("agent-starts-in") {
				if startsIn != "repository" && startsIn != "parent" {
					return usageError{errors.New(`--agent-starts-in must be "repository" or "parent"`)}
				}
				config["agentStartsIn"] = startsIn
			}
			if f.Changed("repo") {
				list := make([]map[string]string, 0, len(repos))
				for _, r := range repos {
					repoURL, repoBranch, _ := strings.Cut(r, "@")
					if !strings.HasPrefix(repoURL, "https://") {
						repoURL = "https://github.com/" + strings.TrimSuffix(repoURL, ".git")
					}
					entry := map[string]string{"url": repoURL}
					if repoBranch != "" {
						entry["branch"] = repoBranch
					}
					list = append(list, entry)
				}
				config["repos"] = list
			}
			body := map[string]any{}
			if name != "" {
				body["displayName"] = name
			}
			if branch != "" {
				body["defaultBranch"] = branch
			}
			if len(config) > 0 {
				body["config"] = config
			}
			if len(body) == 0 {
				return usageError{errors.New("nothing to change; pass a flag, see `ao cloud project settings --help`")}
			}
			id, err := cc.resolveProject(ctx, args[0])
			if err != nil {
				return err
			}
			path, err := cc.orgPath(ctx, "/projects/%s/settings", id)
			if err != nil {
				return err
			}
			var res struct {
				Project map[string]any `json:"project"`
			}
			if err := cc.do(ctx, http.MethodPatch, path, body, &res); err != nil {
				return err
			}
			return cc.output(cmd, res, func(out io.Writer) error {
				_, err := fmt.Fprintln(out, "Saved.")
				return err
			})
		},
	}
	f := cmd.Flags()
	f.StringVar(&name, "name", "", "New project name")
	f.StringVar(&branch, "default-branch", "", "Default branch")
	f.StringVar(&workerAgent, "worker-agent", "", "Worker agent: claude-code, codex, cursor or opencode")
	f.StringVar(&workerModel, "worker-model", "", "Worker model")
	f.StringVar(&orchAgent, "orchestrator-agent", "", "Orchestrator agent")
	f.StringVar(&orchModel, "orchestrator-model", "", "Orchestrator model")
	f.StringVar(&prefix, "session-prefix", "", "Prefix for new session branches (empty uses ao)")
	f.StringVar(&autoReview, "auto-review", "", "Automatic review of pull requests: on or off")
	f.StringVar(&agentRules, "agent-rules", "", "File with standing instructions for workers (\"-\" reads stdin)")
	f.StringVar(&orchRules, "orchestrator-rules", "", "File with standing instructions for the orchestrator (\"-\" reads stdin)")
	f.StringVar(&startsIn, "agent-starts-in", "", "Where the agent starts: repository or parent")
	f.StringArrayVar(&repos, "repo", nil, "Additional repository as OWNER/NAME[@BRANCH]; repeat it; replaces the list (pass --repo \"\" with no others to clear)")
	f.StringVar(&configJSON, "config", "", "File with more settings as JSON (\"-\" reads stdin)")
	return cmd
}

func (cc *cloudCLI) projectDeleteCommand() *cobra.Command {
	var yes bool
	cmd := &cobra.Command{
		Use:   "delete <project>",
		Short: "Delete a cloud project",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if !yes {
				return usageError{errors.New("deleting a project ends its sessions; pass --yes to confirm")}
			}
			id, err := cc.resolveProject(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			path, err := cc.orgPath(cmd.Context(), "/projects/%s", id)
			if err != nil {
				return err
			}
			var res map[string]any
			if err := cc.do(cmd.Context(), http.MethodDelete, path, nil, &res); err != nil {
				return err
			}
			return cc.output(cmd, res, func(out io.Writer) error {
				_, err := fmt.Fprintf(out, "Deleted cloud project %s.\n", id)
				return err
			})
		},
	}
	cmd.Flags().BoolVar(&yes, "yes", false, "Confirm the delete")
	return cmd
}

// Environment variables. Values are never printed: `env get` lists names,
// and `env set NAME -` reads the value from stdin so it stays out of shell
// history and process listings.

type cloudEnvironment struct {
	Variables []struct {
		Name  string  `json:"name"`
		Value *string `json:"value,omitempty"`
	} `json:"variables"`
	Editable bool `json:"editable"`
}

func (cc *cloudCLI) readEnvironment(ctx context.Context, projectID string) (string, cloudEnvironment, error) {
	path, err := cc.orgPath(ctx, "/projects/%s/environment", projectID)
	if err != nil {
		return "", cloudEnvironment{}, err
	}
	var env cloudEnvironment
	err = cc.do(ctx, http.MethodGet, path, nil, &env)
	return path, env, err
}

func (cc *cloudCLI) projectEnvCommand() *cobra.Command {
	get := &cobra.Command{
		Use:   "get <project> [NAME]",
		Short: "List a project's environment variable names (values stay hidden)",
		Args:  usageArgs(cobra.RangeArgs(1, 2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := cc.resolveProject(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			_, env, err := cc.readEnvironment(cmd.Context(), id)
			if err != nil {
				return err
			}
			type variable struct {
				Name string `json:"name"`
				Set  bool   `json:"set"`
			}
			vars := []variable{}
			for _, v := range env.Variables {
				if len(args) == 2 && !strings.EqualFold(v.Name, args[1]) {
					continue
				}
				vars = append(vars, variable{Name: v.Name, Set: true})
			}
			if len(args) == 2 && len(vars) == 0 {
				return fmt.Errorf("%s is not set on this project", args[1])
			}
			return cc.output(cmd, map[string]any{"variables": vars, "editable": env.Editable}, func(out io.Writer) error {
				if len(vars) == 0 {
					_, err := fmt.Fprintln(out, "No environment variables.")
					return err
				}
				rows := make([][]string, 0, len(vars))
				for _, v := range vars {
					rows = append(rows, []string{v.Name, "********"})
				}
				return table(out, "NAME\tVALUE", rows)
			})
		},
	}
	set := &cobra.Command{
		Use:   "set <project> NAME VALUE",
		Short: "Set a project environment variable (VALUE - reads stdin)",
		Long: "Set a project environment variable. Pass - as VALUE to read it from stdin, which keeps\n" +
			"it out of your shell history. The value is never printed. Owners and admins only.",
		Args: usageArgs(cobra.ExactArgs(3)),
		RunE: func(cmd *cobra.Command, args []string) error {
			name := args[1]
			if !envNamePattern.MatchString(name) {
				return usageError{fmt.Errorf("%q is not a variable name", name)}
			}
			value, err := readTextArg(cmd, args[2])
			if err != nil {
				return err
			}
			return cc.changeEnvironment(cmd, args[0], func(vars map[string]string) error {
				for existing := range vars {
					if strings.EqualFold(existing, name) {
						delete(vars, existing)
					}
				}
				vars[name] = value
				return nil
			}, "Set "+name+".")
		},
	}
	unset := &cobra.Command{
		Use:   "unset <project> NAME",
		Short: "Remove a project environment variable",
		Args:  usageArgs(cobra.ExactArgs(2)),
		RunE: func(cmd *cobra.Command, args []string) error {
			name := args[1]
			return cc.changeEnvironment(cmd, args[0], func(vars map[string]string) error {
				for existing := range vars {
					if strings.EqualFold(existing, name) {
						delete(vars, existing)
						return nil
					}
				}
				return fmt.Errorf("%s is not set on this project", name)
			}, "Removed "+name+".")
		},
	}
	return groupCommand("env", "A project's environment variables (values never printed)", "", get, set, unset)
}

// changeEnvironment reads every variable, changes the map and writes it back:
// the API replaces the whole set.
func (cc *cloudCLI) changeEnvironment(cmd *cobra.Command, projectRef string, change func(map[string]string) error, done string) error {
	ctx := cmd.Context()
	id, err := cc.resolveProject(ctx, projectRef)
	if err != nil {
		return err
	}
	path, env, err := cc.readEnvironment(ctx, id)
	if err != nil {
		return err
	}
	if !env.Editable {
		return errors.New("only organization owners and admins change a project's environment variables")
	}
	vars := map[string]string{}
	for _, v := range env.Variables {
		if v.Value == nil {
			return errors.New("the current values did not come back from Orchestrator Cloud, so they cannot be kept; nothing changed")
		}
		vars[v.Name] = *v.Value
	}
	if err := change(vars); err != nil {
		return err
	}
	var saved cloudEnvironment
	if err := cc.do(ctx, http.MethodPut, path, map[string]any{"variables": vars}, &saved); err != nil {
		return err
	}
	names := make([]string, 0, len(vars))
	for name := range vars {
		names = append(names, name)
	}
	sort.Strings(names)
	return cc.output(cmd, map[string]any{"variables": names}, func(out io.Writer) error {
		_, err := fmt.Fprintln(out, done)
		return err
	})
}

// Setup and Cleanup commands (postCreate and preRemove).

func (cc *cloudCLI) projectSetupCommand() *cobra.Command {
	get := &cobra.Command{
		Use:   "get <project>",
		Short: "Show a project's Setup and Cleanup commands",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := cc.resolveProject(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			_, p, err := cc.getProject(cmd.Context(), id)
			if err != nil {
				return err
			}
			setup, cleanup := p.Config["postCreate"], p.Config["preRemove"]
			if setup == nil {
				setup = []any{}
			}
			if cleanup == nil {
				cleanup = []any{}
			}
			return cc.output(cmd, map[string]any{"setup": setup, "cleanup": cleanup}, func(out io.Writer) error {
				for _, part := range []struct {
					title string
					steps any
				}{{"Setup", setup}, {"Cleanup", cleanup}} {
					steps, _ := part.steps.([]any)
					if _, err := fmt.Fprintf(out, "%s (%d):\n", part.title, len(steps)); err != nil {
						return err
					}
					for i, step := range steps {
						text, _ := step.(string)
						if m, ok := step.(map[string]any); ok {
							text, _ = m["command"].(string)
						}
						if _, err := fmt.Fprintf(out, "  %d. %s\n", i+1, strings.ReplaceAll(text, "\n", "\n     ")); err != nil {
							return err
						}
					}
				}
				return nil
			})
		},
	}
	var setupSteps, cleanupSteps []string
	var setupFile, cleanupFile string
	var clearSetup, clearCleanup bool
	set := &cobra.Command{
		Use:   "set <project>",
		Short: "Replace a project's Setup and/or Cleanup commands",
		Long: "Replace a project's Setup commands (run after checkout, before the agent starts) and/or\n" +
			"its Cleanup commands (run before the workspace is deleted). --setup and --cleanup take one\n" +
			"command each and repeat; --setup-file and --cleanup-file take one command per line.\n" +
			"Owners and admins only.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			config := map[string]any{}
			collect := func(key string, steps []string, file string, clearAll bool) error {
				if file != "" {
					text, err := readFileArg(cmd, file)
					if err != nil {
						return err
					}
					for _, line := range strings.Split(text, "\n") {
						if line = strings.TrimSpace(line); line != "" && !strings.HasPrefix(line, "#") {
							steps = append(steps, line)
						}
					}
				}
				if clearAll && len(steps) > 0 {
					return usageError{fmt.Errorf("--clear-%s cannot be combined with new commands", map[string]string{"postCreate": "setup", "preRemove": "cleanup"}[key])}
				}
				if clearAll || len(steps) > 0 {
					if steps == nil {
						steps = []string{}
					}
					config[key] = steps
				}
				return nil
			}
			if err := collect("postCreate", setupSteps, setupFile, clearSetup); err != nil {
				return err
			}
			if err := collect("preRemove", cleanupSteps, cleanupFile, clearCleanup); err != nil {
				return err
			}
			if len(config) == 0 {
				return usageError{errors.New("pass --setup, --setup-file, --cleanup, --cleanup-file, --clear-setup or --clear-cleanup")}
			}
			id, err := cc.resolveProject(cmd.Context(), args[0])
			if err != nil {
				return err
			}
			path, err := cc.orgPath(cmd.Context(), "/projects/%s/settings", id)
			if err != nil {
				return err
			}
			var res struct {
				Project map[string]any `json:"project"`
			}
			if err := cc.do(cmd.Context(), http.MethodPatch, path, map[string]any{"config": config}, &res); err != nil {
				return err
			}
			return cc.output(cmd, res, func(out io.Writer) error {
				_, err := fmt.Fprintln(out, "Saved. New sessions run the new commands.")
				return err
			})
		},
	}
	f := set.Flags()
	f.StringArrayVar(&setupSteps, "setup", nil, "A Setup command; repeat for more")
	f.StringVar(&setupFile, "setup-file", "", "File with one Setup command per line (\"-\" reads stdin)")
	f.BoolVar(&clearSetup, "clear-setup", false, "Remove every Setup command")
	f.StringArrayVar(&cleanupSteps, "cleanup", nil, "A Cleanup command; repeat for more")
	f.StringVar(&cleanupFile, "cleanup-file", "", "File with one Cleanup command per line (\"-\" reads stdin)")
	f.BoolVar(&clearCleanup, "clear-cleanup", false, "Remove every Cleanup command")
	return groupCommand("setup", "A project's Setup and Cleanup commands", "", get, set)
}
