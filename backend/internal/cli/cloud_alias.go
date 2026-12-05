package cli

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/google/uuid"
	"github.com/spf13/cobra"
)

// `ao spawn --cloud` and `ao task start --cloud` are thin aliases of the `ao
// cloud` commands: the same requests, flags mapped one to one.

// spawnCloud is `ao spawn --cloud`: `ao cloud session create`, or with
// --standalone, `ao cloud agent spawn`.
func (c *commandContext) spawnCloud(cmd *cobra.Command, opts spawnOptions) (err error) {
	started := c.now()
	defer func() { c.emitCloudCommand(cmd.Context(), "spawn", started, err) }()
	for flag, set := range map[string]bool{
		"--issue": opts.issue != "", "--claim-pr": opts.claimPR != "", "--no-takeover": opts.noTakeover,
		"--review": opts.review, "--base": opts.baseBranch != "", "--repo": len(opts.repos) > 0,
	} {
		if set {
			return usageError{fmt.Errorf("%s is not available with --cloud", flag)}
		}
	}
	flags := &cloudFlags{org: opts.org, json: opts.json}
	if opts.standalone {
		if strings.TrimSpace(opts.harness) == "" {
			return usageError{errors.New("--agent is required with --standalone")}
		}
		if strings.TrimSpace(opts.prompt) == "" {
			return usageError{errors.New("--prompt is required with --cloud --standalone")}
		}
		return c.runCloudAgentSpawn(cmd.Context(), cmd.OutOrStdout(), flags, &cloudSpawnOptions{
			harness: opts.harness, model: opts.model, effort: opts.effort, name: opts.name, approvalMode: opts.permission,
		}, opts.prompt, "spawn_cloud")
	}
	kind := opts.kind
	if kind == "" {
		kind = "worker"
	}
	cc := &cloudCLI{ctx: c, flags: flags}
	return cc.createSession(cmd, cloudSessionCreateOptions{
		project: opts.project, kind: kind, harness: opts.harness, model: opts.model, effort: opts.effort,
		prompt: opts.prompt, branch: opts.branch, iface: opts.mode, name: opts.name, approvalMode: opts.permission,
		account: opts.account, output: opts.output, timeout: defaultCloudWaitTimeout, entry: "spawn_cloud",
	})
}

// startCloudTask is `ao task start --cloud`: it hands the brief to a cloud
// project as `ao task start` does locally, to the project's live
// orchestrator (started if there is none), or with --worker to a new worker.
func (c *commandContext) startCloudTask(cmd *cobra.Command, brief string, opts taskStartOptions) (err error) {
	started := c.now()
	defer func() { c.emitCloudCommand(cmd.Context(), "task start", started, err) }()
	if strings.TrimSpace(opts.base) != "" {
		return usageError{errors.New("--base is not available with --cloud")}
	}
	if strings.TrimSpace(opts.project) == "" {
		return usageError{errors.New("--project is required with --cloud; see `ao cloud project ls`")}
	}
	cc := &cloudCLI{ctx: c, flags: &cloudFlags{org: opts.org, json: opts.json}}
	create := cloudSessionCreateOptions{project: opts.project, kind: "worker", harness: opts.agent, prompt: brief, wait: opts.wait, timeout: opts.timeout, entry: "task_cloud"}
	if opts.worker {
		return cc.createSession(cmd, create)
	}
	ctx := cmd.Context()
	projectID, err := cc.resolveProject(ctx, opts.project)
	if err != nil {
		return err
	}
	orchestrator, err := cc.liveOrchestrator(cmd, projectID)
	if err != nil {
		return err
	}
	if orchestrator == "" {
		create.project, create.kind = projectID, "orchestrator"
		return cc.createSession(cmd, create)
	}
	path, err := cc.orgPath(ctx, "/sessions/%s/messages", orchestrator)
	if err != nil {
		return err
	}
	if err := cc.doKey(ctx, http.MethodPost, path, uuid.NewString(), map[string]any{"text": brief}, nil); err != nil {
		return err
	}
	result := cloudWaitResult{Status: cloudStatusStarting}
	if opts.wait {
		runCtx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
		defer stop()
		c.deps.Sleep(cloudPollInterval)
		result = cc.waitSession(runCtx, orchestrator, "started", opts.timeout)
	} else if raw, s, getErr := cc.getSession(ctx, orchestrator); getErr == nil {
		result.Session, result.sess = raw, s
	}
	return cc.writeWaitResult(cmd, result, "Sent the task to orchestrator")
}

// liveOrchestrator finds the project's running orchestrator session, if any.
func (cc *cloudCLI) liveOrchestrator(cmd *cobra.Command, projectID string) (string, error) {
	path, err := cc.orgPath(cmd.Context(), "/sessions")
	if err != nil {
		return "", err
	}
	q := url.Values{"projectId": {projectID}, "limit": {"100"}}
	var page struct {
		Items []cloudSession `json:"items"`
	}
	if err := cc.do(cmd.Context(), http.MethodGet, path+"?"+q.Encode(), nil, &page); err != nil {
		return "", err
	}
	for _, s := range page.Items {
		if s.Kind == "orchestrator" && !s.IsTerminated {
			return s.ID, nil
		}
	}
	return "", nil
}
