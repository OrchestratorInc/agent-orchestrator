package verify

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"io"
	"math/rand/v2"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/datadirlock"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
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

// dockerTimeout bounds the question why Docker did not start the app.
const dockerTimeout = 10 * time.Second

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
}

const unfinishedSuffix = ".unfinished"

// clearLeftovers stops what the checkout's last run left when it was killed.
// finished records that this run has cleaned up.
func (o *Options) clearLeftovers(ctx context.Context) (finished func()) {
	marker := filepath.Join(o.LockDir, o.project+unfinishedSuffix)
	stopUnfinished(ctx, marker, os.Environ(), o.Log)
	data, _ := json.Marshal(unfinished{Root: o.Root, URL: o.Recipe.URL, Stop: o.Recipe.Stop, Port: o.port})
	_ = os.WriteFile(marker, data, 0o600)
	return func() { _ = os.Remove(marker) }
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

// stopUnfinished runs the stop command that marker recorded. The marker stays
// when the command fails, for the next try, unless its checkout is gone.
func stopUnfinished(ctx context.Context, marker string, env []string, log io.Writer) {
	data, err := os.ReadFile(marker)
	if err != nil {
		return
	}
	var left unfinished
	if json.Unmarshal(data, &left) == nil && strings.TrimSpace(left.Stop) != "" {
		_, _ = fmt.Fprintf(log, "Cleaning up after a run of %s that was killed...\n", left.Root)
		_, statErr := os.Stat(left.Root)
		if statErr != nil {
			// Docker Compose finds a project by its name alone.
			left.Root = filepath.Dir(marker)
		}
		o := Options{Root: left.Root, Recipe: Recipe{URL: left.URL}, Env: env, port: left.Port,
			project: strings.TrimSuffix(filepath.Base(marker), unfinishedSuffix)}
		stopCtx, cancel := context.WithTimeout(ctx, stopTimeout)
		defer cancel()
		if err := o.command(stopCtx, left.Stop).Run(); err != nil && statErr == nil {
			_, _ = fmt.Fprintf(log, "The stop command failed: %v\n", err)
			return
		}
	}
	_ = os.Remove(marker)
}

// dockerProblem is why a start command that uses Docker cannot work on this
// machine, or "".
func dockerProblem(ctx context.Context, start string) string {
	if !strings.Contains(start, "docker") {
		return ""
	}
	if _, err := exec.LookPath("docker"); err != nil {
		return "Docker is not installed on this machine"
	}
	ctx, cancel := context.WithTimeout(ctx, dockerTimeout)
	defer cancel()
	if out, err := aoprocess.CommandContext(ctx, "docker", "version", "--format", "{{.Server.Version}}").CombinedOutput(); err != nil {
		lines := strings.Split(strings.TrimSpace(string(out)), "\n")
		return "Docker does not answer on this machine (" + strings.TrimSpace(lines[len(lines)-1]) + ")"
	}
	if strings.Contains(start, "docker compose") && aoprocess.CommandContext(ctx, "docker", "compose", "version").Run() != nil {
		return "Docker Compose is not installed on this machine"
	}
	return ""
}
