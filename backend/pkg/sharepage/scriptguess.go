package sharepage

import (
	"net/url"
	"regexp"
	"strings"
)

const (
	// MaxScriptGuesses is the most paths one script's strings are guessed into: each is looked up.
	MaxScriptGuesses = 300
	// MaxScriptGuessTries is the most built path and name pairs a page's
	// guessing tries, all its scripts together, so a page with many of both
	// stays quick to scan.
	MaxScriptGuessTries = 20000
	// MaxScriptBuiltPaths is the most "${" a page's guessing reads, all its scripts together.
	MaxScriptBuiltPaths = 2000
	// maxPathPart is the longest folder or ending a built path may have: a
	// longer one is no path a page writes, and each guess stays short to build.
	maxPathPart = 200
)

var (
	// guessedTypes are the files a script's strings are matched against: images, video, audio and fonts.
	guessedTypes = regexp.MustCompile(`(?i)\.(?:png|jpe?g|gif|svg|webp|avif|ico|bmp|apng|mp4|webm|m4v|mov|ogv|mp3|wav|ogg|oga|m4a|aac|flac|opus|woff2?|ttf|otf)$`)
	// nameLiteral is a string with no space or markup in it: a file name, maybe.
	nameLiteral = regexp.MustCompile("\"([^\"'`\\s\\\\<>{}()$|,;]{1,200})\"|'([^\"'`\\s\\\\<>{}()$|,;]{1,200})'|`([^\"'`\\s\\\\<>{}()$|,;]{1,200})`")
	// fillName is a name a script-built path can be filled in with.
	fillName = regexp.MustCompile(`^[\w\-.~%@+][\w\-./~%@+]*$`)
	// concatPrefix is a folder a script adds a name to: "icons/" + name.
	concatPrefix = regexp.MustCompile(`(?:"([\w\-.~%@+/]*/)"|'([\w\-.~%@+/]*/)')\s*\+`)
	// loadsBefore is what comes before a path a page loads: src="…", img.src = …, url(…), setAttribute("src", …).
	loadsBefore       = regexp.MustCompile("(?i)(?:\\b(?:src|href|poster|srcset)\\s*=\\s*|\\.(?:src|href|poster)\\s*=\\s*|url\\(\\s*|setAttribute\\(\\s*[\"'](?:src|href|poster)[\"']\\s*,\\s*)[\"'`]?$")
	scriptOpenPattern = regexp.MustCompile(`(?is)^<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>`)
)

// guessBudget is what is left of a page's guessing: its scripts share it.
type guessBudget struct {
	tries, builtPaths int
}

func newGuessBudget() *guessBudget {
	return &guessBudget{tries: MaxScriptGuessTries, builtPaths: MaxScriptBuiltPaths}
}

type scriptGuess struct {
	url      string
	patterns []string
}

func isPathChar(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("_-.~%@+/", c) >= 0
}

// guessable reports whether a guess may name relative: relative, in the page's
// folder, not on another site. It is read as the browser reads it, with
// %-escapes decoded and a backslash as a slash, so "%2e%2e/" climbs out too.
func guessable(relative string) bool {
	decoded, err := url.PathUnescape(relative)
	if err != nil {
		return false
	}
	decoded = strings.ReplaceAll(decoded, `\`, "/")
	// A query or fragment is no part of the file looked up: its type is the path's alone.
	if decoded == "" || strings.ContainsAny(relative, "?#") || strings.HasPrefix(decoded, "/") || schemePattern.MatchString(decoded) {
		return false
	}
	for _, segment := range strings.Split(decoded, "/") {
		if segment == ".." {
			return false
		}
	}
	return true
}

// closingBrace returns, from just inside a "${", the index of the "}" that closes it, or -1.
func closingBrace(js string, from int) int {
	depth := 1
	for i := from; i < len(js) && i < from+1000; i++ {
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

func before(js string, at int) string {
	return js[max(0, at-40):at]
}

// scriptGuesses guesses the files a script may put on the page by a path it
// builds at run time, from its own strings: `<img src="icons/${p.logo}">`
// with logo: "vercel.png" elsewhere in it gives icons/vercel.png, as does
// img.src = "icons/" + name. A string that is itself a media file's name
// ("hero.png") is a guess too. It matches the desktop's
// scriptBuiltReferences (frontend/src/main/cloud-share-page-files.ts). It
// returns the guesses, and the built paths the page loads, which
// UnfilledScriptPaths reports when no file fills them in.
func scriptGuesses(js string) ([]scriptGuess, []string) {
	return scriptGuessesWithin(js, newGuessBudget())
}

// scriptGuessesWithin is scriptGuesses spending budget, which it leaves with what is left.
func scriptGuessesWithin(js string, budget *guessBudget) ([]scriptGuess, []string) {
	var names []string
	seenName := map[string]bool{}
	for _, match := range nameLiteral.FindAllStringSubmatch(js, -1) {
		name := match[1] + match[2] + match[3]
		if !seenName[name] {
			seenName[name] = true
			names = append(names, name)
		}
	}
	type pattern struct {
		prefix, suffix, shown string
		loads                 bool
	}
	var patterns []*pattern
	byShown := map[string]*pattern{}
	addPattern := func(prefix, suffix, ahead string) {
		if len(prefix) > maxPathPart || len(suffix) > maxPathPart || !guessable(prefix+"x"+suffix) || (!strings.Contains(prefix, "/") && !guessedTypes.MatchString(suffix)) {
			return
		}
		shown := prefix + "…" + suffix
		loads := loadsBefore.MatchString(ahead)
		if earlier := byShown[shown]; earlier != nil {
			earlier.loads = earlier.loads || loads
			return
		}
		p := &pattern{prefix: prefix, suffix: suffix, shown: shown, loads: loads}
		byShown[shown] = p
		patterns = append(patterns, p)
	}
	for offset := 0; budget.builtPaths > 0; budget.builtPaths-- {
		found := strings.Index(js[offset:], "${")
		if found < 0 {
			break
		}
		at := offset + found
		offset = at + 2
		// Each walk stops one past maxPathPart, so addPattern refuses what is longer.
		start := at
		for start > 0 && at-start <= maxPathPart && isPathChar(js[start-1]) {
			start--
		}
		closing := closingBrace(js, at+2)
		if closing < 0 {
			continue
		}
		end := closing + 1
		for end < len(js) && end-closing <= maxPathPart+1 && isPathChar(js[end]) {
			end++
		}
		addPattern(js[start:at], js[closing+1:end], before(js, start))
	}
	for _, match := range concatPrefix.FindAllStringSubmatchIndex(js, -1) {
		// The double-quoted capture or the single-quoted one: the other is unset (-1).
		start, end := match[2], match[3]
		if start < 0 {
			start, end = match[4], match[5]
		}
		prefix := js[start:end]
		addPattern(prefix, "", before(js, match[0]))
	}
	var guesses []scriptGuess
	index := map[string]int{}
	add := func(url, shown string) {
		if at, ok := index[url]; ok {
			if shown != "" {
				for _, existing := range guesses[at].patterns {
					if existing == shown {
						return
					}
				}
				guesses[at].patterns = append(guesses[at].patterns, shown)
			}
			return
		}
		if len(guesses) >= MaxScriptGuesses || !guessable(url) || !guessedTypes.MatchString(url) {
			return
		}
		guess := scriptGuess{url: url}
		if shown != "" {
			guess.patterns = []string{shown}
		}
		index[url] = len(guesses)
		guesses = append(guesses, guess)
	}
	for _, name := range names {
		add(name, "")
	}
fill:
	for _, p := range patterns {
		for _, name := range names {
			if budget.tries <= 0 {
				break fill
			}
			budget.tries--
			if fillName.MatchString(name) {
				add(p.prefix+name+p.suffix, p.shown)
			}
		}
	}
	var loaded []string
	for _, p := range patterns {
		if p.loads {
			loaded = append(loaded, p.shown)
		}
	}
	return guesses, loaded
}

// runsAsScript reports whether a <script> with these attributes runs inline JavaScript.
func runsAsScript(attrs map[string]string) bool {
	if _, ok := attrs["src"]; ok {
		return false
	}
	kind := strings.ToLower(strings.TrimSpace(attrs["type"]))
	return kind == "" || kind == "module" || strings.Contains(kind, "javascript") || strings.Contains(kind, "ecmascript") || strings.Contains(kind, "jscript")
}

// pageScriptGuesses runs scriptGuesses on each inline script of the page and
// merges what they find, each guess and built path once.
func pageScriptGuesses(page string) ([]scriptGuess, []string) {
	var guesses []scriptGuess
	index := map[string]int{}
	var paths []string
	seenPath := map[string]bool{}
	budget := newGuessBudget()
	for _, script := range scriptPattern.FindAllString(commentPattern.ReplaceAllString(page, ""), -1) {
		open := scriptOpenPattern.FindStringSubmatch(script)
		if len(open) < 2 || !runsAsScript(attributes(open[1])) {
			continue
		}
		body := script[len(open[0]):]
		if end := strings.LastIndex(strings.ToLower(body), "</script"); end >= 0 {
			body = body[:end]
		}
		found, loaded := scriptGuessesWithin(body, budget)
		for _, guess := range found {
			if at, ok := index[guess.url]; ok {
				guesses[at].patterns = append(guesses[at].patterns, guess.patterns...)
				continue
			}
			index[guess.url] = len(guesses)
			guesses = append(guesses, guess)
		}
		for _, path := range loaded {
			if !seenPath[path] {
				seenPath[path] = true
				paths = append(paths, path)
			}
		}
	}
	return guesses, paths
}
