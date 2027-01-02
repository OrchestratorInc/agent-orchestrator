package conpty

import (
	"io"
	"strings"

	uv "github.com/charmbracelet/ultraviolet"
	"github.com/charmbracelet/x/ansi"
	vt "github.com/unixshells/vt-go"
)

// renderedSurface applies the ConPTY VT output stream to a cell grid. Unlike
// Ring, it represents only the current viewport, so overwritten transcript
// text cannot be mistaken for live provider chrome during a destructive
// interface handoff.
type renderedSurface struct {
	emulator *vt.SafeEmulator
	titles   oscTitleFilter
}

func newRenderedSurface(cols, rows int) *renderedSurface {
	emulator := vt.NewSafeEmulator(cols, rows)
	keepInsideGrid(emulator.Emulator)
	// The emulator answers terminal capability and status queries through its
	// input pipe. This surface is a passive capture-only observer, so nobody
	// consumes those replies unless we drain them here. Leaving the pipe unread
	// makes Emulator.Write block on the first query (for example DA1), which in
	// turn stalls the real PTY output pump and leaves the attached xterm blank.
	go func() { _, _ = io.Copy(io.Discard, emulator) }()
	emulator.RegisterCsiHandler('r', clampMargin(emulator.Emulator.Height))
	emulator.RegisterCsiHandler('s', clampMargin(emulator.Emulator.Width))
	return &renderedSurface{emulator: emulator}
}

// clampMargin limits a scroll margin's end to the grid, then lets the emulator's
// own handler run. The emulator stores the margin as given and panics past it.
func clampMargin(limit func() int) vt.CsiHandler {
	return func(params ansi.Params) bool {
		if end, _, ok := params.Param(1, 0); ok && end > limit() {
			params[1] = ansi.Param(limit())
		}
		return false
	}
}

func (s *renderedSurface) Write(p []byte) {
	_, _ = s.emulator.Write(s.titles.filter(p))
}

func (s *renderedSurface) Resize(cols, rows int) {
	s.emulator.Resize(cols, rows)
}

// keepInsideGrid limits a repeat count to the cells on screen, and moves a cursor
// that was saved in a larger window back inside. The emulator does neither.
func keepInsideGrid(emulator *vt.Emulator) {
	emulator.RegisterCsiHandler('b', func(params ansi.Params) bool {
		cells := emulator.Width() * emulator.Height()
		if count, _, ok := params.Param(0, 1); ok && count > cells {
			params[0] = ansi.Param(cells)
		}
		return false
	})
	moveInside := func() {
		width, height := emulator.Width(), emulator.Height()
		if cursor := emulator.CursorPosition(); cursor.X >= width || cursor.Y >= height {
			emulator.Resize(width, height)
		}
	}
	emulator.SetCallbacks(vt.Callbacks{
		AltScreen:      func(bool) { moveInside() },
		CursorPosition: func(uv.Position, uv.Position) { moveInside() },
	})
}

func (s *renderedSurface) Tail(lines int) string {
	if lines <= 0 {
		return ""
	}
	rendered := strings.TrimRight(s.emulator.Render(), "\n")
	if rendered == "" {
		return ""
	}
	rows := strings.Split(rendered, "\n")
	if len(rows) > lines {
		rows = rows[len(rows)-lines:]
	}
	return strings.Join(rows, "\n")
}
