package pilotupdate

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"time"
)

// Options holds the places and the tools of the updater.
type Options struct {
	// PilotDir is the pilot folder, normally ~/.ao/task-pilot.
	PilotDir string
	// BinDir holds the installed ao and ao-pilot. Default: PilotDir/bin.
	BinDir string
	// Root holds all updater state. Default: PilotDir/update.
	Root   string
	Repo   string
	Branch string
	// AllowNonDescendant lets a build replace the running commit with a commit
	// that does not contain it. The default refuses.
	AllowNonDescendant bool
	// GUI also builds the desktop app. It needs Node and takes much longer.
	GUI bool
	// NodeDir holds a supported Node (22 to 24) for the app build. Empty uses PATH.
	NodeDir string
	Exec               Exec
	// Smoke starts the staged build and checks that it is healthy. nil uses the
	// real check.
	Smoke func(ctx context.Context, o Options, stagedBin, sha string) error
	Log   io.Writer
	Now   func() time.Time
}

// DefaultPilotDir returns ~/.ao/task-pilot.
func DefaultPilotDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".ao", "task-pilot"), nil
}

func (o *Options) defaults() error {
	if o.PilotDir == "" {
		dir, err := DefaultPilotDir()
		if err != nil {
			return err
		}
		o.PilotDir = dir
	}
	if o.BinDir == "" {
		o.BinDir = filepath.Join(o.PilotDir, "bin")
	}
	if o.Root == "" {
		o.Root = filepath.Join(o.PilotDir, "update")
	}
	if o.Repo == "" {
		o.Repo = DefaultRepo
	}
	if o.Branch == "" {
		o.Branch = "main"
	}
	if o.Exec == nil {
		o.Exec = RunCommand
	}
	if o.Now == nil {
		o.Now = time.Now
	}
	return nil
}

func (o Options) srcDir() string               { return filepath.Join(o.Root, "src") }
func (o Options) stagingDir(sha string) string { return filepath.Join(o.Root, "staging", sha) }
func (o Options) smokeDir(sha string) string   { return filepath.Join(o.Root, "smoke", short(sha)) }
