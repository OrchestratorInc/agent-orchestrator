package terminalui

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

// PromptDraft returns the text typed after marker in the last composer of output, or "" when there is none. With
// bordered, the composer is what sits between the last pair of equal rules, whose width also tells a wrapped row
// from a new line.
func PromptDraft(output, marker string, bordered bool) string {
	lines := styledTerminalLines(output)
	top, bottom, width := 0, len(lines), 0
	if bordered {
		if bottom, width = lastRule(lines, len(lines)); width == 0 {
			return ""
		}
		upper, upperWidth := lastRule(lines, bottom)
		if upperWidth != width {
			return ""
		}
		top = upper + 1
	}
	for top < bottom && !strings.HasPrefix(styledString(trimLeftStyledSpace(lines[top])), marker) {
		top++
	}
	if top >= bottom {
		return ""
	}
	indent := 0
	for unicode.IsSpace(lines[top][indent].value) {
		indent++
	}
	indent += len([]rune(marker)) + 1
	// A composer keeps two columns free on its right.
	limit := width - 2
	var text strings.Builder
	previous := ""
	for i, line := range lines[top:bottom] {
		typed := ""
		if len(line) > indent {
			typed = typedText(line[indent:])
		}
		word, _, _ := strings.Cut(typed, " ")
		end, next := indent+utf8.RuneCountInString(previous), utf8.RuneCountInString(word)
		cut := utf8.RuneCountInString(previous[strings.LastIndex(previous, " ")+1:])
		switch {
		case i == 0:
		case word == "" || width == 0 || end+1+next <= limit:
			text.WriteByte('\n')
		case end < limit || indent+cut+next <= limit:
			text.WriteByte(' ')
		}
		text.WriteString(typed)
		previous = typed
	}
	return strings.TrimSpace(text.String())
}

func typedText(line []styledRune) string {
	var typed strings.Builder
	for _, r := range line {
		switch {
		case unicode.IsSpace(r.value):
			typed.WriteByte(' ')
		case !r.placeholder():
			typed.WriteRune(r.value)
		}
	}
	return strings.TrimRight(typed.String(), " ")
}

func lastRule(lines [][]styledRune, before int) (index, width int) {
	for i := before - 1; i >= 0; i-- {
		if width := horizontalRuleWidth(lines[i]); width > 0 {
			return i, width
		}
	}
	return -1, 0
}
