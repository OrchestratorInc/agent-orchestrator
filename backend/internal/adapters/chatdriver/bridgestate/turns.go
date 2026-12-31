package bridgestate

import (
	"slices"
	"strings"
)

type transcriptTurn struct {
	user    TranscriptRow
	text    string
	replies []TranscriptRow
}

// appendLaterTurns keeps the saved rows, because Chat also saves text the provider never logs, such as a question.
func appendLaterTurns(saved, logged []TranscriptRow) []TranscriptRow {
	savedTurns, loggedTurns := splitTurns(saved), splitTurns(logged)
	last := lastSharedTurn(savedTurns, loggedTurns)
	merged := slices.Clone(saved)
	if last.logged > 0 {
		merged = append(merged, unsavedReplies(savedTurns[last.saved], loggedTurns[last.logged-1])...)
	}
	for _, turn := range loggedTurns[last.logged:] {
		if turn.user.Role != "" {
			merged = append(merged, turn.user)
		}
		merged = append(merged, turn.replies...)
	}
	return merged
}

func splitTurns(rows []TranscriptRow) []transcriptTurn {
	var turns []transcriptTurn
	for _, row := range rows {
		if row.Role == "user" {
			turns = append(turns, transcriptTurn{user: row, text: comparableText(row.Text)})
			continue
		}
		if len(turns) == 0 {
			turns = append(turns, transcriptTurn{})
		}
		last := &turns[len(turns)-1]
		last.replies = append(last.replies, row)
	}
	return turns
}

func comparableText(text string) string {
	return strings.TrimSpace(strings.ReplaceAll(text, "\r\n", "\n"))
}

// sharedTurns describes the best in-order pairing so far; logged counts the logged turns up to its last pair.
type sharedTurns struct {
	pairs, exact  int
	saved, logged int
}

func (s sharedTurns) betterThan(other sharedTurns) bool {
	if s.pairs != other.pairs {
		return s.pairs > other.pairs
	}
	if s.exact != other.exact {
		return s.exact > other.exact
	}
	return s.logged < other.logged
}

// lastSharedTurn pairs the most turns in order. Ties end as early as possible, so a repeated prompt counts as new.
func lastSharedTurn(saved, logged []transcriptTurn) sharedTurns {
	best := make([]sharedTurns, len(logged)+1)
	for i, savedTurn := range saved {
		previous := best[0]
		for j, loggedTurn := range logged {
			above := best[j+1]
			if best[j].betterThan(above) {
				best[j+1] = best[j]
			}
			if sameUserTurn(savedTurn, loggedTurn) {
				paired := sharedTurns{pairs: previous.pairs + 1, exact: previous.exact, saved: i, logged: j + 1}
				if len(unsavedReplies(savedTurn, loggedTurn)) == 0 {
					paired.exact++
				}
				if paired.betterThan(best[j+1]) {
					best[j+1] = paired
				}
			}
			previous = above
		}
	}
	return best[len(logged)]
}

func sameUserTurn(a, b transcriptTurn) bool {
	if a.user.ID != "" && b.user.ID != "" {
		return a.user.ID == b.user.ID
	}
	return a.user.Role == b.user.Role && a.text == b.text
}

// unsavedReplies returns the logged replies the saved turn lacks. Chat saves a turn's replies as one text.
func unsavedReplies(saved, logged transcriptTurn) []TranscriptRow {
	left := make([]string, len(saved.replies))
	for i, row := range saved.replies {
		left[i] = comparableText(row.Text)
	}
	var unsaved []TranscriptRow
	for _, reply := range logged.replies {
		text := comparableText(reply.Text)
		found := false
		for i, row := range saved.replies {
			if row.ID != "" && reply.ID != "" {
				found = row.ID == reply.ID
			} else if rest, ok := strings.CutPrefix(left[i], text); ok && left[i] != "" && (rest == "" || strings.HasPrefix(rest, "\n")) {
				left[i], found = strings.TrimSpace(rest), true
			}
			if found {
				break
			}
		}
		if !found {
			unsaved = append(unsaved, reply)
		}
	}
	return unsaved
}
