package freebuff

import (
	"context"
	"regexp"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/modelcatalog"
	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/agent/terminalui"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const modelPickerHeading = "↑↓ choose model · Tab reasoning · Enter select · Esc cancel"

// Freebuff names only the keys that work: no arrows over a single row, no Tab on a model without reasoning.
var modelPickerHeadingRow = regexp.MustCompile(`^(?:↑↓ choose model · )?(?:Tab reasoning · )?Enter select · Esc cancel$`)

// The picker's last row expands or collapses the list.
var modelPickerToggleRow = regexp.MustCompile(`^(?:↑  Show fewer|↓  See all \d+ models)$`)

const (
	modelPickerExpandPrefix = "↓"
	modelPickerScrollbar    = "▀▄█ "
	reasoningHeadingSuffix  = " • Reasoning"
	reasoningPickerHint     = "↑↓ choose · Enter save · Esc back"
)

// InitializeTerminal picks the requested model in the running session's native /model picker, as a user would, then confirms the footer.
func (p *Plugin) InitializeTerminal(ctx context.Context, cfg ports.LaunchConfig, terminal ports.AgentStartupTerminal) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	modelID, effort := strings.TrimSpace(cfg.Config.Model), strings.TrimSpace(cfg.Config.Effort)
	var model ports.AgentModelInfo
	if modelID != "" || effort != "" {
		var ok bool
		model, ok = startupModel(modelID)
		if !ok {
			return errors.Errorf("freebuff: cannot select unknown native model %q", modelID)
		}
		if effort != "" && !containsString(model.Efforts, effort) {
			return errors.Errorf("freebuff: model %q does not offer reasoning effort %q", modelID, effort)
		}
		if !p.ownsStartup(cfg) {
			return errors.New("freebuff: native model selection requires its active startup guard")
		}
	}
	readyCtx, cancelReady := context.WithTimeout(ctx, 60*time.Second)
	_, err := waitStartupOutput(readyCtx, terminal, p.ComposerIsEmpty)
	cancelReady()
	if err != nil {
		return errors.Errorf("freebuff: wait for an empty native composer: %w", err)
	}
	if modelID == "" {
		return nil
	}
	selectionCtx, cancelSelection := context.WithTimeout(ctx, 15*time.Second)
	defer cancelSelection()
	output, err := openNativeModelPicker(selectionCtx, terminal)
	if err != nil {
		return err
	}
	if output, err = settleNativePicker(selectionCtx, terminal, output); err != nil {
		return err
	}
	nativeLabel, err := focusNativeModel(selectionCtx, terminal, output, model.Label)
	if err != nil {
		return errors.Errorf("freebuff: select model %q: %w", modelID, err)
	}
	effortLabel := ""
	if effort != "" {
		if effortLabel, err = selectNativeEffort(selectionCtx, terminal, nativeLabel, effort); err != nil {
			return err
		}
	}
	// Enter only selects the model.
	if err := terminal.SendInput(selectionCtx, "\r"); err != nil {
		return errors.Errorf("freebuff: select native model: %w", err)
	}
	if _, err := waitStartupOutput(selectionCtx, terminal, func(output string) bool {
		return p.ComposerIsEmpty(output) && nativeModelFooter(output, nativeLabel, effortLabel)
	}); err != nil {
		return errors.Errorf("freebuff: model %q selection was not confirmed: %w", nativeLabel, err)
	}
	return nil
}

// openNativeModelPicker separates typed-command acknowledgment from submission.
func openNativeModelPicker(ctx context.Context, terminal ports.AgentStartupTerminal) (string, error) {
	if err := terminal.SendInput(ctx, "/model"); err != nil {
		return "", errors.Errorf("freebuff: open model picker: %w", err)
	}
	output, err := waitStartupOutput(ctx, terminal, func(output string) bool {
		_, opened := focusedNativeModel(output)
		return opened || pendingModelCommand(output)
	})
	if err != nil {
		return "", errors.Errorf("freebuff: native model command was not rendered: %w", err)
	}
	if _, opened := focusedNativeModel(output); opened {
		return output, nil
	}
	if err := terminal.SendInput(ctx, "\r"); err != nil {
		return "", errors.Errorf("freebuff: open model picker: %w", err)
	}
	var pendingSince time.Time
	retries := 0
	for {
		if err := ctx.Err(); err != nil {
			return "", errors.Errorf("freebuff: native model picker was not confirmed: %w", err)
		}
		output, err = terminal.Output(ctx)
		if err != nil {
			return "", errors.Errorf("freebuff: read native model command: %w", err)
		}
		if _, opened := focusedNativeModel(output); opened {
			return output, nil
		}
		if pendingModelCommand(output) {
			if pendingSince.IsZero() {
				pendingSince = time.Now()
			}
			if retries < 2 && time.Since(pendingSince) >= 750*time.Millisecond {
				if err := terminal.SendInput(ctx, "\r"); err != nil {
					return "", errors.Errorf("freebuff: submit pending native model command: %w", err)
				}
				retries++
				pendingSince = time.Time{}
			}
		} else {
			pendingSince = time.Time{}
		}
		if err := startupPause(ctx, 100*time.Millisecond); err != nil {
			return "", errors.Errorf("freebuff: native model picker was not confirmed: %w", err)
		}
	}
}

// nativePickerSettle is how long the picker must keep its focus: Freebuff opens on its built-in models and swaps in the account's list when its server answers.
var nativePickerSettle = 2 * time.Second

func settleNativePicker(ctx context.Context, terminal ports.AgentStartupTerminal, output string) (string, error) {
	focused, _ := focusedNativeRow(output)
	since := time.Now()
	output, err := waitStartupOutput(ctx, terminal, func(output string) bool {
		current, ok := focusedNativeRow(output)
		if !ok || current != focused {
			focused, since = current, time.Now()
			return false
		}
		return time.Since(since) >= nativePickerSettle
	})
	if err != nil {
		return "", errors.Errorf("freebuff: native model picker did not settle: %w", err)
	}
	return output, nil
}

// nativeModelNavigationSteps bounds picker navigation.
const nativeModelNavigationSteps = 24

// nativeModelMoveSettle is how long a focus move may take to render before the picker is treated as being at its first or last row.
var nativeModelMoveSettle = 1500 * time.Millisecond

// focusNativeModel moves the open picker's focus to the row whose label is compatible with want.
func focusNativeModel(ctx context.Context, terminal ports.AgentStartupTerminal, output, want string) (string, error) {
	focused, ok := focusedNativeRow(output)
	if !ok {
		return "", errors.New("native model picker changed while selecting a model")
	}
	seen := map[string]bool{}
	var offered []string
	for _, key := range []string{"\x1b[B", "\x1b[A"} {
		for steps := 0; steps < nativeModelNavigationSteps; steps++ {
			toggle := modelPickerToggleRow.MatchString(focused)
			if !toggle && compatibleNativeModelLabel(want, focused) {
				return focused, nil
			}
			if !toggle && !containsString(offered, focused) {
				offered = append(offered, focused)
			}
			seen[focused] = true
			input := key
			if toggle && strings.HasPrefix(focused, modelPickerExpandPrefix) {
				input = "\r"
				seen = map[string]bool{}
			}
			if err := terminal.SendInput(ctx, input); err != nil {
				return "", errors.Errorf("navigate native model picker: %w", err)
			}
			moveCtx, cancel := context.WithTimeout(ctx, nativeModelMoveSettle)
			next, err := waitStartupOutput(moveCtx, terminal, func(output string) bool {
				label, ok := focusedNativeRow(output)
				return ok && label != focused
			})
			cancel()
			if err != nil {
				if ctx.Err() != nil || !errors.Is(err, context.DeadlineExceeded) {
					return "", errors.Errorf("native model navigation was not confirmed: %w", err)
				}
				// The focus did not move.
				latest, err := terminal.Output(ctx)
				if err != nil {
					return "", errors.Errorf("read native model picker: %w", err)
				}
				if label, ok := focusedNativeRow(latest); !ok || label != focused {
					return "", errors.New("native model picker changed while selecting a model")
				}
				break // first or last row: try the other direction
			}
			focused, _ = focusedNativeRow(next)
			if seen[focused] && key == "\x1b[B" {
				break
			}
		}
	}
	if compatibleNativeModelLabel(want, focused) {
		return focused, nil
	}
	return "", errors.Errorf("Freebuff does not offer %q to this account right now; it offers %s", want, strings.Join(offered, ", "))
}

func pendingModelCommand(output string) bool {
	composer, ok := currentComposer(output)
	if !ok || composer.placeholder != "" {
		return false
	}
	rows := strings.Split(strings.TrimSpace(composer.content), "\n")
	if len(rows) == 0 || strings.TrimSpace(rows[len(rows)-1]) != "/model" {
		return false
	}
	if len(rows) == 1 {
		return true
	}
	// Freebuff draws these slash suggestions above the draft, separated by a blank row.
	if strings.TrimSpace(rows[len(rows)-2]) != "" {
		return false
	}
	menu := strings.Join(strings.Fields(strings.Join(rows[:len(rows)-2], " ")), " ")
	return menu == "/model Choose the model for your next message" ||
		menu == "/model Choose the model for your next message /reasoning Choose reasoning effort for your next message model"
}

// The online picker may append a release date to the same compiled model's name.
func compatibleNativeModelLabel(compiled, native string) bool {
	if native == compiled {
		return true
	}
	return regexp.MustCompile("^" + regexp.QuoteMeta(compiled) + ` (?:0?[1-9]|1[0-2])/(?:0?[1-9]|[12][0-9]|3[01])$`).MatchString(native)
}

func startupModel(id string) (ports.AgentModelInfo, bool) {
	for _, model := range modelcatalog.Base(adapterID).Models {
		if model.ID == id {
			return model, true
		}
	}
	return ports.AgentModelInfo{}, false
}

func selectNativeEffort(ctx context.Context, terminal ports.AgentStartupTerminal, model, effort string) (string, error) {
	if err := terminal.SendInput(ctx, "\t"); err != nil {
		return "", errors.Errorf("freebuff: open reasoning picker: %w", err)
	}
	output, err := waitStartupOutput(ctx, terminal, func(output string) bool {
		_, _, ok := focusedNativeEffort(output, model)
		return ok
	})
	if err != nil {
		return "", errors.Errorf("freebuff: native reasoning picker was not confirmed: %w", err)
	}
	focused, label, ok := focusedNativeEffort(output, model)
	if !ok {
		return "", errors.New("freebuff: native reasoning picker changed while selecting effort")
	}
	seen := map[string]bool{}
	for _, key := range []string{"\x1b[B", "\x1b[A"} {
		for steps := 0; steps < 8 && focused != effort; steps++ {
			seen[focused] = true
			if err := terminal.SendInput(ctx, key); err != nil {
				return "", errors.Errorf("freebuff: navigate reasoning picker: %w", err)
			}
			moveCtx, cancel := context.WithTimeout(ctx, nativeModelMoveSettle)
			next, err := waitStartupOutput(moveCtx, terminal, func(output string) bool {
				next, _, ok := focusedNativeEffort(output, model)
				return ok && next != focused
			})
			cancel()
			if err != nil {
				if ctx.Err() != nil || !errors.Is(err, context.DeadlineExceeded) {
					return "", errors.Errorf("freebuff: native reasoning navigation was not confirmed: %w", err)
				}
				latest, err := terminal.Output(ctx)
				if err != nil {
					return "", errors.Errorf("freebuff: read native reasoning picker: %w", err)
				}
				if current, _, ok := focusedNativeEffort(latest, model); !ok || current != focused {
					return "", errors.New("freebuff: native reasoning picker changed while selecting effort")
				}
				break
			}
			output = next
			focused, label, _ = focusedNativeEffort(output, model)
			if seen[focused] && key == "\x1b[B" {
				break
			}
		}
	}
	if focused != effort {
		return "", errors.Errorf("freebuff: native picker does not offer reasoning effort %q", effort)
	}
	if focused, _, ok := focusedNativeEffort(output, model); !ok || focused != effort {
		return "", errors.Errorf("freebuff: native picker did not reach reasoning effort %q", effort)
	}
	if err := terminal.SendInput(ctx, "\r"); err != nil {
		return "", errors.Errorf("freebuff: save native reasoning effort: %w", err)
	}
	if _, err := waitStartupOutput(ctx, terminal, func(output string) bool {
		return returnedToModelList(output, model)
	}); err != nil {
		return "", errors.Errorf("freebuff: reasoning picker did not return to model selection: %w", err)
	}
	return label, nil
}

// focusedNativeRow reports the focused model, or the expand/collapse row when that has the focus.
func focusedNativeRow(output string) (string, bool) {
	if model, ok := focusedNativeModel(output); ok {
		return model, true
	}
	lines, raw, ok := nativePickerBody(output)
	if !ok {
		return "", false
	}
	for i, line := range lines {
		line = strings.Trim(line, modelPickerScrollbar)
		if strings.HasPrefix(line, "│ ›") {
			return "", false
		}
		if modelPickerToggleRow.MatchString(line) && terminalui.LastPromptHasBoldMarker(raw[i], line) {
			return line, true
		}
	}
	return "", false
}

// returnedToModelList accepts a list whose focused row is scrolled out of view, as Freebuff leaves it after saving a reasoning level. The footer confirms the selection afterwards.
func returnedToModelList(output, model string) bool {
	if focused, ok := focusedNativeRow(output); ok {
		return focused == model
	}
	lines, _, ok := nativePickerBody(output)
	if !ok {
		return false
	}
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "│ ›") || line == reasoningPickerHint {
			return false
		}
	}
	return true
}

func focusedNativeModel(output string) (string, bool) {
	lines, raw, ok := nativePickerBody(output)
	if !ok {
		return "", false
	}
	focused := ""
	for i := 0; i < len(lines); i++ {
		line := strings.Trim(lines[i], modelPickerScrollbar)
		if strings.Contains(line, reasoningPickerHint) {
			return "", false
		}
		if !strings.HasPrefix(line, "│") || !strings.HasSuffix(line, "│") {
			continue
		}
		inside := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(line, "│"), "│"))
		if !strings.HasPrefix(inside, "› ") {
			continue
		}
		name := strings.TrimSpace(strings.TrimPrefix(inside, "› "))
		for _, separator := range []string{" • ", " · ", "  "} {
			name, _, _ = strings.Cut(name, separator)
		}
		marker := strings.Index(raw[i], "›")
		if name == "" || marker < 0 || !terminalui.LastPromptHasBoldMarker(raw[i][marker+len("›"):], name) || focused != "" {
			return "", false
		}
		focused = name
	}
	return focused, focused != ""
}

func focusedNativeEffort(output, model string) (effort, label string, ok bool) {
	lines, _, ok := nativePickerBody(output)
	if !ok {
		return "", "", false
	}
	heading, hint := -1, -1
	for i, line := range lines {
		switch strings.TrimSpace(line) {
		case model + reasoningHeadingSuffix:
			heading = i
		case reasoningPickerHint:
			hint = i
		}
	}
	if heading < 0 || hint != heading+1 {
		return "", "", false
	}
	var rows []string
	for _, line := range lines[hint+1:] {
		row := strings.Trim(strings.Trim(strings.TrimSpace(line), "│"), modelPickerScrollbar)
		row = strings.TrimSpace(strings.TrimSuffix(row, " (default)"))
		focused := strings.HasPrefix(row, "› ")
		row = strings.TrimPrefix(row, "› ")
		rows = append(rows, row)
		if !focused {
			continue
		}
		if label != "" {
			return "", "", false
		}
		label = row
	}
	effort = nativeEffort(label, containsString(rows, "Instant"))
	return effort, label, effort != ""
}

// nativeEffort reads Freebuff's name for a reasoning level: "Balanced" is medium, except on the ladder that starts at "Instant", where it is low.
func nativeEffort(label string, instantLadder bool) string {
	switch name := strings.ToLower(label); name {
	case "low", "medium", "high", "xhigh", "max":
		return name
	case "extra high":
		return "xhigh"
	case "instant", "minimal":
		return "minimal"
	case "balanced":
		if instantLadder {
			return "low"
		}
		return "medium"
	}
	return ""
}

// Native controls replace the input dock and retain its model/history footer.
func nativePickerBody(output string) ([]string, []string, bool) {
	if _, ok := currentComposer(output); ok {
		return nil, nil, false
	}
	lines := terminalui.PlainTerminalLines(output)
	raw := strings.Split(strings.ReplaceAll(output, "\r", "\n"), "\n")
	if len(lines) != len(raw) {
		return nil, nil, false
	}
	last := len(lines) - 1
	for last >= 0 && strings.TrimSpace(lines[last]) == "" {
		last--
	}
	if last < 2 || strings.TrimSpace(lines[last]) != "← for history · ? for help" {
		return nil, nil, false
	}
	heading := -2
	for i := last - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if strings.HasPrefix(line, "❯") || composerBorderWidth(line, '╰', '╯') != 0 {
			return nil, nil, false
		}
		if modelPickerHeadingRow.MatchString(line) {
			heading = i
			break
		}
		// The reasoning list replaces the model heading with its own.
		if strings.HasSuffix(line, reasoningHeadingSuffix) && strings.TrimSpace(lines[i+1]) == reasoningPickerHint {
			heading = i - 1
			break
		}
	}
	if heading < -1 || !strings.Contains(strings.Join(lines[heading+1:last], " "), " · /model to change · Chat: ") {
		return nil, nil, false
	}
	return lines[heading+1 : last], raw[heading+1 : last], true
}

func nativeModelFooter(output, model, effort string) bool {
	lines := terminalui.PlainTerminalLines(output)
	last := len(lines) - 1
	for last >= 0 && strings.TrimSpace(lines[last]) == "" {
		last--
	}
	if last < 2 || strings.TrimSpace(lines[last]) != "← for history · ? for help" {
		return false
	}
	for i := last - 1; i >= 0 && i >= last-12; i-- {
		if composerBorderWidth(lines[i], '╰', '╯') == 0 && !strings.HasPrefix(strings.TrimSpace(lines[i]), "❯") {
			continue
		}
		rows := make([]string, 0, last-i-1)
		for _, line := range lines[i+1 : last] {
			rows = append(rows, strings.TrimSpace(line))
		}
		footer := strings.Join(rows, " ")
		if !strings.Contains(footer, " · /model to change · Chat: ") {
			return false
		}
		selection, _, ok := strings.Cut(footer, " · ")
		if !ok {
			return false
		}
		name, shownEffort, _ := strings.Cut(selection, " • ")
		return (compatibleNativeModelLabel(model, name) || compatibleNativeModelLabel(name, model)) &&
			(effort == "" || shownEffort == effort)
	}
	return false
}

func waitStartupOutput(ctx context.Context, terminal ports.AgentStartupTerminal, matches func(string) bool) (string, error) {
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		output, err := terminal.Output(ctx)
		if err != nil {
			return "", err
		}
		if matches(output) {
			return output, nil
		}
		if err := startupPause(ctx, 100*time.Millisecond); err != nil {
			return "", err
		}
	}
}

func startupPause(ctx context.Context, duration time.Duration) error {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func containsString(values []string, wanted string) bool {
	for _, value := range values {
		if value == wanted {
			return true
		}
	}
	return false
}
