package sharepage

import (
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// Limits on guessing from scripts, the same as the desktop's.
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
	// Words a path's ending completes: "logo" for icons/….png.
	fillWord     = regexp.MustCompile(`^[\w@%\x{80}-\x{10ffff}](?:[\w\-./~%@+\x{80}-\x{10ffff}]*[\w\-~%@\x{80}-\x{10ffff}])?$`)
	concatenated = regexp.MustCompile("[\"'`][ \\t\\r\\n]*\\+")
	commentedOut = regexp.MustCompile(`\n[ \t]*//[^\n]*$`)
	// href counts only on tags that load a file: a link's href opens a page.
	loadsBefore     = regexp.MustCompile("(?i)(?:\\b(?:src|poster|srcset)[\"']?\\s*[=:]\\s*\\{?\\s*|<(?:link|image|feImage)\\b[^<>]*\\bhref\\s*=\\s*\\{?\\s*|url\\(\\s*|setAttribute\\(\\s*[\"'](?:src|poster)[\"']\\s*,\\s*)\\\\?[\"'`]?$")
	commentOrScript = regexp.MustCompile(`(?is)<!--.*?-->|<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>(.*?)</script\b`)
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
	at                    int
	loads                 bool
}

type quotedName struct {
	text string
	at   int
}

func isPathChar(c byte) bool {
	return c >= 0x80 || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("_-.~%@+/", c) >= 0
}

func isQuote(c byte) bool {
	return c == '"' || c == '\'' || c == '`'
}

func guessable(relative string) bool {
	decoded, err := url.PathUnescape(relative)
	if err != nil || !utf8.ValidString(decoded) {
		return false
	}
	decoded = strings.ReplaceAll(decoded, `\`, "/")
	if decoded == "" || strings.ContainsAny(relative, "?#") || strings.HasPrefix(decoded, "/") || schemePattern.MatchString(decoded) {
		return false
	}
	return !slices.Contains(strings.Split(decoded, "/"), "..")
}

// quotedNames takes every quote as a possible opening one, so a string it can't use never hides the next.
func quotedNames(js string) (media, words []quotedName) {
	for i := 0; i < len(js); i++ {
		if !isQuote(js[i]) {
			continue
		}
		end := i + 1
		for end < len(js) && end-i <= maxNameLength && strings.IndexByte("\"'`\t\r\n\\<>{}$|;", js[end]) < 0 {
			end++
		}
		closing := end
		if closing < len(js) && js[closing] == '\\' {
			closing++
		}
		if closing >= len(js) || js[closing] != js[i] {
			continue
		}
		name := quotedName{text: js[i+1 : end], at: i}
		if guessedTypes.MatchString(name.text) && strings.TrimSpace(name.text) == name.text && guessable(name.text) {
			media = append(media, name)
		}
		if fillWord.MatchString(name.text) {
			words = append(words, name)
		}
	}
	return media, words
}

// nearest picks up to limit distinct names, those closest to at first, and returns them in the script's order.
func nearest(names []quotedName, at, limit int, tries *int) (picked []quotedName, cut bool) {
	after, _ := slices.BinarySearchFunc(names, at, func(name quotedName, at int) int { return name.at - at })
	before := after - 1
	seen := map[string]bool{}
	for before >= 0 || after < len(names) {
		var name quotedName
		if after >= len(names) || before >= 0 && at-names[before].at <= names[after].at-at {
			name = names[before]
			before--
		} else {
			name = names[after]
			after++
		}
		if *tries <= 0 {
			cut = true
			break
		}
		*tries--
		if seen[name.text] {
			continue
		}
		if len(picked) >= limit {
			cut = true
			break
		}
		seen[name.text] = true
		picked = append(picked, name)
	}
	slices.SortFunc(picked, func(a, b quotedName) int { return a.at - b.at })
	return picked, cut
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
			depth--
			if depth < 0 {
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
			built = &builtPath{prefix: prefix, suffix: suffix, shown: shown, at: at}
			byShown[shown] = built
			found = append(found, built)
		}
		start := at - len(prefix)
		ahead := js[max(0, start-maxContext):start]
		built.loads = built.loads || loadsBefore.MatchString(ahead) && !commentedOut.MatchString(ahead)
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
	return found
}

// scriptGuesses must match the desktop's scriptBuiltReferences: testdata/script_guesses.json holds both to it.
func scriptGuesses(js string) ([]scriptGuess, []ScriptPath) {
	media, words := quotedNames(js)
	var guesses []scriptGuess
	var loaded []ScriptPath
	index := map[string]int{}
	tries := MaxScriptGuessTries
	// What the page loads is guessed first, and whole names before words, so a library's strings use up neither's tries.
	var order [4][]*builtPath
	for _, built := range builtPaths(js) {
		rank := 0
		if !built.loads {
			rank = 2
		}
		if built.suffix != "" {
			rank++
		}
		if built.suffix == "" || guessedTypes.MatchString(built.suffix) {
			order[rank] = append(order[rank], built)
		} else if built.loads {
			loaded = append(loaded, ScriptPath{Shown: built.shown})
		}
	}
	for _, group := range order {
		for i, built := range group {
			names := media
			if built.suffix != "" {
				names = words
			}
			share := (MaxScriptGuesses - len(guesses) + len(group) - i - 1) / (len(group) - i)
			picked, cut := nearest(names, built.at, share, &tries)
			for _, name := range picked {
				guess := built.prefix + name.text + built.suffix
				if at, ok := index[guess]; ok {
					guesses[at].patterns = append(guesses[at].patterns, built.shown)
				} else if guessable(guess) {
					index[guess] = len(guesses)
					guesses = append(guesses, scriptGuess{url: guess, patterns: []string{built.shown}})
				}
			}
			if built.loads {
				loaded = append(loaded, ScriptPath{Shown: built.shown, Cut: cut})
			}
		}
	}
	bare := 0
	for _, name := range media {
		if _, ok := index[name.text]; ok {
			continue
		}
		if bare == MaxBareGuesses {
			break
		}
		bare++
		index[name.text] = len(guesses)
		guesses = append(guesses, scriptGuess{url: name.text})
	}
	return guesses, loaded
}

func readsAsScript(attrs map[string]string) bool {
	if _, ok := attrs["src"]; ok {
		return false
	}
	kind := strings.ToLower(strings.TrimSpace(attrs["type"]))
	if slices.Contains([]string{"", "module", "text/babel", "text/jsx", "text/typescript"}, kind) {
		return true
	}
	return strings.Contains(kind, "javascript") || strings.Contains(kind, "ecmascript") || strings.Contains(kind, "jscript")
}

// pageScriptGuesses reads the page's scripts as one: the names one script holds may fill a path another builds.
func pageScriptGuesses(page string) ([]scriptGuess, []ScriptPath) {
	var bodies []string
	for _, match := range commentOrScript.FindAllStringSubmatch(page, -1) {
		if !strings.HasPrefix(match[0], "<!--") && readsAsScript(attributes(match[1])) {
			bodies = append(bodies, match[2])
		}
	}
	return scriptGuesses(strings.Join(bodies, "\n"))
}

// GuessReport collects what became of a page's guesses, to say which built paths a shared page may miss.
type GuessReport struct {
	paths      []ScriptPath
	found, cut map[string]bool
}

// NewGuessReport starts a report on the paths Scan returned.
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

// Skipped lists the built paths to report as left out.
func (r *GuessReport) Skipped() []Skip {
	var skipped []Skip
	for _, path := range r.paths {
		found := path.Reported || r.found[path.Shown]
		// Words completing an ending are mostly not names, so untried ones matter only when nothing was found.
		wholeNames := strings.HasSuffix(path.Shown, "…")
		switch {
		case (path.Cut || r.cut[path.Shown]) && (wholeNames || !found):
			skipped = append(skipped, Skip{Reference: path.Shown, Reason: SkipLimit})
		case !found:
			skipped = append(skipped, Skip{Reference: path.Shown, Reason: SkipScriptPath})
		}
	}
	return skipped
}
