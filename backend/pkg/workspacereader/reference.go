// Package workspacereader reads Git comparisons and matches captured code against host-provided revisions.
package workspacereader

import (
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

// Reference is captured code supplied by a host.
type Reference = ports.ChatFileReference

// ReferenceLine retains a captured row and its coordinates.
type ReferenceLine = ports.ChatFileReferenceLine

// ReferenceSource identifies a comparison without authorizing reads.
type ReferenceSource = ports.ChatFileReferenceSource

// Side identifies a comparison revision.
type Side string

const (
	// Before is the comparison's original revision.
	Before Side = "before"
	// After is the comparison's resulting revision.
	After Side = "after"
)

// Revision is bounded content read and authorized by the host.
type Revision struct {
	Exists    bool
	Content   string
	Binary    bool
	Truncated bool
}

// Resolution describes a match without rewriting captured code.
type Resolution struct {
	State         string `json:"state" enum:"unchanged,changed,unavailable,moved"`
	Reason        string `json:"reason,omitempty"`
	Path          string `json:"path,omitempty"`
	Line          int    `json:"line,omitempty"`
	EndLine       int    `json:"endLine,omitempty"`
	Side          string `json:"side,omitempty"`
	OldLineOffset int    `json:"oldLineOffset,omitempty"`
	NewLineOffset int    `json:"newLineOffset,omitempty"`
}

// IsFileViewCapture identifies a capture from a file rather than a diff.
func IsFileViewCapture(ref Reference) bool {
	if ref.Side == "file" {
		return true
	}
	for _, row := range ref.Lines {
		if row.Side != "file" {
			return false
		}
	}
	return len(ref.Lines) > 0
}

// ResolveCapturedFileRows matches a validated capture against host-provided revisions.
func ResolveCapturedFileRows(ref Reference, read func(Side) (Revision, error)) Resolution {
	if ref.Truncated {
		return Resolution{State: "unavailable", Reason: "truncated"}
	}
	// Earlier snapshots did not distinguish a unified context row from a split
	// old-side context row. Keep their captured preview when that distinction matters.
	if ref.Side == "old" && ref.EndSide == "" {
		for _, row := range ref.Lines {
			if row.Kind == "context" && row.Side == "" && row.OldNo != nil && row.NewNo != nil && *row.OldNo != *row.NewNo {
				return Resolution{State: "unavailable", Reason: "incomplete_source"}
			}
		}
	}
	type rowAt struct {
		number int
		text   string
	}
	groups := map[Side][]rowAt{}
	for _, row := range ref.Lines {
		side, number := After, row.NewNo
		if row.Side == "old" || (row.Side != "new" && (row.Kind == "del" || (ref.Side == "old" && row.Kind != "add"))) {
			side, number = Before, row.OldNo
		}
		if number == nil {
			return Resolution{State: "changed"}
		}
		groups[side] = append(groups[side], rowAt{*number, row.Text})
	}
	offsets := map[Side]int{}
	for _, side := range []Side{Before, After} {
		rows := groups[side]
		if len(rows) == 0 {
			continue
		}
		revision, err := read(side)
		if err != nil || !revision.Exists || revision.Binary || revision.Truncated {
			return Resolution{State: "unavailable"}
		}
		lines := strings.Split(strings.ReplaceAll(revision.Content, "\r\n", "\n"), "\n")
		matches := func(offset int) bool {
			for _, row := range rows {
				n := row.number + offset
				if n < 1 || n > len(lines) || lines[n-1] != row.text {
					return false
				}
			}
			return true
		}
		if matches(0) {
			continue
		}
		// Anchor at the rarest captured row, avoiding repeated scans of common blank lines.
		occurrences := map[string][]int{}
		for _, row := range rows {
			occurrences[row.text] = nil
		}
		for i, line := range lines {
			if _, ok := occurrences[line]; ok {
				occurrences[line] = append(occurrences[line], i+1)
			}
		}
		anchor := rows[0]
		for _, row := range rows {
			if len(occurrences[row.text]) < len(occurrences[anchor.text]) {
				anchor = row
			}
		}
		count, offset := 0, 0
		for _, position := range occurrences[anchor.text] {
			candidate := position - anchor.number
			if matches(candidate) {
				count++
				offset = candidate
				if count > 1 {
					return Resolution{State: "changed", Reason: "ambiguous"}
				}
			}
		}
		if count != 1 {
			return Resolution{State: "changed"}
		}
		offsets[side] = offset
	}
	state := "unchanged"
	if offsets[Before] != 0 || offsets[After] != 0 {
		state = "moved"
	}
	first, last := ref.Lines[0], ref.Lines[len(ref.Lines)-1]
	firstSide, lastSide := After, After
	if first.Side == "old" || (first.Side != "new" && (first.Kind == "del" || (ref.Side == "old" && first.Kind != "add"))) {
		firstSide = Before
	}
	if last.Side == "old" || (last.Side != "new" && (last.Kind == "del" || (ref.Side == "old" && last.Kind != "add"))) {
		lastSide = Before
	}
	return Resolution{State: state, Path: ref.Path, Line: ref.Line + offsets[firstSide], EndLine: ref.EndLine + offsets[lastSide], Side: ref.Side, OldLineOffset: offsets[Before], NewLineOffset: offsets[After]}
}
