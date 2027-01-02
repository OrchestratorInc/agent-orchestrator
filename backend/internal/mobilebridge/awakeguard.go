package mobilebridge

import (
	"context"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	awakeGuardInterval     = 15 * time.Second
	awakeGuardBatteryEvery = 4 // each reading spawns pmset
	// Matches the wake helper's default stop.
	awakeStopBatteryPercent = 10
	awakePauseLowBattery    = "low_battery"
)

// Battery is one reading of what powers this machine.
type Battery struct {
	OnBattery bool
	Percent   int
}

// AwakeHold is the idle and closed-lid hold an AwakeGuard protects.
type AwakeHold interface {
	Start() error
	Stop()
	Active() bool
	HasBattery() bool
	ConfigureLid(on, allowSetup bool) error
	LidStatus() (supported, active bool, reason string)
}

// AwakeGuard gives caffeinate the battery and heat stop only the wake helper has.
type AwakeGuard struct {
	hold        AwakeHold
	interval    time.Duration
	readBattery func() (Battery, error)

	opMu sync.Mutex // held through slow hold changes; mu guards only the fields
	mu   sync.Mutex

	wanted, lidWanted bool
	lidRetry          bool
	pause             string
	checks            int
	cancel            context.CancelFunc
}

// NewAwakeGuard guards hold.
func NewAwakeGuard(hold AwakeHold) *AwakeGuard {
	return &AwakeGuard{hold: hold, interval: awakeGuardInterval, readBattery: readBattery}
}

// Start holds the machine awake, or starts paused on a low battery.
func (g *AwakeGuard) Start() error {
	g.opMu.Lock()
	defer g.opMu.Unlock()
	if g.isWanted() {
		if g.PauseReason() != "" {
			return nil
		}
		return g.hold.Start()
	}
	pause := ""
	if g.hold.HasBattery() {
		if battery, err := g.readBattery(); err == nil && battery.low() {
			pause = awakePauseLowBattery
		}
	}
	if pause == "" {
		if err := g.hold.Start(); err != nil {
			return err
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	g.mu.Lock()
	g.wanted, g.pause, g.checks, g.cancel = true, pause, 0, cancel
	g.mu.Unlock()
	if g.interval > 0 {
		go g.run(ctx)
	}
	return nil
}

// Stop releases both holds and forgets a pause.
func (g *AwakeGuard) Stop() {
	g.opMu.Lock()
	defer g.opMu.Unlock()
	g.mu.Lock()
	if g.cancel != nil {
		g.cancel()
	}
	g.wanted, g.lidWanted, g.lidRetry, g.pause, g.cancel = false, false, false, "", nil
	g.mu.Unlock()
	g.hold.Stop()
}

// Active reports whether the machine is held awake now.
func (g *AwakeGuard) Active() bool { return g.hold.Active() }

// HasBattery reports whether this machine is a laptop.
func (g *AwakeGuard) HasBattery() bool { return g.hold.HasBattery() }

// PauseReason says why a wanted hold is released, or "" while it is not.
func (g *AwakeGuard) PauseReason() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.pause
}

// ConfigureLid adds or drops the closed-lid hold; a pause only remembers it.
func (g *AwakeGuard) ConfigureLid(on, allowSetup bool) error {
	g.opMu.Lock()
	defer g.opMu.Unlock()
	g.mu.Lock()
	g.lidWanted, g.lidRetry = on, false
	paused := g.pause != ""
	g.mu.Unlock()
	return g.hold.ConfigureLid(on && !paused, allowSetup)
}

// LidStatus reports the lid hold, naming the pause when there is one.
func (g *AwakeGuard) LidStatus() (supported, active bool, reason string) {
	supported, active, reason = g.hold.LidStatus()
	if pause := g.PauseReason(); pause != "" && supported {
		return true, false, pause
	}
	return supported, active, reason
}

func (g *AwakeGuard) isWanted() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.wanted
}

func (g *AwakeGuard) run(ctx context.Context) {
	ticker := time.NewTicker(g.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			g.checkIn(ctx)
		}
	}
}

func (g *AwakeGuard) check() { g.checkIn(context.Background()) }

func (g *AwakeGuard) checkIn(ctx context.Context) {
	g.opMu.Lock()
	defer g.opMu.Unlock()
	if ctx.Err() != nil {
		return
	}
	g.mu.Lock()
	wanted, lidWanted, lidRetry, pause := g.wanted, g.lidWanted, g.lidRetry, g.pause
	readNow := g.checks%awakeGuardBatteryEvery == 0
	g.checks++
	g.mu.Unlock()
	if !wanted {
		return
	}
	if pause != "" {
		if pause != awakePauseLowBattery {
			return
		}
		battery, err := g.readBattery()
		if err != nil || !battery.recovered() || g.hold.Start() != nil {
			return
		}
		g.setPause("")
		g.restoreLid(lidWanted)
		return
	}
	next := ""
	if lidWanted {
		_, active, reason := g.hold.LidStatus()
		switch reason {
		case awakePauseLowBattery, "critical_heat", "battery_unknown":
			next = reason
		}
		readNow = readNow && !active
	}
	if next == "" && readNow && g.hold.HasBattery() {
		if battery, err := g.readBattery(); err == nil && battery.low() {
			next = awakePauseLowBattery
		}
	}
	if next == "" {
		if lidRetry {
			g.restoreLid(lidWanted)
		}
		return
	}
	g.setPause(next)
	g.hold.Stop()
}

func (g *AwakeGuard) restoreLid(on bool) {
	failed := g.hold.ConfigureLid(on, false) != nil
	g.mu.Lock()
	g.lidRetry = failed
	g.mu.Unlock()
}

func (g *AwakeGuard) setPause(reason string) {
	g.mu.Lock()
	g.pause, g.lidRetry = reason, false
	g.mu.Unlock()
}

func (b Battery) low() bool       { return b.OnBattery && b.Percent < awakeStopBatteryPercent }
func (b Battery) recovered() bool { return !b.OnBattery || b.Percent > awakeStopBatteryPercent }

func readBattery() (Battery, error) {
	ctx, cancel := context.WithTimeout(context.Background(), processProbeTimeout)
	defer cancel()
	out, err := aoprocess.CommandContext(ctx, "pmset", "-g", "batt").Output()
	if err != nil {
		return Battery{}, err
	}
	return parseBattery(string(out))
}

func parseBattery(out string) (Battery, error) {
	if !strings.Contains(out, "drawing from") {
		return Battery{}, errors.New("unexpected pmset battery output")
	}
	battery := Battery{OnBattery: strings.Contains(out, "'Battery Power'")}
	before, _, found := strings.Cut(out, "%")
	if found {
		digits := before[strings.LastIndexAny(before, " \t")+1:]
		percent, err := strconv.Atoi(digits)
		if err != nil {
			return Battery{}, err
		}
		battery.Percent = percent
		return battery, nil
	}
	if battery.OnBattery {
		return Battery{}, errors.New("pmset reported no battery level")
	}
	return battery, nil
}
