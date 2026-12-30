package sessiondesktop

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	width   = 1280
	height  = 720
	maxApps = 8
)

type display struct {
	dir, workspace string
	env            []string
	mu             sync.Mutex
	children       map[*exec.Cmd]context.CancelFunc
	dead           chan struct{}
	wait           sync.WaitGroup
	capture        sync.Mutex
	lastFrame      time.Time
}

func (d *display) prepare(cmd *exec.Cmd) *exec.Cmd {
	cmd.Env = d.env
	cmd.Dir = d.dir
	cmd.WaitDelay = time.Second
	return cmd
}

func (d *display) xdotool(ctx context.Context, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	return d.prepare(process.CommandContext(ctx, "/usr/bin/xdotool", args...)).Output()
}

func (d *display) spawn(ctx context.Context, essential bool, extra *os.File, args ...string) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.children == nil || len(d.children) >= maxApps+2 {
		return errors.New("desktop closed or app limit reached")
	}
	if len(args) == 0 || !filepath.IsAbs(args[0]) || filepath.Clean(args[0]) != args[0] {
		return errors.New("use a clean absolute application path")
	}
	if _, err := exec.LookPath(args[0]); err != nil {
		return errors.New("application is missing or not executable")
	}
	child, cancel := context.WithCancel(ctx)
	cmd := d.prepare(process.CommandContext(child, "/usr/bin/prlimit", "--nofile=4096", "--fsize=268435456", "--"))
	cmd.Args = append(cmd.Args, args...)
	if !essential && filepath.IsAbs(d.workspace) {
		cmd.Dir = d.workspace
	}
	if extra != nil {
		cmd.ExtraFiles = []*os.File{extra}
	}
	if essential && args[0] == "/usr/bin/Xvfb" {
		process.ConfigureTreeTermination(cmd, time.Second)
	} else {
		process.ConfigureTreeCancellation(cmd)
	}
	cmd.SysProcAttr.Pdeathsig = syscall.SIGKILL
	if err := cmd.Start(); err != nil {
		cancel()
		return err
	}
	d.children[cmd] = cancel
	d.wait.Add(1)
	go func() {
		defer d.wait.Done()
		defer cancel()
		_ = cmd.Wait()
		process.CleanupTree(cmd)
		d.mu.Lock()
		defer d.mu.Unlock()
		delete(d.children, cmd)
		if essential {
			select {
			case d.dead <- struct{}{}:
			default:
			}
		}
	}()
	return nil
}

func (d *display) close() {
	d.mu.Lock()
	for _, cancel := range d.children {
		cancel()
	}
	d.children = nil
	d.mu.Unlock()
	d.wait.Wait()
	_ = os.RemoveAll(d.dir)
}

func openDisplay(ctx context.Context, root, workspace string) (*display, error) {
	if os.Geteuid() == 0 {
		return nil, errors.New("run AO as a non-root Linux user")
	}
	for _, tool := range []string{"Xvfb", "xauth", "openbox", "xdotool", "import", "prlimit"} {
		if _, err := exec.LookPath("/usr/bin/" + tool); err != nil {
			return nil, fmt.Errorf("install %s on the Linux host", tool)
		}
	}
	if !filepath.IsAbs(root) || len(root) > 65 || strings.ContainsAny(root, ",;%") {
		return nil, errors.New("use a shorter absolute AO data directory without D-Bus separators")
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, err
	}
	dir, err := os.MkdirTemp(root, "display-")
	if err != nil {
		return nil, err
	}
	auth := filepath.Join(dir, "Xauthority")
	bus := "unix:path=" + filepath.Join(dir, "bus")
	d := &display{dir: dir, workspace: workspace, children: make(map[*exec.Cmd]context.CancelFunc), dead: make(chan struct{}, 1),
		env: []string{"HOME=" + dir, "XDG_RUNTIME_DIR=" + dir, "TMPDIR=" + dir, "XAUTHORITY=" + auth, "PATH=/usr/local/bin:/usr/bin:/bin", "LANG=C.UTF-8", "GDK_BACKEND=x11", "QT_QPA_PLATFORM=xcb", "DBUS_SESSION_BUS_ADDRESS=" + bus}}
	ready := false
	defer func() {
		if !ready {
			d.close()
		}
	}()
	var cookie [16]byte
	if _, err = rand.Read(cookie[:]); err != nil {
		return nil, err
	}
	addCookie := func(name string) error {
		cmd := d.prepare(process.CommandContext(ctx, "/usr/bin/xauth", "-q"))
		cmd.Stdin = strings.NewReader("add " + name + " MIT-MAGIC-COOKIE-1 " + hex.EncodeToString(cookie[:]) + "\n")
		return cmd.Run()
	}
	// Xvfb loads the cookie before -displayfd reports the number needed by clients.
	if err := addCookie(":65534"); err != nil {
		return nil, err
	}
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer func() { _ = r.Close() }()
	err = d.spawn(ctx, true, w, "/usr/bin/Xvfb", "-displayfd", "3", "-screen", "0", "1280x720x24", "-nolisten", "tcp", "-auth", auth, "-noreset", "-extension", "MIT-SHM")
	_ = w.Close()
	if err != nil {
		return nil, err
	}
	_ = r.SetReadDeadline(time.Now().Add(5 * time.Second))
	var buf [16]byte
	n, err := r.Read(buf[:])
	if err != nil {
		return nil, err
	}
	number, err := strconv.ParseUint(strings.TrimSpace(string(buf[:n])), 10, 16)
	if err != nil {
		return nil, err
	}
	name := ":" + strconv.Itoa(int(number))
	if err := addCookie(name); err != nil {
		return nil, err
	}
	d.env = append(d.env, "DISPLAY="+name)
	if _, err = d.xdotool(ctx, "getdisplaygeometry"); err != nil {
		return nil, err
	}
	if err := d.spawn(ctx, true, nil, "/usr/bin/openbox", "--sm-disable"); err != nil {
		return nil, err
	}
	for deadline := time.Now().Add(4 * time.Second); time.Now().Before(deadline); {
		if desktops, e := d.xdotool(ctx, "get_num_desktops"); e == nil && strings.TrimSpace(string(desktops)) != "0" {
			ready = true
			return d, nil
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-d.dead:
			return nil, errors.New("virtual display stopped during startup")
		case <-time.After(40 * time.Millisecond):
		}
	}
	return nil, errors.New("the Openbox window manager did not become ready")
}

func (d *display) frame(ctx context.Context) ([]byte, error) {
	d.capture.Lock()
	defer d.capture.Unlock()
	if delay := 200*time.Millisecond - time.Since(d.lastFrame); delay > 0 {
		select {
		case <-time.After(delay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	d.lastFrame = time.Now()
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	return d.prepare(process.CommandContext(ctx, "/usr/bin/import", "-silent", "-window", "root", "-quality", "72", "jpeg:-")).Output()
}

var keyPattern = regexp.MustCompile("^[A-Za-z0-9_]{1,24}([+][A-Za-z0-9_]{1,24}){0,4}$")

type action struct {
	Type   string
	X, Y   int
	Button int
	Text   string
}

func (d *display) input(ctx context.Context, a action) error {
	var args []string
	switch a.Type {
	case "click", "move":
		if a.X < 0 || a.X >= width || a.Y < 0 || a.Y >= height || a.Button < 0 || a.Button > 5 {
			return errors.New("invalid coordinates or button")
		}
		args = []string{"mousemove", strconv.Itoa(a.X), strconv.Itoa(a.Y)}
		if a.Type == "click" {
			args = append(args, "click", strconv.Itoa(max(a.Button, 1)))
		}
	case "key":
		if !keyPattern.MatchString(a.Text) {
			return errors.New("invalid key")
		}
		args = []string{"key", a.Text}
	case "type":
		if len(a.Text) > 512 {
			return errors.New("text too long")
		}
		ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		cmd := d.prepare(process.CommandContext(ctx, "/usr/bin/xdotool", "type", "--delay", "1", "--file", "-"))
		cmd.Stdin = strings.NewReader(a.Text)
		return cmd.Run()
	default:
		return errors.New("unknown desktop input")
	}
	_, err := d.xdotool(ctx, args...)
	return err
}

func (d *display) browser(ctx context.Context) error {
	for _, name := range []string{"/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"} {
		if _, err := exec.LookPath(name); err == nil {
			return d.spawn(ctx, false, nil, name, "--user-data-dir="+filepath.Join(d.dir, "browser"), "--no-first-run", "--no-default-browser-check", "--disable-sync", "--ozone-platform=x11", "about:blank")
		}
	}
	return errors.New("install Chrome or Chromium on the Linux host")
}
