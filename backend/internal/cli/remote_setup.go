package cli

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"github.com/charmbracelet/x/term"
	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
)

//go:embed remote_setup.sh
var remoteSetupScript []byte

const (
	remoteSetupDir = ".ao/setup"
	remoteHostAO   = ".ao/host/current/resources/daemon/ao"
	// remoteLowDiskGB is when little room is left for images and checkouts.
	remoteLowDiskGB = 10
)

// remoteSetupTerminal reports whether a person can answer ssh, sudo and sign-ins; tests stand in for one.
var remoteSetupTerminal = func(in io.Reader) bool {
	file, ok := in.(*os.File)
	return ok && term.IsTerminal(file.Fd())
}

var remoteDestination = regexp.MustCompile(`^[^\s-]\S*$`)

type remoteSetupOptions struct {
	key      string
	port     int
	projects []string
}

// remoteSetupProject is a repository of this computer that the machine gets.
type remoteSetupProject struct {
	name, repoKey, cloneURL string
}

type remoteSetupResult struct {
	Machine   string      `json:"machine"`
	Steps     []setupStep `json:"steps"`
	ToDo      []string    `json:"toDo"`
	NotCopied []string    `json:"notCopied"`
	// SetupCommands are the projects whose setup commands came with their
	// settings, each with how many ("Calc: 3").
	SetupCommands []string `json:"setupCommands"`
}

type remoteSetup struct {
	c    *commandContext
	dest string
	// login is the ssh command a person types to reach the machine.
	login    string
	sshArgs  []string
	terminal bool
	out      io.Writer
	result   remoteSetupResult
	updated  bool
}

func newRemoteSetupCommand(ctx *commandContext) *cobra.Command {
	var opts remoteSetupOptions
	cmd := &cobra.Command{
		Use:   "setup <user@host>",
		Short: "Set up a Linux machine over SSH: Orchestrator, Docker, sign-ins, settings and projects",
		Long: "Set up a Linux machine so that agents, Docker and tests run there. Run it on your own\n" +
			"computer; it connects with the system's ssh, so your SSH settings and keys apply.\n\n" +
			"It checks the machine, installs Docker with Compose, a browser that records tests, and\n" +
			"Orchestrator, links the machine to your Orchestrator account, signs in the GitHub CLI there,\n" +
			"clones and adds the project of the current directory (or each --project), and copies this\n" +
			"computer's settings, with your name and email for Git when it has none. For the two sign-ins\n" +
			"it shows a link and a code to approve in a browser. No sign-in, stored token, key or\n" +
			"password is copied. A project's setup commands are, unless one of them looks like it holds a\n" +
			"secret or names a folder of this computer. It ends with those it copied and with what it\n" +
			"left out: check both.\n" +
			"It is safe to run again: it skips what is done.\n\n" +
			"The user there may use Docker through the docker group. That equals root on that machine.\n" +
			"All sessions, tests and projects there share that user, and so the GitHub and agent\n" +
			"sign-ins: run only code there that you trust, and keep keys of live systems off it.\n\n" +
			"Without a terminal it does not wait for the sign-ins: it prints the links and exits 10. Run\n" +
			"it again once they are approved.",
		Args: usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.runRemoteSetup(cmd, args[0], opts)
		},
	}
	cmd.Flags().StringVarP(&opts.key, "identity", "i", "", "Private key file for ssh; only its path is used")
	cmd.Flags().IntVar(&opts.port, "port", 0, "SSH port (default: ssh's own setting)")
	cmd.Flags().StringArrayVar(&opts.projects, "project", nil, "Local `path` of a repository to clone and add there; repeat for more (default: the current directory's)")
	return markJSON(cmd)
}

func (c *commandContext) runRemoteSetup(cmd *cobra.Command, dest string, opts remoteSetupOptions) error {
	ctx := cmd.Context()
	if !remoteDestination.MatchString(dest) {
		return usageError{fmt.Errorf("%q is not a machine to connect to; use USER@HOST", dest)}
	}
	if opts.key != "" {
		if _, err := os.Stat(opts.key); err != nil {
			return usageError{fmt.Errorf("--identity: %w", err)}
		}
	}
	projects, err := c.remoteSetupProjects(ctx, opts.projects)
	if err != nil {
		return err
	}
	s := &remoteSetup{c: c, dest: dest, terminal: remoteSetupTerminal(c.deps.In), out: c.humanOut(cmd)}
	s.result = remoteSetupResult{Machine: dest, Steps: []setupStep{}, ToDo: []string{}, NotCopied: []string{}, SetupCommands: []string{}}
	if s.sshArgs, err = remoteSSHArgs(dest, opts, s.terminal); err != nil {
		return err
	}
	s.login = "ssh"
	if opts.key != "" {
		s.login += " -i " + setupShellQuote(opts.key)
	}
	if opts.port != 0 {
		s.login += " -p " + strconv.Itoa(opts.port)
	}
	s.login += " " + dest
	defer func() { _ = s.ssh(context.WithoutCancel(ctx), nil, io.Discard, "-O", "stop", s.dest) }()

	err = s.run(ctx, projects)
	if c.json {
		if writeErr := writeJSON(cmd.OutOrStdout(), s.result); writeErr != nil {
			return writeErr
		}
	}
	return err
}

// remoteSetupProjects reads where each repository comes from, before anything is changed on the machine.
func (c *commandContext) remoteSetupProjects(ctx context.Context, paths []string) ([]remoteSetupProject, error) {
	named := len(paths) > 0
	if !named {
		paths = []string{"."}
	}
	var projects []remoteSetupProject
	for _, dir := range paths {
		out, err := c.deps.CommandOutputInDir(ctx, dir, "git", "remote", "get-url", "origin")
		if err != nil {
			if !named {
				return nil, nil
			}
			return nil, usageError{fmt.Errorf("--project %s: not a Git repository with an origin remote, so the machine cannot clone it", dir)}
		}
		origin := strings.TrimSpace(string(out))
		project := remoteSetupProject{repoKey: domain.TransferRepoKey(origin), cloneURL: domain.CloneURL(origin)}
		if id, err := domain.ParseRepositoryIdentity(project.cloneURL); err == nil && strings.HasPrefix(project.repoKey, "github.com/") {
			// The machine signs in to GitHub over HTTPS and has none of this computer's SSH keys.
			project.cloneURL = "https://github.com/" + id.Namespace + "/" + id.Name + ".git"
		}
		project.name = strings.TrimSuffix(path.Base(filepath.ToSlash(project.cloneURL)), ".git")
		projects = append(projects, project)
	}
	return projects, nil
}

func remoteSSHArgs(dest string, opts remoteSetupOptions, terminal bool) ([]string, error) {
	args := []string{"-o", "ServerAliveInterval=30"}
	if !terminal {
		args = append(args, "-o", "BatchMode=yes")
	}
	if opts.key != "" {
		args = append(args, "-i", opts.key)
	}
	if opts.port != 0 {
		args = append(args, "-p", strconv.Itoa(opts.port))
	}
	if runtime.GOOS == "windows" {
		return args, nil // its ssh cannot share a connection
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	dir := filepath.Join(home, ".ao", "ssh")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	// One connection for every step, so that the machine sees one login and a key's passphrase is asked once. A socket's
	// path has to be short, so the name is a hash.
	socket := filepath.Join(dir, fmt.Sprintf("%08x", crc32.ChecksumIEEE([]byte(strings.Join(append(args, dest), "\n")))))
	return append(args, "-o", "ControlMaster=auto", "-o", "ControlPersist=60", "-o", "ControlPath="+strings.ReplaceAll(socket, "%", "%%")), nil
}

func (s *remoteSetup) run(ctx context.Context, projects []remoteSetupProject) error {
	upload := "umask 077 && mkdir -p " + remoteSetupDir + " && cat > " + remoteSetupDir + "/run.sh"
	if _, err := s.remote(ctx, bytes.NewReader(remoteSetupScript), upload); err != nil {
		return s.failed("machine", "Connecting to "+s.dest, err)
	}
	machine, err := s.script(ctx, "check", "machine")
	if err != nil {
		return s.failed("machine", s.dest+" cannot be set up", err)
	}
	s.report("machine", setupOK, "Machine: "+machine)

	if err := s.install(ctx, "docker", "Docker", "installing it with Compose; the docker group it adds you to equals root on that machine"); err != nil {
		return err
	}
	if err := s.install(ctx, "browser", "Browser for test videos", "installing Google Chrome, ffmpeg and agent-browser"); err != nil {
		if errors.As(err, new(taskExitError)) || ctx.Err() != nil {
			return err
		}
		// Everything but the videos works without it.
		s.result.ToDo = append(s.result.ToDo, "Tests there make no video yet. "+err.Error())
	}
	var channel []string
	if strings.Contains(Version, "-nightly.") {
		channel = []string{"--nightly"}
	}
	s.update(ctx, channel)
	if err := s.install(ctx, "orchestrator", "Orchestrator", "installing it, which takes a few minutes", channel...); err != nil {
		return err
	}
	if err := s.signIns(ctx); err != nil {
		return err
	}
	if err := s.projects(ctx, projects); err != nil {
		return err
	}
	if err := s.settings(ctx, projects); err != nil {
		return err
	}
	if err := s.agents(ctx); err != nil {
		return err
	}
	free, err := s.script(ctx, "check", "disk")
	if gb, convErr := strconv.Atoi(free); err == nil && convErr == nil && gb < remoteLowDiskGB {
		s.result.ToDo = append(s.result.ToDo, fmt.Sprintf("Make room on the disk: %d GB is free, and Docker images fill that quickly.", gb))
	}
	_, _ = s.remote(ctx, nil, "rm -rf "+remoteSetupDir)
	return s.finish()
}

// install runs a step that needs sudo, unless the machine already has what it brings.
func (s *remoteSetup) install(ctx context.Context, step, title, doing string, args ...string) error {
	if detail, err := s.script(ctx, "check", step); err == nil {
		status := setupOK
		if s.updated && step == "orchestrator" {
			status = setupFixed
		}
		s.report(step, status, title+": "+detail)
		return nil
	}
	_, err := s.script(ctx, "check", "sudo")
	asksPassword := err != nil
	if asksPassword && !s.terminal {
		return s.needsPerson([]setupStep{{Step: step, Status: setupNeedsHuman,
			Detail: title + ": sudo asks for a password there. A person must run this command in a terminal and type it."}})
	}
	s.say(title + ": " + doing)
	var said string
	if asksPassword {
		err = s.attached(ctx, append([]string{"do", step}, args...))
	} else {
		said, err = s.script(ctx, "do", step, args...)
	}
	detail, checkErr := s.script(ctx, "check", step)
	switch {
	case checkErr == nil:
		s.report(step, setupFixed, title+": "+detail)
		return nil
	case said == "restart":
		s.report(step, setupNeedsHuman, title+": installed, but the agents there cannot use it until the machine restarts")
		s.result.ToDo = append(s.result.ToDo, "Restart the machine, so that its agents can use Docker. That stops the agents that run there now.")
		return nil
	case err == nil:
		err = checkErr
	}
	return s.failed(step, title, err)
}

// update brings an older Orchestrator on the machine to the newest release. One
// that cannot be updated still works, so a problem is only said.
func (s *remoteSetup) update(ctx context.Context, channel []string) {
	newest, err := s.script(ctx, "check", "update", channel...)
	if err == nil && newest != "" {
		s.say("Orchestrator: updating it to " + newest + "; its sessions keep running")
		if _, err = s.script(ctx, "do", "update", channel...); err == nil {
			s.updated = true
		}
	}
	if err != nil && ctx.Err() == nil {
		s.result.ToDo = append(s.result.ToDo, "Update Orchestrator there, in Settings > Remote hosts. This time it did not work: "+err.Error())
	}
}

// signIns starts the account's and GitHub's sign-in together, so that a person approves both in one go.
func (s *remoteSetup) signIns(ctx context.Context) error {
	name, email := s.c.gitIdentity(ctx)
	steps := []struct {
		name, title string
		args        []string
	}{{"account", "Orchestrator account", nil}, {"github", "GitHub", []string{name, email}}}
	var waiting []setupStep
	for _, step := range steps {
		if detail, err := s.script(ctx, "check", step.name, step.args...); err == nil {
			s.report(step.name, setupOK, step.title+": "+detail)
			continue
		}
		link, err := s.script(ctx, "do", step.name, step.args...)
		if err != nil {
			return s.failed(step.name, step.title, err)
		}
		if link != "" {
			if link, err = s.signInLink(ctx, step.name, link); err != nil {
				return s.failed(step.name, step.title, err)
			}
			waiting = append(waiting, setupStep{Step: step.name, Status: setupNeedsHuman, Detail: step.title + ": " + link})
			if s.terminal {
				s.say(step.title + ": " + link)
			}
			continue
		}
		detail, err := s.script(ctx, "check", step.name, step.args...)
		if err != nil {
			return s.failed(step.name, step.title, err)
		}
		s.report(step.name, setupFixed, step.title+": "+detail)
	}
	if len(waiting) == 0 {
		return nil
	}
	if !s.terminal {
		return s.needsPerson(waiting)
	}
	s.say("Waiting for you to approve that in a browser...")
	for _, step := range steps {
		if !slices.ContainsFunc(waiting, func(w setupStep) bool { return w.Step == step.name }) {
			continue
		}
		if _, err := s.script(ctx, "wait", step.name); err != nil {
			return s.failed(step.name, step.title, err)
		}
		detail, err := s.script(ctx, "check", step.name, step.args...)
		if err != nil && step.name == "github" {
			if link, doErr := s.script(ctx, "do", step.name, step.args...); doErr == nil && link == "" {
				detail, err = s.script(ctx, "check", step.name, step.args...)
			}
		}
		if err != nil {
			return s.failed(step.name, step.title, errors.New("the sign-in was declined or its link expired"))
		}
		s.report(step.name, setupFixed, step.title+": "+detail)
	}
	return nil
}

var signInLine = regexp.MustCompile(`^open (\S+) and check or enter the code ([A-Za-z0-9-]+)$`)

// signInLink is what a person is told to open. The machine names the page, so
// only GitHub's and the one of this computer's own account pass.
func (s *remoteSetup) signInLink(ctx context.Context, step, line string) (string, error) {
	found := signInLine.FindStringSubmatch(line)
	if found == nil {
		return "", fmt.Errorf("the machine gave no sign-in link and code, but %q", line)
	}
	link, code, want := found[1], found[2], "https://github.com/login/device"
	if step == "account" {
		device, err := startDeviceSignIn(ctx, workOSClientID())
		if err != nil {
			return "", fmt.Errorf("check the machine's sign-in link: %w", err)
		}
		want = device.VerificationURI
	}
	if link != want && link != want+"?user_code="+code {
		return "", fmt.Errorf("the machine asks you to sign in at %q, which is not %s. Do not sign in there", link, want)
	}
	return fmt.Sprintf("to sign in %s, open %s and check or enter the code %s", s.dest, link, code), nil
}

func (c *commandContext) gitIdentity(ctx context.Context) (name, email string) {
	read := func(key string) string {
		out, err := c.deps.CommandOutput(ctx, "git", "config", key)
		if err != nil {
			return ""
		}
		return strings.TrimSpace(string(out))
	}
	if name, email = read("user.name"), read("user.email"); name == "" || email == "" {
		return "", ""
	}
	return name, email
}

func (s *remoteSetup) projects(ctx context.Context, projects []remoteSetupProject) error {
	if len(projects) == 0 {
		s.report("project", setupSkipped, "Project: none, because the current directory has no repository with an origin remote; use --project PATH")
		return nil
	}
	listed, err := s.remote(ctx, nil, remoteHostAO+" call project.list")
	if err != nil {
		return s.failed("project", "Project", err)
	}
	var there projectRepoList
	if err := json.Unmarshal([]byte(listed), &there); err != nil {
		return s.failed("project", "Project", err)
	}
	for _, project := range projects {
		if len(there.withRepo(project.repoKey)) > 0 {
			s.report("project", setupOK, "Project "+project.name+": already there")
			continue
		}
		s.say("Project " + project.name + ": cloning it")
		if _, err := s.script(ctx, "do", "project", project.cloneURL, project.name); err != nil {
			return s.failed("project", "Project "+project.name, err)
		}
		s.report("project", setupFixed, "Project "+project.name+": cloned to ~/ao/projects/"+project.name+" and added")
	}
	return nil
}

func (s *remoteSetup) settings(ctx context.Context, projects []remoteSetupProject) error {
	file, err := s.c.exportConfig(ctx, func(keys []string) bool {
		return slices.ContainsFunc(projects, func(p remoteSetupProject) bool { return domain.RepoKeysMatch([]string{p.repoKey}, keys) })
	})
	if errors.Is(err, errDaemonNotRunning) {
		s.report("settings", setupSkipped, "Settings: not copied, because Orchestrator does not run on this computer")
		s.result.ToDo = append(s.result.ToDo, "To copy your settings, start Orchestrator on this computer and run this command again.")
		return nil
	}
	if err != nil {
		return s.failed("settings", "Settings", err)
	}
	if !s.canImport(ctx) {
		s.report("settings", setupSkipped, "Settings: not copied, because the Orchestrator there is too old for it")
		s.result.ToDo = append(s.result.ToDo, "To copy your settings, update Orchestrator on the machine and run this command again.")
		return nil
	}
	data, err := json.Marshal(file)
	if err != nil {
		return err
	}
	out, err := s.remote(ctx, bytes.NewReader(data), testSuiteEnv+"=1 "+remoteHostAO+" config import - --json")
	var imported configImportResult
	if jsonErr := json.Unmarshal([]byte(out), &imported); jsonErr != nil {
		return s.failed("settings", "Settings", errors.Join(err, jsonErr))
	}
	s.result.NotCopied, s.result.SetupCommands = imported.NotCopied, file.setupCommands()
	if len(imported.Failed) > 0 {
		return s.failed("settings", "Settings", errors.New(strings.Join(imported.Failed, "\n")))
	}
	if len(imported.Changed) == 0 {
		s.report("settings", setupOK, "Settings: the same as on this computer")
		return nil
	}
	s.report("settings", setupFixed, fmt.Sprintf("Settings: copied, %d changed", len(imported.Changed)))
	return nil
}

func (s *remoteSetup) canImport(ctx context.Context) bool {
	_, err := s.remote(ctx, nil, remoteHostAO+" config import --help")
	return err == nil
}

func (s *remoteSetup) agents(ctx context.Context) error {
	out, err := s.remote(ctx, nil, remoteHostAO+" agent ls --refresh --json")
	if err != nil {
		return s.failed("agent", "Coding agent", err)
	}
	var inventory agentInventory
	if err := json.Unmarshal([]byte(out), &inventory); err != nil {
		return s.failed("agent", "Coding agent", err)
	}
	var ready []string
	for _, agent := range inventory.Installed {
		if !agent.BuiltIn && (agent.AuthStatus == "authorized" || agent.AuthStatus == "configured") {
			ready = append(ready, agent.Label)
		}
	}
	if len(ready) > 0 {
		s.report("agent", setupOK, "Coding agent: "+strings.Join(ready, ", ")+" signed in")
		return nil
	}
	s.report("agent", setupNeedsHuman, "Coding agent: none is signed in there yet")
	s.result.ToDo = append(s.result.ToDo, "Sign in to a coding agent: in the desktop app open Settings > Agents, select the machine, then install the agent and sign in.")
	return nil
}

func (s *remoteSetup) finish() error {
	var text strings.Builder
	if len(s.result.ToDo) == 0 {
		fmt.Fprintf(&text, "\n%s is ready.\n", s.dest)
	} else {
		fmt.Fprintf(&text, "\n%s is set up. Left for you:\n  %s\n", s.dest, strings.Join(s.result.ToDo, "\n  "))
	}
	text.WriteString("Whatever runs there, also a pull request under test, can use its GitHub and agent sign-ins and, through Docker, the whole machine.\n" +
		"Test only code there that you trust, and keep passwords and keys of live systems off it.\n")
	if _, err := io.WriteString(s.out, text.String()); err != nil {
		return err
	}
	if err := printSetupCommands(s.out, s.result.SetupCommands); err != nil {
		return err
	}
	return printNotCopied(s.out, s.result.NotCopied)
}

func (s *remoteSetup) say(line string) { _, _ = fmt.Fprintln(s.out, line) }

func (s *remoteSetup) report(step, status, detail string) {
	s.result.Steps = append(s.result.Steps, setupStep{Step: step, Status: status, Detail: detail})
	s.say(detail)
}

func (s *remoteSetup) failed(step, title string, err error) error {
	s.result.Steps = append(s.result.Steps, setupStep{Step: step, Status: setupFailed, Detail: title + ": " + err.Error()})
	return fmt.Errorf("%s failed: %w\nRun the same command again to go on from here; it skips what is done", title, err)
}

func (s *remoteSetup) needsPerson(steps []setupStep) error {
	details := make([]string, len(steps))
	for i, step := range steps {
		s.result.Steps = append(s.result.Steps, step)
		details[i] = step.Detail
	}
	return taskExitError{code: setupExitNeedsHuman, msg: "a person must act:\n  " + strings.Join(details, "\n  ") + "\nThen run the same command again; it skips what is done"}
}

// script runs one step of remote_setup.sh and returns what it prints.
func (s *remoteSetup) script(ctx context.Context, mode, step string, args ...string) (string, error) {
	return s.remote(ctx, nil, remoteSetupCommand(append([]string{mode, step}, args...)))
}

func remoteSetupCommand(args []string) string {
	command := "bash " + remoteSetupDir + "/run.sh"
	for _, arg := range args {
		command += " " + shellQuote(arg)
	}
	return command
}

// attached runs a step on this terminal, so that sudo can ask for the password.
func (s *remoteSetup) attached(ctx context.Context, args []string) error {
	sshArgs := slices.Concat(s.sshArgs, []string{"-o", "LogLevel=ERROR", "-t", "--", s.dest, remoteSetupCommand(args)})
	return s.c.deps.RunInteractiveCommand(ctx, "ssh", "", sshArgs, s.c.deps.In, s.out, s.out)
}

func (s *remoteSetup) remote(ctx context.Context, stdin io.Reader, command string) (string, error) {
	var out bytes.Buffer
	err := s.ssh(ctx, stdin, &out, "--", s.dest, command)
	return strings.TrimSpace(out.String()), err
}

func (s *remoteSetup) ssh(ctx context.Context, stdin io.Reader, out io.Writer, args ...string) error {
	var stderr bytes.Buffer
	err := s.c.deps.RunInteractiveCommand(ctx, "ssh", "", slices.Concat(s.sshArgs, args), stdin, out, &stderr)
	// Older ssh leaves the shared connection holding this process's stderr.
	if err == nil || errors.Is(err, exec.ErrWaitDelay) {
		return nil
	}
	said := strings.TrimSpace(stderr.String())
	if strings.Contains(said, "Host key verification failed") {
		return fmt.Errorf("%s\nThis computer does not trust that machine's key. Run `%s` once in a terminal, compare the key it shows with the machine's, and accept it", said, s.login)
	}
	if said == "" {
		return err
	}
	return errors.New(said)
}
