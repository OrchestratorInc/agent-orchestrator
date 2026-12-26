package pilotupdate

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const usage = "usage: ao-pilot update check|build|apply|rollback|relaunch|status [--json] [--gui] [--pilot-dir DIR] [--repo URL] [--branch NAME] [--allow-non-descendant]"

// Main runs `ao-pilot update ARGS`. It returns the exit code.
func Main(ctx context.Context, args []string, stdout, stderr io.Writer) int {
	if len(args) == 0 {
		_, _ = fmt.Fprintln(stderr, usage)
		return 2
	}
	sub := args[0]
	fs := flag.NewFlagSet("update "+sub, flag.ContinueOnError)
	fs.SetOutput(stderr)
	var (
		o      Options
		asJSON bool
		x      applyFlags
	)
	x.register(fs)
	fs.BoolVar(&o.GUI, "gui", false, "build: also build the desktop app")
	fs.StringVar(&o.NodeDir, "node-dir", "", "build --gui: folder with Node 22 to 24 (default: PATH)")
	fs.StringVar(&o.PilotDir, "pilot-dir", "", "pilot folder (default: the folder above this program's folder)")
	fs.StringVar(&o.Repo, "repo", "", "git URL of the fork")
	fs.StringVar(&o.Branch, "branch", "", "branch to follow (default main)")
	fs.BoolVar(&o.AllowNonDescendant, "allow-non-descendant", false, "accept a commit that does not contain the running commit")
	fs.BoolVar(&asJSON, "json", false, "print JSON")
	if err := fs.Parse(args[1:]); err != nil {
		return 2
	}
	if o.PilotDir == "" {
		// ao-pilot lives in <pilot>/bin. Use the folder above it.
		if exe, err := os.Executable(); err == nil && filepath.Base(filepath.Dir(exe)) == "bin" {
			o.PilotDir = filepath.Dir(filepath.Dir(exe))
		}
	}
	if x.logFile != "" {
		f, err := os.OpenFile(x.logFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err == nil {
			defer f.Close()
			stdout, stderr = f, f
		}
	}
	if x.cleanupTask != "" {
		// The helper deletes the scheduled task that started it.
		defer func() { _ = DeleteScheduledTask(x.cleanupTask) }()
	}
	if err := o.defaults(); err != nil {
		_, _ = fmt.Fprintln(stderr, err)
		return 1
	}
	var (
		result any
		err    error
	)
	switch sub {
	case "check":
		var r CheckResult
		r, err = Check(ctx, o)
		result = r
		if err == nil && !asJSON {
			_, _ = fmt.Fprintf(stdout, "installed: %s\nremote:    %s\n%s\n", orUnknown(r.Current), short(r.Target), r.Message)
		}
	case "build":
		o.Log = nil
		var r BuildResult
		r, err = Build(ctx, o)
		result = r
		if err == nil && !asJSON {
			if r.AlreadyCurrent {
				_, _ = fmt.Fprintln(stdout, "Up to date. Nothing to build.")
			} else {
				_, _ = fmt.Fprintf(stdout, "Built %s in %s\n", short(r.Target), r.Staging)
			}
		}
	case "apply", "rollback":
		if err = GuardNotSession(os.Getenv); err != nil {
			break
		}
		a := x.options()
		var r ApplyResult
		switch {
		case sub == "apply" && x.detach:
			err = detachApply(o, x, args[1:])
			if err == nil {
				_, _ = fmt.Fprintln(stdout, "The update runs in the background. Read `ao-pilot update status` for the result.")
			}
			return exitCode(err, stderr)
		case sub == "apply":
			r, err = Apply(ctx, o, a)
		default:
			r, err = Rollback(ctx, o, a)
		}
		result = r
		if err == nil && !asJSON {
			if sub == "rollback" {
				_, _ = fmt.Fprintf(stdout, "rolled back %s. The installed build is %s again.\n", short(r.SHA), orUnknown(short(r.Previous)))
			} else {
				_, _ = fmt.Fprintf(stdout, "installed: %s\nversions: %s\n", short(r.SHA), strings.Join(r.Versions, ", "))
			}
			if len(r.ChatsLost) > 0 {
				_, _ = fmt.Fprintf(stdout, "chat hosts that need resume: %s\n", chatList(r.ChatsLost))
			}
		}
	case "relaunch":
		err = writeRelaunchFromFlags(o, x)
	case "status":
		var st State
		st, err = ReadState(o.Root)
		result = st
		if err == nil && !asJSON {
			_, _ = fmt.Fprintf(stdout, "phase: %s\ncurrent: %s\ntarget: %s\nstaged: %s\nupdate ready: %t\n%s\n",
				st.Phase, orUnknown(st.Current), short(st.Target), short(st.Staged), st.UpdateReady, st.Message)
		}
	default:
		_, _ = fmt.Fprintln(stderr, usage)
		return 2
	}
	if err != nil {
		_, _ = fmt.Fprintln(stderr, err)
		return 1
	}
	if asJSON {
		enc := json.NewEncoder(stdout)
		enc.SetIndent("", "  ")
		_ = enc.Encode(result)
	}
	return 0
}

func orUnknown(s string) string {
	if s == "" {
		return "unknown"
	}
	return s
}

func exitCode(err error, stderr io.Writer) int {
	if err != nil {
		_, _ = fmt.Fprintln(stderr, err)
		return 1
	}
	return 0
}

// applyFlags holds the flags of apply, rollback and relaunch.
type applyFlags struct {
	appDir      string
	acceptChat  bool
	detach      bool
	cleanupTask string
	logFile     string
	stopTimeout time.Duration
	readyTime   time.Duration
	// relaunch command
	exe, dir, units string
	appPID          int
	env             multiFlag
	rArgs           multiFlag
}

type multiFlag []string

func (m *multiFlag) String() string     { return strings.Join(*m, " ") }
func (m *multiFlag) Set(v string) error { *m = append(*m, v); return nil }

func (x *applyFlags) register(fs *flag.FlagSet) {
	fs.StringVar(&x.appDir, "app-dir", "", "apply: the installed desktop app folder (default PILOT/desktop/app)")
	fs.BoolVar(&x.acceptChat, "accept-chat-resume", false, "apply: allow a restart that stops chat hosts")
	fs.BoolVar(&x.detach, "detach", false, "apply: run the update in a separate background program")
	fs.StringVar(&x.cleanupTask, "cleanup-task", "", "internal: scheduled task to delete at the end")
	fs.StringVar(&x.logFile, "log", "", "write output to this file")
	fs.DurationVar(&x.stopTimeout, "stop-timeout", 0, "apply: wait this long for the app and daemon to exit")
	fs.DurationVar(&x.readyTime, "ready-timeout", 0, "apply: wait this long for the new daemon")
	fs.StringVar(&x.exe, "exe", "", "relaunch: program that starts the pilot (Windows)")
	fs.StringVar(&x.dir, "dir", "", "relaunch: working folder")
	fs.StringVar(&x.units, "units", "", "relaunch: systemd user units, separated by commas (Linux)")
	fs.IntVar(&x.appPID, "app-pid", 0, "relaunch: process ID of the running desktop app")
	fs.Var(&x.env, "env", "relaunch: KEY=VALUE for the started program (repeat)")
	fs.Var(&x.rArgs, "arg", "relaunch: argument for the started program (repeat)")
}

func (x applyFlags) options() ApplyOptions {
	return ApplyOptions{AppDir: x.appDir, AcceptChatResume: x.acceptChat, StopTimeout: x.stopTimeout, ReadyTimeout: x.readyTime}
}

func writeRelaunchFromFlags(o Options, x applyFlags) error {
	r := Relaunch{Exe: x.exe, Args: x.rArgs, Dir: x.dir, AppPID: x.appPID, Env: map[string]string{}}
	for _, kv := range x.env {
		k, v, ok := strings.Cut(kv, "=")
		if !ok || k == "" {
			return errorf("--env needs KEY=VALUE, got %q", kv)
		}
		r.Env[k] = v
	}
	for _, u := range strings.Split(x.units, ",") {
		if u = strings.TrimSpace(u); u != "" {
			r.Units = append(r.Units, u)
		}
	}
	return WriteRelaunch(o.Root, r)
}

// detachApply copies the staged ao-pilot to a separate folder and starts it
// there, so that it can replace the installed files while it runs. The helper
// does not belong to the desktop app or to a session.
func detachApply(o Options, x applyFlags, args []string) error {
	st, err := ReadState(o.Root)
	if err != nil {
		return err
	}
	if st.Staged == "" {
		return errorf("no staged build. Run `ao-pilot update build` first")
	}
	name := "ao-pilot"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	src := filepath.Join(o.stagingDir(st.Staged), "bin", name)
	helperDir := filepath.Join(o.Root, "helper")
	if err := os.MkdirAll(helperDir, 0o700); err != nil {
		return err
	}
	// Remove the scripts of earlier scheduled-task starts.
	old, _ := filepath.Glob(filepath.Join(helperDir, "ao-pilot-update-*.cmd"))
	for _, f := range old {
		_ = os.Remove(f)
	}
	dst := filepath.Join(helperDir, "run-"+short(st.Staged)+"-"+name)
	if err := copyFile(src, dst, 0o755); err != nil {
		return err
	}
	var child []string
	for i := 0; i < len(args); i++ {
		if args[i] == "apply" || args[i] == "--detach" || args[i] == "-detach" {
			continue
		}
		child = append(child, args[i])
	}
	log := filepath.Join(o.Root, "apply.log")
	child = append([]string{"update", "apply", "--pilot-dir", o.PilotDir, "--log", log}, child...)
	_, err = startDetached(dst, child, helperDir, cleanEnv())
	return err
}

func copyFile(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}
