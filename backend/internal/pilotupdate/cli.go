package pilotupdate

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const usage = "usage: ao-pilot update check|build|status [--json] [--pilot-dir DIR] [--repo URL] [--branch NAME] [--allow-non-descendant]"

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
	)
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
