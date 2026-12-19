package sharepage

import (
	"net/url"
	"regexp"
	"slices"
	"strings"
)

const (
	MaxScriptGuesses    = 1000
	MaxBareGuesses      = 300
	MaxScriptGuessTries = 20000
	MaxScriptGuessWork  = 4_000_000
	maxPathPart         = 200
	maxNameLength       = 200
	maxExpression       = 1000
	maxContext          = 200
	builtPathWork       = 400
)

var (
	guessedTypes = regexp.MustCompile(`(?i)\.(?:png|jpe?g|gif|svg|webp|avif|ico|bmp|apng|mp4|webm|m4v|mov|ogv|mp3|wav|ogg|oga|m4a|aac|flac|opus|woff2?|ttf|otf)$`)
	fillName     = regexp.MustCompile(`^[\w\-.~%@+][\w\-./~%@+]*$`)
	concatenated = regexp.MustCompile("[\"'`]\\s*\\+")
	// href counts only on tags that load a file: a link's href opens a page.
	loadsBefore       = regexp.MustCompile("(?i)(?:\\b(?:src|poster|srcset)\\s*=\\s*\\{?\\s*|<(?:link|image|feImage)\\b[^<>]*\\bhref\\s*=\\s*\\{?\\s*|url\\(\\s*|setAttribute\\(\\s*[\"'](?:src|poster)[\"']\\s*,\\s*)\\\\?[\"'`]?$")
	scriptOpenPattern = regexp.MustCompile(`(?is)^<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>`)
)

type scriptGuess struct {
	url      string
	patterns []string
}

// ScriptPath is a path a script builds and loads, shown as "icons/….png".
type ScriptPath struct {
	Shown string
	// Cut means a cap left some guesses for it untried.
	Cut bool
	// Reported means the page names a file that fills it, already reported as skipped.
	Reported bool
}

type builtPath struct {
	prefix, suffix, shown string
	loads, cut            bool
}

func isPathChar(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("_-.~%@+/", c) >= 0
}

func isQuote(c byte) bool {
	return c == '"' || c == '\'' || c == '`'
}

func guessable(relative string) bool {
	decoded, err := url.PathUnescape(relative)
	if err != nil {
		return false
	}
	decoded = strings.ReplaceAll(decoded, `\`, "/")
	if decoded == "" || strings.ContainsAny(relative, "?#") || strings.HasPrefix(decoded, "/") || schemePattern.MatchString(decoded) {
		return false
	}
	return !slices.Contains(strings.Split(decoded, "/"), "..")
}

// quotedNames takes every quote as a possible opening one, so a string it can't use never hides the next.
func quotedNames(js string) []string {
	var names []string
	seen := map[string]bool{}
	for i := 0; i < len(js); i++ {
		if !isQuote(js[i]) {
			continue
		}
		end := i + 1
		for end < len(js) && end-i <= maxNameLength && strings.IndexByte("\"'` \t\r\n\f\v\\<>{}()$|,;", js[end]) < 0 {
			end++
		}
		closing := end
		if closing < len(js) && js[closing] == '\\' {
			closing++
		}
		if end == i+1 || closing >= len(js) || js[closing] != js[i] {
			continue
		}
		if name := js[i+1 : end]; !seen[name] {
			seen[name] = true
			names = append(names, name)
		}
	}
	return names
}

func closingBrace(js string, from int, work *int) int {
	depth := 1
	for i := from; i < min(len(js), from+maxExpression) && *work > 0; i++ {
		*work--
		switch js[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func pathBefore(js string, at int) string {
	start := at
	for start > 0 && at-start <= maxPathPart && isPathChar(js[start-1]) {
		start--
	}
	return js[start:at]
}

func pathAfter(js string, at int) string {
	end := at
	for end < len(js) && end-at <= maxPathPart && isPathChar(js[end]) {
		end++
	}
	return js[at:end]
}

// concatSuffix reads from just past the "+" in "icons/" + name + ".png" to the ".png".
func concatSuffix(js string, from int, work *int) string {
	depth, last := 0, byte(0)
	end := min(len(js), from+maxExpression)
	for i := from; i < end && *work > 0; i++ {
		*work--
		c := js[i]
		switch {
		case strings.IndexByte(" \t\r\n", c) >= 0:
			continue
		case isQuote(c):
			if depth == 0 && last == '+' {
				return pathAfter(js, i+1)
			}
			if last == 0 {
				return ""
			}
			for i++; i < end && js[i] != c; i++ {
				*work--
				if js[i] == '\\' {
					i++
				}
			}
		case strings.IndexByte("([{", c) >= 0:
			depth++
		case strings.IndexByte(")]}", c) >= 0:
			if depth--; depth < 0 {
				return ""
			}
		case depth == 0 && (strings.IndexByte(",;:=<>&|", c) >= 0 || c == '?' && (i+1 >= len(js) || js[i+1] != '.')):
			return ""
		}
		last = c
	}
	return ""
}

func builtPaths(js string) []*builtPath {
	work := MaxScriptGuessWork
	var found []*builtPath
	byShown := map[string]*builtPath{}
	add := func(at int, suffix string) {
		prefix := pathBefore(js, at)
		if len(prefix) > maxPathPart || len(suffix) > maxPathPart || (!strings.Contains(prefix, "/") && !guessedTypes.MatchString(suffix)) {
			return
		}
		work -= builtPathWork
		if !guessable(prefix + "x" + suffix) {
			return
		}
		shown := prefix + "…" + suffix
		built := byShown[shown]
		if built == nil {
			built = &builtPath{prefix: prefix, suffix: suffix, shown: shown}
			byShown[shown] = built
			found = append(found, built)
		}
		start := at - len(prefix)
		built.loads = built.loads || loadsBefore.MatchString(js[max(0, start-maxContext):start])
	}
	for offset := 0; work > 0; {
		next := strings.Index(js[offset:], "${")
		if next < 0 {
			break
		}
		at := offset + next
		offset = at + 2
		if closing := closingBrace(js, offset, &work); closing >= 0 {
			add(at, pathAfter(js, closing+1))
		}
	}
	for _, match := range concatenated.FindAllStringIndex(js, -1) {
		if work <= 0 {
			break
		}
		if match[1] < len(js) && (js[match[1]] == '+' || js[match[1]] == '=') {
			continue
		}
		add(match[0], concatSuffix(js, match[1], &work))
	}
	// What the page loads is guessed first, so nothing else uses up its tries.
	slices.SortStableFunc(found, func(a, b *builtPath) int {
		switch {
		case a.loads == b.loads:
			return 0
		case a.loads:
			return -1
		}
		return 1
	})
	return found
}

// scriptGuesses must match the desktop's scriptBuiltReferences (frontend/src/main/cloud-share-page-files.ts).
func scriptGuesses(js string) ([]scriptGuess, []ScriptPath) {
	names := quotedNames(js)
	var fills, mediaFills []string
	for _, name := range names {
		if !fillName.MatchString(name) {
			continue
		}
		fills = append(fills, name)
		if guessedTypes.MatchString(name) {
			mediaFills = append(mediaFills, name)
		}
	}
	var guesses []scriptGuess
	var loaded []ScriptPath
	index := map[string]int{}
	tries := 0
	for _, built := range builtPaths(js) {
		var candidates []string
		switch {
		case guessedTypes.MatchString(built.suffix):
			candidates = fills
		case built.suffix == "":
			candidates = mediaFills
		}
		for _, name := range candidates {
			if tries >= MaxScriptGuessTries {
				built.cut = true
				break
			}
			tries++
			guess := built.prefix + name + built.suffix
			if at, ok := index[guess]; ok {
				guesses[at].patterns = append(guesses[at].patterns, built.shown)
				continue
			}
			if !guessable(guess) {
				continue
			}
			if len(guesses) >= MaxScriptGuesses {
				built.cut = true
				break
			}
			index[guess] = len(guesses)
			guesses = append(guesses, scriptGuess{url: guess, patterns: []string{built.shown}})
		}
		if built.loads {
			loaded = append(loaded, ScriptPath{Shown: built.shown, Cut: built.cut})
		}
	}
	bare := 0
	for _, name := range names {
		if _, ok := index[name]; ok || !guessedTypes.MatchString(name) || !guessable(name) {
			continue
		}
		if bare++; bare > MaxBareGuesses {
			break
		}
		index[name] = len(guesses)
		guesses = append(guesses, scriptGuess{url: name})
	}
	return guesses, loaded
}

func runsAsScript(attrs map[string]string) bool {
	if _, ok := attrs["src"]; ok {
		return false
	}
	kind := strings.ToLower(strings.TrimSpace(attrs["type"]))
	return kind == "" || kind == "module" || strings.Contains(kind, "javascript") || strings.Contains(kind, "ecmascript") || strings.Contains(kind, "jscript")
}

// pageScriptGuesses reads the page's scripts as one: the names one script holds may fill a path another builds.
func pageScriptGuesses(page string) ([]scriptGuess, []ScriptPath) {
	var bodies []string
	for _, script := range scriptPattern.FindAllString(commentPattern.ReplaceAllString(page, ""), -1) {
		open := scriptOpenPattern.FindStringSubmatch(script)
		if len(open) < 2 || !runsAsScript(attributes(open[1])) {
			continue
		}
		body := script[len(open[0]):]
		if end := strings.LastIndex(strings.ToLower(body), "</script"); end >= 0 {
			body = body[:end]
		}
		bodies = append(bodies, body)
	}
	return scriptGuesses(strings.Join(bodies, "\n"))
}

// GuessReport collects what became of a page's guesses, to say which built paths a shared page may miss.
type GuessReport struct {
	paths      []ScriptPath
	found, cut map[string]bool
}

func NewGuessReport(paths []ScriptPath) *GuessReport {
	return &GuessReport{paths: paths, found: map[string]bool{}, cut: map[string]bool{}}
}

// Found records a file that exists, included or reported on its own.
func (r *GuessReport) Found(file File) {
	for _, shown := range file.Patterns {
		r.found[shown] = true
	}
}

// Cut records a guess that a limit left unchecked.
func (r *GuessReport) Cut(file File) {
	for _, shown := range file.Patterns {
		r.cut[shown] = true
	}
}

func (r *GuessReport) Skipped() []Skip {
	var skipped []Skip
	for _, path := range r.paths {
		switch {
		case path.Cut || r.cut[path.Shown]:
			skipped = append(skipped, Skip{Reference: path.Shown, Reason: SkipLimit})
		case !path.Reported && !r.found[path.Shown]:
			skipped = append(skipped, Skip{Reference: path.Shown, Reason: SkipScriptPath})
		}
	}
	return skipped
}
