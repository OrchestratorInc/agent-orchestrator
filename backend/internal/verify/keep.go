package verify

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// A kept app is the recipe's app left running for people to use, such as the
// version of a pull request. It has a port and a Compose project of its own, so
// runs in the same checkout do not disturb it.

// keptLog is where a person reads the output of a kept app.
const keptLog = "`ao preview status`"

// KeepReport is a line that Host prints: where the app answers, or why it does
// not run.
type KeepReport struct {
	URL   string `json:"url,omitempty"`
	Error string `json:"error,omitempty"`
}

// Host keeps the app of the checkout at root running for the process that holds
// the other end of stdin, and stops it when that process closes it or dies. It
// prints a KeepReport to stdout for each change; the app's output goes to log.
func Host(ctx context.Context, root, lockDir string, stdin io.Reader, stdout, log io.Writer) error {
	// A process that dies closes stdout and log too. Writing to them must then
	// fail, not end this process before it has stopped the app.
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)
	output, outlive, err := outliving(log)
	if err != nil {
		return err
	}
	defer outlive()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		_, _ = io.Copy(io.Discard, stdin)
		cancel()
	}()
	reports := json.NewEncoder(stdout)
	recipe, err := LoadRecipe(root)
	var repos []Repo
	if err == nil && len(recipe.Repos) > 0 {
		var remove func()
		if repos, remove, err = CheckOutRepos(ctx, root, lockDir, recipe.Repos, nil, nil); err == nil {
			defer remove()
		}
	}
	if err == nil {
		err = keep(ctx, Options{Root: root, LockDir: lockDir, Recipe: recipe, Repos: repos, Log: output, Env: os.Environ()}, func(address string) {
			_ = reports.Encode(KeepReport{URL: address})
		})
	}
	if err != nil {
		_ = reports.Encode(KeepReport{Error: err.Error()})
	}
	return err
}

// outliving is a file that passes on to log what is written to it, and that the
// app and the stop command can still write to when log is closed. The returned
// function passes on the rest and ends that.
func outliving(log io.Writer) (*os.File, func(), error) {
	r, w, err := os.Pipe()
	if err != nil {
		return nil, nil, err
	}
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		_, _ = io.Copy(log, r)
		_, _ = io.Copy(io.Discard, r)
	}()
	return w, func() {
		_ = w.Close()
		// A program that the app left behind must not keep this open.
		if r.SetReadDeadline(time.Now().Add(time.Second)) == nil {
			<-ended
		}
		_ = r.Close()
	}, nil
}

// keep starts the app, gives its address to ready once it answers, and keeps it
// running until ctx ends or the app does. It has stopped the app on return.
func keep(ctx context.Context, opts Options, ready func(address string)) error {
	if !strings.Contains(opts.Recipe.URL, portVariable) {
		return fmt.Errorf("%s: an app that keeps running needs a port of its own: put %s in url and make the app listen on it", RecipePath, portVariable)
	}
	opts.project, opts.kept = composeProject("ao-preview-", opts.Root), true
	result := &Result{}
	app, err := opts.launch(ctx, opts.Log, keptLog, result)
	if err != nil {
		return err
	}
	defer app.end()
	if !app.ready {
		return errors.New(result.Steps[0].Detail)
	}
	// It would stay open for as long as the pull request does.
	if len(result.OpenPorts) > 0 {
		return errors.New(openPortsProblem(result.OpenPorts))
	}
	ready(opts.Recipe.URL)
	select {
	case <-ctx.Done():
		return nil
	case err := <-app.exited:
		app.exited <- err
		// A start command that ended well may have left the app in the background.
		if err == nil && answers(ctx, &http.Client{Timeout: 5 * time.Second}, opts.Recipe.URL) {
			<-ctx.Done()
			return nil
		}
		return fmt.Errorf("the app stopped; see %s", keptLog)
	}
}
