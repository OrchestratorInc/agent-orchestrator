package computeruse

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Local instant command grammar (inspired by Freefall's instant.py, MIT).
// Unambiguous single commands run locally without a vision model call; any
// multi-step or task-like phrase returns false and routes to the model.

const (
	shortcutRepeatWindow = 15 * time.Second
	shortcutNotchPX      = 120
	shortcutDefaultNotch = 3
	shortcutMaxNotches   = 30
	shortcutPageFraction = 0.85
	shortcutMaxPages     = 10
)

type ScrollMemory struct {
	At time.Time
	DX int
	DY int
}

var (
	shortcutPoliteRe  = regexp.MustCompile(`(?i)^(?:please\s+|can you\s+|could you\s+)+`)
	shortcutTaskyRe   = regexp.MustCompile(`(?i)\b(and|then|in|into|on|onto|to|with|for|from|at|about|after|before|until|so|that|which|if)\b|[,;:!?]`)
	shortcutArticleRe = regexp.MustCompile(`(?i)^(a|an|the|my|some|this|that|new)\b`)
	shortcutScrollRe  = regexp.MustCompile(`(?i)^scroll\s+(up|down)(?:\s+(?:by\s+)?(\d{1,3})(?:\s+(?:times|notches|steps|lines))?|\s+(a\s+(?:little\s+)?bit|a\s+little|a\s+lot|more))?$`)
	shortcutPageRe    = regexp.MustCompile(`(?i)^(?:scroll|go|move)\s+(up|down)\s+(?:by\s+)?(?:(half)\s+(?:a\s+|of\s+a\s+)?|(a|one|two|three|four|five|\d{1,2})\s+(?:full\s+|whole\s+|entire\s+)?)(?:page|screen)s?$`)
	shortcutPageKeyRe = regexp.MustCompile(`(?i)^page\s+(up|down)$`)
	shortcutAnotherRe = regexp.MustCompile(`(?i)^(?:another|one\s+more|next)\s+(?:full\s+)?(?:page|screen)$|^another(?:\s+one)?$`)
	shortcutTabRe     = regexp.MustCompile(`(?i)^(?:(?:go|switch)\s+to\s+)?(?:the\s+)?(next|previous|prev)\s+tab$`)
	shortcutZoomRe    = regexp.MustCompile(`(?i)^zoom\s+(in|out)$`)
	shortcutClickRe   = regexp.MustCompile(`(?i)^(double[\s-]?click|right[\s-]?click|click)(?:\s+(?:here|there|it|that))?$`)
	shortcutRepeatRe  = regexp.MustCompile(`(?i)^(?:(again|once\s+more|one\s+more\s+time|keep\s+going|keep\s+scrolling|scroll\s+more|more)|((?:a\s+)?(?:little|tiny|bit|wee)(?:\s+bit)?\s+more))$`)
	shortcutWordNums  = map[string]int{"a": 1, "one": 1, "1": 1, "two": 2, "three": 3, "four": 4, "five": 5}
)

func MatchLocalShortcut(goal string, geom WindowGeometry, pointer *[2]int, lastScroll *ScrollMemory, now time.Time, platform string) (Command, bool) {
	cleaned := cleanShortcutInput(goal)
	if cleaned == "" {
		return Command{}, false
	}
	low := strings.ToLower(cleaned)
	verb, rest, _ := strings.Cut(cleaned, " ")
	verb = strings.ToLower(verb)
	rest = strings.TrimSpace(rest)

	cx, cy := shortcutAnchor(geom, pointer)

	if verb == "type" && rest != "" {
		var body string
		if uq, ok := stripMatchingQuotes(rest); ok {
			body = uq
		} else {
			if shortcutArticleRe.MatchString(rest) || shortcutTaskyRe.MatchString(rest) {
				return Command{}, false
			}
			body = rest
		}
		if body == "" || len(body) > maxTypeChars || strings.Contains(body, "\n") {
			return Command{}, false
		}
		return Command{Action: "type", Text: body, Source: "local_shortcut"}, true
	}

	if verb == "open" && rest != "" {
		name := regexp.MustCompile(`(?i)^(the|my)\s+`).ReplaceAllString(rest, "")
		name = regexp.MustCompile(`(?i)\s+(app|application|folder)$`).ReplaceAllString(name, "")
		name = strings.TrimSpace(name)
		if name == "" || len(strings.Fields(name)) > 4 || !safeAppPattern.MatchString(name) ||
			shortcutArticleRe.MatchString(name) || shortcutTaskyRe.MatchString(name) {
			return Command{}, false
		}
		switch strings.ToLower(name) {
		case "tab", "window", "it", "this", "that", "up", "a new tab", "new tab":
			return Command{}, false
		}
		return Command{Action: "open", App: name, Source: "local_shortcut"}, true
	}

	if m := shortcutScrollRe.FindStringSubmatch(low); m != nil {
		sign := 1
		if m[1] == "up" {
			sign = -1
		}
		notches := shortcutDefaultNotch
		if m[2] != "" {
			n, err := strconv.Atoi(m[2])
			if err != nil || n < 1 || n > shortcutMaxNotches {
				return Command{}, false
			}
			notches = n
		} else if m[3] != "" {
			switch {
			case strings.Contains(m[3], "lot"):
				notches = 8
			case m[3] == "more":
				notches = shortcutDefaultNotch
			default:
				notches = 1
			}
		}
		return scrollShortcutCommand(cx, cy, 0, sign*notches*shortcutNotchPX), true
	}

	if m := shortcutPageRe.FindStringSubmatch(low); m != nil {
		sign := 1.0
		if m[1] == "up" {
			sign = -1.0
		}
		pages := 1.0
		if m[2] != "" {
			pages = 0.5
		} else if n, ok := shortcutWordNums[m[3]]; ok {
			pages = float64(n)
		} else if n, err := strconv.Atoi(m[3]); err == nil && n >= 1 && n <= shortcutMaxPages {
			pages = float64(n)
		} else {
			return Command{}, false
		}
		dy := pageScrollDelta(geom.Height, sign*pages)
		return scrollShortcutCommand(cx, cy, 0, dy), true
	}

	if m := shortcutPageKeyRe.FindStringSubmatch(low); m != nil {
		sign := 1.0
		if m[1] == "up" {
			sign = -1.0
		}
		return scrollShortcutCommand(cx, cy, 0, pageScrollDelta(geom.Height, sign)), true
	}

	if shortcutAnotherRe.MatchString(low) {
		if lastScroll != nil && now.Sub(lastScroll.At) <= shortcutRepeatWindow && (lastScroll.DX != 0 || lastScroll.DY != 0) {
			return scrollShortcutCommand(cx, cy, lastScroll.DX, lastScroll.DY), true
		}
		if strings.HasPrefix(low, "another") && !strings.Contains(low, "page") && !strings.Contains(low, "screen") {
			return Command{}, false
		}
		return scrollShortcutCommand(cx, cy, 0, pageScrollDelta(geom.Height, 1.0)), true
	}

	if m := shortcutTabRe.FindStringSubmatch(low); m != nil {
		keys := []string{"control", "tab"}
		if m[1] != "next" {
			keys = []string{"control", "shift", "tab"}
		}
		return Command{Action: "press", Keys: keys, Source: "local_shortcut"}, true
	}

	if m := shortcutZoomRe.FindStringSubmatch(low); m != nil {
		mod := "control"
		if platform == "darwin" || platform == "macos" {
			mod = "cmd"
		}
		key := "="
		if m[1] == "out" {
			key = "-"
		}
		return Command{Action: "press", Keys: []string{mod, key}, Source: "local_shortcut"}, true
	}

	if verb == "press" && rest != "" {
		chord := regexp.MustCompile(`(?i)^the\s+`).ReplaceAllString(rest, "")
		chord = regexp.MustCompile(`(?i)\s+(key|keys)$`).ReplaceAllString(chord, "")
		tokens := strings.FieldsFunc(strings.TrimSpace(chord), func(r rune) bool { return r == '+' || r == ' ' })
		if len(tokens) == 0 || len(tokens) > 5 {
			return Command{}, false
		}
		keys := make([]string, 0, len(tokens))
		for _, tok := range tokens {
			nk, ok := normalizeKeyToken(tok)
			if !ok {
				return Command{}, false
			}
			keys = append(keys, nk)
		}
		return Command{Action: "press", Keys: keys, Source: "local_shortcut"}, true
	}

	if m := shortcutClickRe.FindStringSubmatch(low); m != nil && pointer != nil {
		x, y := pointer[0], pointer[1]
		if geom.Width > 0 && geom.Height > 0 && (x < 0 || y < 0 || x >= geom.Width || y >= geom.Height) {
			return Command{}, false
		}
		word := strings.NewReplacer("-", "", " ", "").Replace(m[1])
		action := "click"
		switch word {
		case "doubleclick":
			action = "double_click"
		case "rightclick":
			action = "right_click"
		}
		return Command{Action: action, X: intPtr(x), Y: intPtr(y), Source: "local_shortcut"}, true
	}

	if m := shortcutRepeatRe.FindStringSubmatch(low); m != nil && lastScroll != nil && now.Sub(lastScroll.At) <= shortcutRepeatWindow {
		scale := 1.0
		if m[2] != "" {
			scale = 0.5
		}
		dx := scaleScroll(lastScroll.DX, scale)
		dy := scaleScroll(lastScroll.DY, scale)
		if dx != 0 || dy != 0 {
			return scrollShortcutCommand(cx, cy, dx, dy), true
		}
	}

	return Command{}, false
}

func cleanShortcutInput(raw string) string {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "’", "'"))
	s = shortcutPoliteRe.ReplaceAllString(s, "")
	s = regexp.MustCompile(`(?i),?\s+please[.!]*$`).ReplaceAllString(s, "")
	return strings.TrimSpace(strings.TrimRight(s, " .!"))
}

func stripMatchingQuotes(s string) (string, bool) {
	s = strings.TrimSpace(s)
	if len(s) < 2 {
		return "", false
	}
	if (s[0] == '"' && s[len(s)-1] == '"') || (s[0] == '\'' && s[len(s)-1] == '\'') {
		return s[1 : len(s)-1], true
	}
	if strings.HasPrefix(s, "“") && strings.HasSuffix(s, "”") {
		return strings.TrimSuffix(strings.TrimPrefix(s, "“"), "”"), true
	}
	return "", false
}

func shortcutAnchor(geom WindowGeometry, pointer *[2]int) (*int, *int) {
	if pointer != nil && (geom.Width <= 0 || (pointer[0] >= 0 && pointer[0] < geom.Width && pointer[1] >= 0 && pointer[1] < geom.Height)) {
		return intPtr(pointer[0]), intPtr(pointer[1])
	}
	if geom.Width > 0 && geom.Height > 0 {
		return intPtr(geom.Width / 2), intPtr(geom.Height / 2)
	}
	return nil, nil
}

func scrollShortcutCommand(x, y *int, dx, dy int) Command {
	return Command{Action: "scroll", X: x, Y: y, DX: dx, DY: dy, Source: "local_shortcut"}
}

func pageScrollDelta(height int, pages float64) int {
	if height <= 0 {
		height = 720
	}
	delta := int(math.Round(float64(height) * shortcutPageFraction * pages))
	if delta > maxScrollDelta {
		return maxScrollDelta
	}
	if delta < -maxScrollDelta {
		return -maxScrollDelta
	}
	return delta
}

func scaleScroll(v int, factor float64) int {
	if v == 0 {
		return 0
	}
	mag := math.Max(40, math.Round(math.Abs(float64(v))*factor))
	if v < 0 {
		return -int(mag)
	}
	return int(mag)
}
