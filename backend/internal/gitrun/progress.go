package gitrun

import (
	"bytes"
	"regexp"
	"strconv"
	"strings"
)

// Phase names the step a git transfer is in.
type Phase string

// The steps git reports, in the order it reaches them.
const (
	PhaseEnumeratingObjects Phase = "enumerating_objects"
	PhaseCountingObjects    Phase = "counting_objects"
	PhaseCompressingObjects Phase = "compressing_objects"
	PhaseReceivingObjects   Phase = "receiving_objects"
	PhaseWritingObjects     Phase = "writing_objects"
	PhaseResolvingDeltas    Phase = "resolving_deltas"
	PhaseUpdatingFiles      Phase = "updating_files"
	PhaseFilteringContent   Phase = "filtering_content"
)

// Progress is the step a transfer has reached, and how far it is when git says.
type Progress struct {
	Phase   Phase
	Percent *int
	// Bytes is what has moved so far, with Command.Sizes.
	Bytes int64
}

// settled reports that the data has arrived, so git may work in silence.
func (p Progress) settled() bool {
	switch p.Phase {
	case PhaseEnumeratingObjects, PhaseCountingObjects, PhaseCompressingObjects:
		return false
	case PhaseResolvingDeltas, PhaseUpdatingFiles:
		return true
	}
	return p.Percent != nil && *p.Percent == 100
}

// phaseTitles maps git's progress titles (LC_ALL=C) to their phases.
var phaseTitles = map[string]Phase{
	"Enumerating objects": PhaseEnumeratingObjects,
	"Counting objects":    PhaseCountingObjects,
	"Compressing objects": PhaseCompressingObjects,
	"Receiving objects":   PhaseReceivingObjects,
	"Unpacking objects":   PhaseReceivingObjects,
	"Writing objects":     PhaseWritingObjects,
	"Resolving deltas":    PhaseResolvingDeltas,
	"Updating files":      PhaseUpdatingFiles,
	"Checking out files":  PhaseUpdatingFiles,
	"Filtering content":   PhaseFilteringContent,
}

const (
	maxStderrLine = 4 * 1024
	keptStderr    = 32 * 1024
)

// progressWriter reports git's progress lines and keeps the last of the others, which say why it failed.
type progressWriter struct {
	kept    []byte
	pending []byte
	last    Progress
	sizes   bool
	report  func(Progress)
}

func (w *progressWriter) Write(p []byte) (int, error) {
	n := len(p)
	for len(p) > 0 {
		end := bytes.IndexAny(p, "\r\n")
		if end < 0 {
			w.appendPending(p)
			break
		}
		w.appendPending(p[:end])
		w.line(w.pending)
		w.pending = w.pending[:0]
		p = p[end+1:]
	}
	return n, nil
}

func (w *progressWriter) appendPending(p []byte) {
	if room := maxStderrLine - len(w.pending); room > 0 {
		w.pending = append(w.pending, p[:min(len(p), room)]...)
	}
}

func (w *progressWriter) line(line []byte) {
	if len(line) == 0 {
		return
	}
	if progress, ok := parseProgress(line); ok {
		if !w.sizes {
			progress.Bytes = 0
		}
		if progress.Phase != w.last.Phase || !samePercent(progress.Percent, w.last.Percent) || progress.Bytes != w.last.Bytes {
			w.last = progress
			if w.report != nil {
				w.report(progress)
			}
		}
		return
	}
	w.kept = append(append(w.kept, line...), '\n')
	w.kept = w.kept[max(0, len(w.kept)-keptStderr):]
}

func (w *progressWriter) String() string { return string(w.kept) + string(w.pending) }

// parseProgress reads a line like "Receiving objects:  45% (1234/2700), 12.30 MiB | …".
func parseProgress(line []byte) (Progress, bool) {
	title, rest, found := strings.Cut(strings.TrimPrefix(string(line), "remote: "), ":")
	if !found {
		return Progress{}, false
	}
	phase, ok := phaseTitles[title]
	if !ok {
		return Progress{}, false
	}
	value, _, hasPercent := strings.Cut(rest, "%")
	if !hasPercent {
		return Progress{Phase: phase}, true
	}
	percent, err := strconv.Atoi(strings.TrimSpace(value))
	if err != nil || percent < 0 || percent > 100 {
		return Progress{Phase: phase}, true
	}
	return Progress{Phase: phase, Percent: &percent, Bytes: parseSize(rest)}, true
}

var (
	movedSize = regexp.MustCompile(`\), ([0-9.]+) (bytes|KiB|MiB|GiB)`)
	sizeUnits = map[string]float64{"bytes": 1, "KiB": 1 << 10, "MiB": 1 << 20, "GiB": 1 << 30}
)

func parseSize(text string) int64 {
	match := movedSize.FindStringSubmatch(text)
	if match == nil {
		return 0
	}
	value, _ := strconv.ParseFloat(match[1], 64)
	return int64(value * sizeUnits[match[2]])
}

func samePercent(a, b *int) bool {
	return (a == nil) == (b == nil) && (a == nil || *a == *b)
}
