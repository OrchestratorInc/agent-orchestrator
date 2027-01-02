package verify

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"io"
	"maps"
	"math/rand/v2"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// Sessions that share a machine test at the same time. What two runs cannot
// share is held under a file lock in Options.LockDir, which the OS frees when
// a run ends or dies.

// LockDir is where this machine's runs keep out of each other's way.
func LockDir(dataDir string) string { return filepath.Join(dataDir, "verify") }

// portVariable in a recipe's url becomes a free port of the run's own.
const portVariable = "${AO_VERIFY_PORT}"

// The ports a run picks from. No operating system hands these out by itself,
// so nothing takes one between the pick and the app listening on it.
const (
	firstPort = 20000
	portCount = 1000
)

// dockerTimeout bounds a question to Docker.
const dockerTimeout = 10 * time.Second

// dockerStartTimeout is how long Docker may take to answer at first: a new Cloud
// session's starts on the first question, once the machine's disk is there. One
// that is not running refuses at once.
const dockerStartTimeout = 3 * time.Minute

// turn waits until no other run holds name. taken says what the other run does.
func (o *Options) turn(ctx context.Context, name, taken string) (release func(), err error) {
	lock, err := datadirlock.WaitNamed(ctx, o.LockDir, name+".lock", func(pid int) {
		_, _ = fmt.Fprintf(o.Log, "Another ao verify (process %d) %s. Waiting for it to finish...\n", pid, taken)
	})
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		// A disk that cannot lock files is no reason not to test.
		_, _ = fmt.Fprintf(o.Log, "Going on without waiting for other runs: %v\n", err)
	}
	return func() { _ = lock.Release() }, nil
}

// takePort holds the app's port for this run. Runs on a fixed port take turns.
func (o *Options) takePort(ctx context.Context) (release func(), err error) {
	if !strings.Contains(o.Recipe.URL, portVariable) {
		_, port, err := net.SplitHostPort(address(o.Recipe.URL))
		if err != nil {
			return nil, err
		}
		o.port = port
		return o.turn(ctx, "port-"+port, "uses port "+port)
	}
	first := rand.IntN(portCount) //nolint:gosec // spreads the runs, keeps no secret
	if o.kept {
		// The same port again after a restart, so that its address stays valid.
		first = int(crc32.ChecksumIEEE([]byte(o.project)) % portCount)
	}
	for i := range portCount {
		port := strconv.Itoa(firstPort + (first+i)%portCount)
		// On a disk that cannot lock files, a port that is free will do.
		lock, err := datadirlock.AcquireNamed(ctx, o.LockDir, "port-"+port+".lock", 0)
		if errors.Is(err, datadirlock.ErrLocked) {
			continue
		}
		if target := strings.ReplaceAll(o.Recipe.URL, portVariable, port); !listening(ctx, address(target)) {
			o.Recipe.URL, o.port = target, port
			return func() { _ = lock.Release() }, nil
		}
		_ = lock.Release()
	}
	return nil, fmt.Errorf("no free port from %d to %d", firstPort, firstPort+portCount-1)
}

// address is the host and port of an http address.
func address(raw string) string {
	target, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	port := target.Port()
	if port == "" {
		port = map[string]string{"http": "80", "https": "443"}[target.Scheme]
	}
	return net.JoinHostPort(target.Hostname(), port)
}

func listening(ctx context.Context, addr string) bool {
	conn, err := (&net.Dialer{Timeout: time.Second}).DialContext(ctx, "tcp", addr)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// composeProject names the Docker Compose project of a run or a kept app after
// its checkout: apart from other checkouts and from the person's own copy of
// the app, whose volumes the recipe's stop would else delete, and found again
// by the next run when this one is killed.
func composeProject(kind, checkout string) string {
	sum := sha256.Sum256([]byte(checkout))
	return kind + hex.EncodeToString(sum[:6])
}

// unfinished is what a run records until it has cleaned up, so that its app
// can still be stopped after the run is killed or the machine restarts.
type unfinished struct {
	Root string `json:"root"`
	URL  string `json:"url"`
	Stop string `json:"stop"`
	Port string `json:"port"`
	// Repos are the folders of the other repositories by their names.
	Repos map[string]string `json:"repos,omitempty"`
	// Older are the copies of earlier runs whose own stop command failed twice.
	// This run's stops the same Compose project, and then they can go.
	Older []string `json:"older,omitempty"`
}

func (u unfinished) folders() []string { return append(slices.Collect(maps.Values(u.Repos)), u.Root) }

const unfinishedSuffix = ".unfinished"

// clearLeftovers stops what the checkout's last run left. finished records that
// this run's app is stopped.
func (o *Options) clearLeftovers(ctx context.Context) (finished func()) {
	marker := filepath.Join(o.LockDir, o.project+unfinishedSuffix)
	left := unfinished{Root: o.Root, URL: o.Recipe.URL, Stop: o.Recipe.Stop, Port: o.port, Repos: map[string]string{},
		Older: stopUnfinished(ctx, marker, o.environment(), o.Log)}
	for _, repo := range o.Repos {
		left.Repos[repo.Name] = repo.Dir
	}
	data, _ := json.Marshal(left)
	_ = os.WriteFile(marker, data, 0o600)
	for _, dir := range left.folders() {
		keepCopy(dir)
	}
	return func() {
		_ = os.Remove(marker)
		for _, dir := range left.folders() {
			letCopyGo(dir)
		}
		for _, dir := range left.Older {
			removeCopy(ctx, dir)
		}
	}
}

// StopUnfinished stops the apps of runs in lockDir that were killed, such as by
// a restart of the machine. Runs that are still going are left alone.
func StopUnfinished(ctx context.Context, lockDir string, env []string, log io.Writer) {
	markers, _ := filepath.Glob(filepath.Join(lockDir, "*"+unfinishedSuffix))
	for _, marker := range markers {
		project := strings.TrimSuffix(filepath.Base(marker), unfinishedSuffix)
		lock, err := datadirlock.AcquireNamed(ctx, lockDir, project+".lock", 0)
		if err != nil {
			continue
		}
		stopUnfinished(ctx, marker, env, log)
		_ = lock.Release()
	}
}

// stopUnfinished runs the stop command that marker recorded, where it was
// recorded. When that fails, the marker stays for the next try, unless its
// checkout is gone, and waiting are the copies to delete once the app is stopped.
func stopUnfinished(ctx context.Context, marker string, env []string, log io.Writer) (waiting []string) {
	data, err := os.ReadFile(marker)
	if err != nil {
		return nil
	}
	var left unfinished
	known := json.Unmarshal(data, &left) == nil
	copies := slices.DeleteFunc(append(left.folders(), left.Older...), func(dir string) bool { return !isCopy(dir) })
	if known && strings.TrimSpace(left.Stop) != "" {
		_, _ = fmt.Fprintf(log, "Stopping the app that an earlier run of %s left...\n", left.Root)
		_, statErr := os.Stat(left.Root)
		if statErr != nil {
			// Docker Compose finds a project by its name alone.
			left.Root = filepath.Dir(marker)
		}
		var repos []Repo
		for name, dir := range left.Repos {
			repos = append(repos, Repo{Name: name, Dir: dir})
			_, err := os.Stat(dir)
			statErr = errors.Join(statErr, err)
		}
		o := Options{Root: left.Root, Recipe: Recipe{URL: left.URL}, Repos: repos, Env: env, port: left.Port,
			project: strings.TrimSuffix(filepath.Base(marker), unfinishedSuffix)}
		stopCtx, cancel := context.WithTimeout(ctx, stopTimeout)
		defer cancel()
		if err := o.command(stopCtx, left.Stop).Run(); err != nil && statErr == nil {
			_, _ = fmt.Fprintf(log, "The stop command failed: %v\n", err)
			return copies
		}
	}
	_ = os.Remove(marker)
	for _, dir := range copies {
		removeCopy(ctx, dir)
	}
	return nil
}
