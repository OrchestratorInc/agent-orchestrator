package cli

import (
	"archive/tar"
	"bufio"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/spf13/cobra"

	"github.com/aoagents/agent-orchestrator/backend/internal/config"
	"github.com/aoagents/agent-orchestrator/backend/internal/hostcall"
	"github.com/aoagents/agent-orchestrator/backend/internal/previewserver"
	"github.com/aoagents/agent-orchestrator/backend/internal/verify"
)

// A test can run on another of the account's machines. This computer sends a
// line of JSON (verifyOrder) and then the Git objects of each checkout. There,
// `ao verify-host` answers with lines of JSON (verifyFrame): the output while
// it tests, then the result, and after that a tar of the report's folder. When
// the connection ends, the test there stops and cleans up.

// verifyKeepAlive is how often the other machine says something, since a relay
// between the two ends a silent connection. verifySilence is when this computer
// gives up on it.
const (
	verifyKeepAlive = 20 * time.Second
	verifySilence   = 2 * time.Minute
)

// verifyProtocol is this version's way to talk to the other machine. Raise it
// when one that only knows the older way would test something else or send a
// report that is refused, and oldestVerifyProtocol when this one stops
// understanding the older way. Each side says its own before the test starts.
const (
	verifyProtocol       = 1
	oldestVerifyProtocol = 1
)

type verifyOrder struct {
	Protocol int `json:"protocol"`
	// Key is the same for each run of a checkout, so that its images and
	// volumes there are used again.
	Key string `json:"key"`
	// Checkouts are the tested one, and then the folders of --repo.
	Checkouts []verify.Packed `json:"checkouts"`
	// Sources are what they were made from, by the name in Checkouts.
	Sources map[string]verify.Source `json:"sources,omitempty"`
	With    []verify.With            `json:"with,omitempty"`
	Size    image.Point              `json:"size"`
	Test    string                   `json:"test,omitempty"`
	// WithMe is a run with a person at this computer, who gets the app's address.
	WithMe bool `json:"withMe,omitempty"`
	// Env are this computer's AO_VERIFY_ variables: a recipe can have options.
	Env []string `json:"env,omitempty"`
}

type verifyFrame struct {
	// Protocol comes first.
	Protocol int    `json:"protocol,omitempty"`
	Log      string `json:"log,omitempty"`
	// App is the address there of the running app, for the person who takes part.
	// The test starts once this computer answers with a verifyShown.
	App string `json:"app,omitempty"`
	// Hide comes when the test is over and before the app stops: its port can be
	// another app's then. This computer answers with a verifyShown once nothing
	// here leads there.
	Hide bool `json:"hide,omitempty"`
	// Result is followed by the files. The others are why there is none.
	Result    *verify.Result `json:"result,omitempty"`
	NotTested string         `json:"notTested,omitempty"`
	Error     string         `json:"error,omitempty"`
}

// verifyShown says that the person has the app, or why not.
type verifyShown struct {
	Problem string `json:"problem,omitempty"`
}

// verifyShowTime is how long the other machine waits for that, and
// verifyHideTime how long until the app is hidden again.
const (
	verifyShowTime = time.Minute
	verifyHideTime = 15 * time.Second
)

// verifyKey is the name of a checkout's folder on the other machine.
var verifyKey = regexp.MustCompile(`^[0-9a-f]{16}$`)

// verifyMachine is the machine that new agents start on, or "" for this one.
func (c *commandContext) verifyMachine(ctx context.Context) (string, error) {
	if os.Getenv(envSessionArtifactsDir) != "" {
		return "", nil // a Cloud session is on its own machine
	}
	var settings struct {
		NewAgentsHost string `json:"newAgentsHost"`
	}
	err := c.getJSON(ctx, "settings", &settings)
	if errors.Is(err, errDaemonNotRunning) {
		return "", nil
	}
	return settings.NewAgentsHost, err
}

// verifyThere tests the checkout at root on run.machine and puts the report's
// files in run.outDir.
func (c *commandContext) verifyThere(ctx context.Context, log io.Writer, root string, run verifyRun) (*verify.Result, error) {
	if os.Getenv(agentTokenEnv) != "" {
		return nil, exitError{code: exitRefused, err: errors.New("a test on another machine is refused while " + agentTokenEnv + " is set: it would run as your signed-in account, not as the token")}
	}
	order := verifyOrder{Protocol: verifyProtocol, Key: checkoutKey(cmp.Or(run.checkout, root)), Sources: run.sources, Size: run.size, Test: run.test, WithMe: run.show != nil}
	for _, variable := range os.Environ() {
		if strings.HasPrefix(variable, "AO_VERIFY_") {
			order.Env = append(order.Env, variable)
		}
	}
	// Say here what is wrong, before anything is sent. A change can bring its own recipe.
	own, others, err := verify.SplitWith(ctx, root, run.with)
	if err == nil && len(own) == 0 {
		var recipe verify.Recipe
		if recipe, err = verify.LoadRecipe(root); err == nil {
			err = verify.CheckNames(recipe.Repos, run.folders, others)
		}
	}
	if err != nil {
		return nil, usageError{err}
	}
	if err := errors.Join(verify.RefuseForks(ctx, root, own), verify.RefuseForks(ctx, root, others)); err != nil {
		return nil, notTestedError{reason: err.Error()}
	}
	// With the commits that were checked: the other machine tests those or none.
	order.With = slices.Concat(own, others)
	there := &commandContext{deps: c.deps, host: run.machine}
	conn, name, err := there.dialVerify(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, machineProblem(cmp.Or(name, run.machine), err)
	}
	defer func() { _ = conn.Close() }()
	_, _ = fmt.Fprintf(log, "Testing on %s...\n", name)

	objects, err := os.CreateTemp("", "ao-verify-objects-")
	if err != nil {
		return nil, err
	}
	defer func() {
		_ = objects.Close()
		_ = os.Remove(objects.Name())
	}()
	packed, err := verify.Pack(ctx, root, order.With, objects)
	if err != nil {
		return nil, notTestedError{reason: "the change cannot be sent to " + name + ": " + err.Error()}
	}
	order.Checkouts = []verify.Packed{packed}
	for repo, folder := range run.folders {
		top, err := verify.Git(ctx, folder, "rev-parse", "--show-toplevel")
		if err != nil {
			return nil, usageError{fmt.Errorf("--repo %s: %w", repo, err)}
		}
		packed, err := verify.Pack(ctx, top, nil, objects)
		if err != nil {
			return nil, notTestedError{reason: repo + " cannot be sent to " + name + ": " + err.Error()}
		}
		packed.Name = repo
		order.Checkouts = append(order.Checkouts, packed)
	}
	if _, err := objects.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	// Beside reading: the other machine takes the objects when it is ready for them.
	sent := make(chan struct{})
	go func() {
		defer close(sent)
		if json.NewEncoder(conn).Encode(order) == nil {
			_, _ = io.Copy(conn, objects)
		}
	}()
	forwarding, stopForwarding := context.WithCancel(ctx)
	var hide func()
	var forwarded <-chan struct{}
	// From the end of the test on, the app's port there can be another run's.
	tested := sync.OnceFunc(func() {
		stopForwarding()
		if forwarded != nil {
			<-forwarded
		}
		if hide != nil {
			hide()
		}
	})
	defer tested()
	var show func(app string)
	if run.show != nil {
		show = func(app string) {
			var shown verifyShown
			address, ended, err := there.forwardApp(forwarding, app, log)
			if forwarded = ended; err == nil {
				hide, err = run.show(log, address)
			}
			if err != nil {
				shown.Problem = "the app cannot be shown on the other computer: " + err.Error()
			}
			<-sent
			_ = json.NewEncoder(conn).Encode(shown) // a connection that ended says so when it is read
		}
	}
	result, err := receiveVerify(conn, log, run.outDir, show, tested)
	if err != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var impossible notTestedError
	if errors.As(err, &impossible) {
		return nil, notTestedError{reason: name + ": " + impossible.reason}
	}
	if err != nil {
		return nil, fmt.Errorf("%s: %w", name, err)
	}
	result.Machine = name
	return result, nil
}

// forwardApp makes the app at this address of --host answer on this computer
// until ctx ends. ended closes once no connection is left.
func (c *commandContext) forwardApp(ctx context.Context, app string, log io.Writer) (local string, ended <-chan struct{}, err error) {
	address, err := url.Parse(app)
	if err != nil {
		return "", nil, err
	}
	port, err := strconv.Atoi(cmp.Or(address.Port(), map[string]string{"http": "80", "https": "443"}[address.Scheme]))
	if err != nil {
		return "", nil, fmt.Errorf("%s has no port", app)
	}
	dial := func(ctx context.Context) (net.Conn, error) { return c.dialHostLoopback(ctx, port) }
	// Say now that it cannot be reached, not when the person opens it.
	first, err := dial(ctx)
	if err != nil {
		return "", nil, err
	}
	_ = first.Close()
	host, serve, err := forwardPort(ctx, port, dial, log)
	if err != nil {
		return "", nil, err
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = serve()
	}()
	address.Host = host
	return address.String(), done, nil
}

// receiveVerify prints the output of the test that runs at the other end of
// conn, and puts its files in outDir. show gets the address there of an app that
// a person takes part in; it is nil when nobody does. tested is called when the
// test has ended, before its files arrive.
func receiveVerify(conn net.Conn, log io.Writer, outDir string, show func(app string), tested func()) (*verify.Result, error) {
	in := bufio.NewReader(&watchedConn{conn})
	known := false
	for {
		line, err := in.ReadBytes('\n')
		if err != nil {
			return nil, errors.New("the connection ended before the test did; run it again")
		}
		var frame verifyFrame
		if err := json.Unmarshal(line, &frame); err != nil {
			return nil, fmt.Errorf("an answer that this ao does not know: %w", err)
		}
		switch {
		case frame.NotTested != "":
			return nil, notTestedError{reason: frame.NotTested}
		case frame.Error != "":
			return nil, errors.New(frame.Error)
		case frame.Protocol >= oldestVerifyProtocol:
			known = true
			continue
		case frame == verifyFrame{}:
			continue
		case !known:
			// It would test for minutes first, and its report would then be refused.
			return nil, notTestedError{reason: "its Orchestrator is too old for this one; update it there (Settings > Remote hosts, or `ao remote setup` again)"}
		}
		_, _ = io.WriteString(log, frame.Log)
		if frame.App != "" && show != nil {
			show(frame.App)
		}
		if frame.Hide {
			tested()
			_ = json.NewEncoder(conn).Encode(verifyShown{}) // a connection that ended says so when it is read
		}
		if frame.Result != nil {
			tested()
			left, err := unpackFiles(in, outDir, frame.Result)
			if err != nil {
				outcome := "failed"
				if frame.Result.OK {
					outcome = "passed"
				}
				return nil, fmt.Errorf("the test %s, but its report did not arrive: %w", outcome, err)
			}
			for _, file := range left {
				_, _ = fmt.Fprintln(log, "Not sent with the report:", file)
			}
			return frame.Result, nil
		}
	}
}

// watchedConn is a connection whose reads fail after verifySilence without a byte.
type watchedConn struct{ net.Conn }

func (c *watchedConn) Read(p []byte) (int, error) {
	if err := c.SetReadDeadline(time.Now().Add(verifySilence)); err != nil {
		return 0, err
	}
	return c.Conn.Read(p)
}

// machineProblem is why no test can run on the chosen machine.
func machineProblem(machine string, err error) notTestedError {
	hint := "Choose another machine with `ao verify --on <machine>`, or test on this computer with `ao verify --on here`."
	if errors.Is(err, errNotSignedIn) || errors.Is(err, errSignInExpired) {
		return notTestedError{"this computer's ao command cannot reach your other machines yet: " + err.Error(),
			"A person runs `ao login` here once. `ao verify --on here` tests on this computer instead."}
	}
	var unreachable *hostcall.UnreachableError
	if errors.As(err, &unreachable) && unreachable.Offline {
		return notTestedError{machine + " is offline", hint}
	}
	return notTestedError{machine + ": " + err.Error(), hint}
}

// dialVerify connects to --host for a test, and tries once more when the
// account now lists the machine differently.
func (c *commandContext) dialVerify(ctx context.Context) (conn net.Conn, name string, err error) {
	host, err := c.dialHost(ctx, func(client *http.Client, host hostcall.Host) (err error) {
		conn, err = hostcall.DialVerify(ctx, client, host)
		return err
	})
	return conn, host.Label, err
}

// checkoutKey names the checkout at root of this computer.
func checkoutKey(root string) string {
	computer, _ := os.Hostname()
	sum := sha256.Sum256([]byte(computer + "\n" + root))
	return hex.EncodeToString(sum[:8])
}

// testCommandArrives is what is wrong with a test command that names a file
// which the tested copy does not get. there is a test on another machine, and
// asIs one of the folder itself.
func testCommandArrives(ctx context.Context, root, test string, there, asIs bool) error {
	if asIs && !there {
		return nil
	}
	for _, word := range strings.Fields(test) {
		word = strings.Trim(word, `'"`)
		path := word
		if !filepath.IsAbs(path) {
			path = filepath.Join(root, path)
		}
		if info, err := os.Stat(path); word == "" || err != nil || info.IsDir() || inFolder("/usr", path) || inFolder("/bin", path) || inFolder("/dev", path) {
			continue
		}
		if !inFolder(root, path) {
			if !there {
				continue
			}
			return fmt.Errorf("%s is not in this checkout, and only the checkout goes to the other machine; put it in the checkout, it need not be committed", word)
		}
		if filepath.IsAbs(word) {
			if !there {
				continue
			}
			return fmt.Errorf("%s is somewhere else on the other machine; name it from the repository's root", word)
		}
		if _, err := verify.Git(ctx, root, "check-ignore", "--quiet", "--", word); err == nil {
			return fmt.Errorf("%s is ignored by Git, so the tested copy of this checkout does not have it; put it where Git sees it", word)
		}
	}
	return nil
}

func newVerifyHostCommand(ctx *commandContext) *cobra.Command {
	return &cobra.Command{
		Use:    previewserver.VerifyHostCommand,
		Short:  "Internal: test the change of another computer",
		Hidden: true,
		Args:   cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			// A connection that ends closes the output too. Writing to it must then fail, not end this process before it has
			// stopped the app.
			signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)
			runCtx, stop := signal.NotifyContext(cmd.Context(), os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
			defer stop()
			return ctx.verifyForAnother(runCtx, cmd.InOrStdin(), cmd.OutOrStdout())
		},
	}
}

// verifyForAnother tests what comes in from another computer.
func (c *commandContext) verifyForAnother(ctx context.Context, in io.Reader, out io.Writer) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	answer := &verifyAnswer{out: out, lost: cancel}
	ended := make(chan struct{})
	defer close(ended)
	go func() {
		for {
			select {
			case <-ended:
				return
			case <-time.After(verifyKeepAlive):
				answer.send(verifyFrame{})
			}
		}
	}()
	_, dataDir, _, err := config.ResolvePaths()
	if err != nil {
		return err
	}
	folder, remove, result, err := c.verifyOrdered(ctx, dataDir, bufio.NewReader(in), answer, cancel)
	defer remove()
	var impossible notTestedError
	switch {
	case errors.As(err, &impossible):
		answer.send(verifyFrame{NotTested: impossible.reason})
	case err != nil:
		answer.send(verifyFrame{Error: err.Error()})
	default:
		return answer.finish(result, folder)
	}
	return nil
}

// verifyOrdered reads the order and its checkouts from in, and tests them. The
// report's files are in folder, which remove deletes.
func (c *commandContext) verifyOrdered(ctx context.Context, dataDir string, in *bufio.Reader, log *verifyAnswer, cancel func()) (folder string, remove func(), result *verify.Result, err error) {
	var removes []func()
	remove = func() {
		for _, one := range slices.Backward(removes) {
			one()
		}
	}
	line, err := in.ReadBytes('\n')
	if err != nil {
		return "", remove, nil, err
	}
	var order verifyOrder
	if err := json.Unmarshal(line, &order); err != nil {
		return "", remove, nil, err
	}
	if order.Protocol < oldestVerifyProtocol {
		return "", remove, nil, notTestedError{reason: "the Orchestrator of the computer that asks is too old for this one; update it there"}
	}
	log.send(verifyFrame{Protocol: verifyProtocol})
	if !verifyKey.MatchString(order.Key) || len(order.Checkouts) == 0 {
		return "", remove, nil, errors.New("this Orchestrator does not know what to test; update both computers to the same release")
	}
	lockDir := verify.LockDir(dataDir)
	release, err := verify.TakeCheckout(ctx, lockDir, order.Key, log)
	if err != nil {
		return "", remove, nil, err
	}
	removes = append(removes, release)
	place := filepath.Join(lockDir, "checkouts", order.Key)
	run := verifyRun{with: order.With, folders: map[string]string{}, size: order.Size, test: order.Test,
		outDir: filepath.Join(place, "report"), sources: order.Sources}
	if _, known := run.sources[""]; !known {
		run.sources = map[string]verify.Source{"": {Branch: order.Checkouts[0].Branch, Commit: order.Checkouts[0].Commit, Dirty: order.Checkouts[0].Tree != ""}}
	}
	shown := make(chan verifyShown, 1)
	if order.WithMe {
		run.show = func(_ io.Writer, address string) (func(), error) {
			log.send(verifyFrame{App: address})
			select {
			case answer := <-shown:
				if answer.Problem != "" {
					return nil, errors.New(answer.Problem)
				}
				return func() {
					log.send(verifyFrame{Hide: true})
					select {
					case <-shown:
					case <-time.After(verifyHideTime):
					case <-ctx.Done():
					}
				}, nil
			case <-time.After(verifyShowTime):
				return nil, errors.New("the other computer did not say that it shows the app")
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
	}
	_ = os.RemoveAll(run.outDir)
	if err := os.MkdirAll(run.outDir, 0o700); err != nil {
		return "", remove, nil, err
	}
	removes = append(removes, func() { _ = os.RemoveAll(run.outDir) })
	_, _ = fmt.Fprintln(log, "Getting the code...")
	verify.ClearCopies(ctx, place)
	// The same for each run, unlike its copy: the Compose project is named after it.
	run.checkout = filepath.Join(place, "0", order.Checkouts[0].Folder)
	root := ""
	for i, packed := range order.Checkouts {
		if !filepath.IsLocal(packed.Folder) || packed.Folder == "." || filepath.Base(packed.Folder) != packed.Folder {
			return "", remove, nil, fmt.Errorf("%q is not the name of a folder", packed.Folder)
		}
		dir, removeOne, err := verify.Unpack(ctx, lockDir, place, packed, in)
		if err != nil {
			return "", remove, nil, notTestedError{reason: "it cannot get the code: " + err.Error()}
		}
		removes = append(removes, removeOne)
		if i == 0 {
			root = dir
		} else {
			run.folders[packed.Name] = dir
		}
	}
	// Only whether the app is shown still comes in: the other computer went away when this ends.
	go func() {
		defer cancel()
		for answers := json.NewDecoder(in); ; {
			var answer verifyShown
			if answers.Decode(&answer) != nil {
				return
			}
			select {
			case shown <- answer:
			default:
			}
		}
	}()
	for _, variable := range order.Env {
		if name, value, _ := strings.Cut(variable, "="); strings.HasPrefix(name, "AO_VERIFY_") {
			if err := os.Setenv(name, value); err != nil {
				return "", remove, nil, err
			}
		}
	}
	// The test's own `ao` commands are this one.
	if ao, err := os.Executable(); err == nil {
		if err := os.Setenv("PATH", filepath.Dir(ao)+string(os.PathListSeparator)+os.Getenv("PATH")); err != nil {
			return "", remove, nil, err
		}
	}
	result, err = c.verifyHere(ctx, log, root, dataDir, run)
	return run.outDir, remove, result, err
}

// verifyAnswer writes the frames. What is written to it goes out as output.
type verifyAnswer struct {
	mu   sync.Mutex
	out  io.Writer
	lost func()
	done bool
}

func (a *verifyAnswer) Write(p []byte) (int, error) {
	a.send(verifyFrame{Log: string(p)})
	return len(p), nil
}

func (a *verifyAnswer) send(frame verifyFrame) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if !a.done && json.NewEncoder(a.out).Encode(frame) != nil {
		a.lost()
	}
}

// sentName is the last of the files: without it, they did not all arrive. Its
// text names those that could not be read, a line each.
const sentName = ".ao-verify-sent"

// finish sends the result and the files of folder, after which nothing follows.
func (a *verifyAnswer) finish(result *verify.Result, folder string) error {
	a.send(verifyFrame{Result: result})
	a.mu.Lock()
	defer a.mu.Unlock()
	a.done = true
	files := tar.NewWriter(a.out)
	var unread []string
	err := filepath.WalkDir(folder, func(path string, entry fs.DirEntry, err error) error {
		name, _ := filepath.Rel(folder, path)
		if err == nil && !entry.Type().IsRegular() {
			return nil
		}
		var file *os.File
		if err == nil {
			file, err = os.Open(path) //nolint:gosec // a file of the report
		}
		if err != nil {
			// The test may keep a file of its own from others. The report's are checked when they arrive.
			unread = append(unread, fmt.Sprintf("%q (%v)", name, errors.Unwrap(err)))
			return nil
		}
		return addFile(files, name, file)
	})
	if err != nil {
		return err
	}
	last := strings.Join(unread, "\n")
	if err := files.WriteHeader(&tar.Header{Name: sentName, Mode: 0o600, Size: int64(len(last))}); err != nil {
		return err
	}
	_, err = io.WriteString(files, last)
	return errors.Join(err, files.Close())
}

// addFile closes file.
func addFile(files *tar.Writer, name string, file *os.File) error {
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if err := files.WriteHeader(&tar.Header{Name: filepath.ToSlash(name), Mode: 0o644, Size: info.Size(), ModTime: info.ModTime()}); err != nil {
		return err
	}
	// What the test left running may still write to it.
	_, err = io.CopyN(files, file, info.Size())
	return err
}

// unpackFiles puts the files of the tar in outDir, and none outside it, once
// they all arrived and result's are among them. unread are those that could not
// be sent.
func unpackFiles(in io.Reader, outDir string, result *verify.Result) (unread []string, err error) {
	// Apart at first: outDir may have an older run's.
	arriving, err := os.MkdirTemp(outDir, ".arriving-")
	if err != nil {
		return nil, err
	}
	defer func() { _ = os.RemoveAll(arriving) }()
	names, unread, err := unpackInto(arriving, in)
	if err != nil {
		return nil, err
	}
	for _, name := range []string{result.Report, result.Video, result.Recording, result.Sheet, result.TestLog, result.AppLog} {
		if name != "" && !slices.Contains(names, filepath.FromSlash(name)) {
			return nil, fmt.Errorf("%s is not among its files", name)
		}
	}
	root, err := os.OpenRoot(outDir)
	if err != nil {
		return nil, err
	}
	defer func() { _ = root.Close() }()
	return unread, publish(root, filepath.Base(arriving), names)
}

// publish moves the files from the folder arriving of root to root, all of them
// or none. A file with such a name there goes, as an older run's. A folder is no
// run's, so it stays and nothing is moved.
func publish(root *os.Root, arriving string, names []string) (err error) {
	for _, name := range names {
		if there, err := root.Lstat(name); err == nil && there.IsDir() {
			return fmt.Errorf("%s in the output folder is a folder; move it or choose another --out", name)
		}
	}
	// Below arriving, so that it goes with it.
	replaced := filepath.Join(arriving, ".replaced")
	var undo []func()
	defer func() {
		if err != nil {
			for _, back := range slices.Backward(undo) {
				back()
			}
		}
	}()
	move := func(from, to string) error {
		if err := errors.Join(root.MkdirAll(filepath.Dir(to), 0o755), root.Rename(from, to)); err != nil {
			return err
		}
		undo = append(undo, func() { _ = root.Rename(to, from) })
		return nil
	}
	for _, name := range names {
		if _, statErr := root.Lstat(name); statErr == nil {
			if err := move(name, filepath.Join(replaced, name)); err != nil {
				return err
			}
		}
		if err := move(filepath.Join(arriving, name), name); err != nil {
			return err
		}
	}
	return nil
}

// maxVerifyFiles keeps a machine that never stops sending from filling this one's disk.
var maxVerifyFiles int64 = 4 << 30

// unpackInto puts the files of the tar in dir, and none outside it.
func unpackInto(dir string, in io.Reader) (names, unread []string, err error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = root.Close() }()
	limited := &io.LimitedReader{R: in, N: maxVerifyFiles}
	defer func() {
		if err != nil && limited.N <= 0 {
			err = fmt.Errorf("its files are larger than %d MB together", maxVerifyFiles>>20)
		}
	}()
	for files := tar.NewReader(limited); ; {
		header, err := files.Next()
		if errors.Is(err, io.EOF) {
			return nil, nil, errors.New("the connection ended before all of it was sent")
		}
		if err != nil {
			return nil, nil, err
		}
		if header.Typeflag != tar.TypeReg {
			continue
		}
		if header.Name == sentName {
			last, err := io.ReadAll(io.LimitReader(files, 64<<10))
			return names, strings.FieldsFunc(string(last), func(r rune) bool { return r == '\n' }), err
		}
		name := filepath.Clean(filepath.FromSlash(header.Name))
		if err := root.MkdirAll(filepath.Dir(name), 0o755); err != nil {
			return nil, nil, err
		}
		file, err := root.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
		if err != nil {
			return nil, nil, err
		}
		_, err = io.Copy(file, files) //nolint:gosec // maxVerifyFiles is its limit
		if err := errors.Join(err, file.Close()); err != nil {
			return nil, nil, err
		}
		names = append(names, name)
	}
}
