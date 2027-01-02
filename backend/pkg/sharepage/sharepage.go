// Package sharepage finds the files in its own folder that a published HTML page uses.
package sharepage

import (
	"html"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strings"
)

// MaxFiles is the most files a link serves beside its page.
const MaxFiles = 200

// MaxLookups bounds how many references one page's lookup resolves.
const MaxLookups = 1000

// MaxScannedPage is the largest page whose files are looked for.
const MaxScannedPage = 32 << 20

// Skip is a file a page uses that is left out, as the page writes it, and why.
type Skip struct {
	Reference string
	Reason    string
}

// Why a file the page uses is not included.
const (
	SkipOutside    = "outside"
	SkipUnservable = "unservable"
	SkipMissing    = "missing"
	SkipLimit      = "limit"
	SkipSVGUse     = "svg_use"
	SkipVideo      = "video"
	// SkipScriptPath is a path a script builds, shown as "icons/…", that no file was found for.
	SkipScriptPath = "script_path"
)

type pageReference struct {
	url    string
	svgUse bool
}

var (
	commentPattern   = regexp.MustCompile(`(?s)<!--.*?-->`)
	scriptPattern    = regexp.MustCompile(`(?is)<script\b.*?</script\s*>`)
	stylePattern     = regexp.MustCompile(`(?is)<style\b[^>]*>(.*?)</style\s*>`)
	tagPattern       = regexp.MustCompile(`(?i)<([a-z][a-z0-9-]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>`)
	attributePattern = regexp.MustCompile("([^\\s\"'<>/=]+)\\s*=\\s*(\"([^\"]*)\"|'([^']*)'|([^\\s\"'=<>`]+))")
	cssURLPattern    = regexp.MustCompile(`(?i)url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)`)
	schemePattern    = regexp.MustCompile(`(?i)^[a-z][a-z0-9+.-]*:`)
	iconRelPattern   = regexp.MustCompile(`(?i)\bicon\b`)
	videoPattern     = regexp.MustCompile(`(?i)\.(mp4|m4v|mov|webm|ogv|avi|mkv)$`)
)

// IsPage reports whether a file is published as a page whose files go with it.
func IsPage(name string) bool {
	lower := strings.ToLower(name)
	return strings.HasSuffix(lower, ".html") || strings.HasSuffix(lower, ".htm")
}

// SlidesOrSheetMessage says why a file IsSlidesOrSheet names is not published.
const SlidesOrSheetMessage = "slides, sheets and whiteboards can't be published yet"

var slidesOrSheetPattern = regexp.MustCompile(`(?i)\.(slides|sheet|board)\.html?$`)

// IsSlidesOrSheet reports whether a file is one published links have no viewer for yet.
func IsSlidesOrSheet(name string) bool { return slidesOrSheetPattern.MatchString(name) }

func attributes(tag string) map[string]string {
	found := map[string]string{}
	for _, match := range attributePattern.FindAllStringSubmatch(tag, -1) {
		name := strings.ToLower(match[1])
		if _, seen := found[name]; seen {
			continue
		}
		value := match[3]
		if value == "" {
			value = match[4]
		}
		if value == "" {
			value = match[5]
		}
		found[name] = html.UnescapeString(value)
	}
	return found
}

func srcsetURLs(value string) []string {
	var urls []string
	for _, candidate := range strings.Split(value, ",") {
		if fields := strings.Fields(candidate); len(fields) > 0 {
			urls = append(urls, fields[0])
		}
	}
	return urls
}

func cssURLs(css string) []string {
	var urls []string
	for _, match := range cssURLPattern.FindAllStringSubmatch(css, -1) {
		for _, group := range match[1:] {
			if group != "" {
				urls = append(urls, group)
				break
			}
		}
	}
	return urls
}

// pageReferences lists the URLs the page's markup loads files from, in order.
func pageReferences(page string) []pageReference {
	markup := scriptPattern.ReplaceAllString(commentPattern.ReplaceAllString(page, ""), "")
	var found []pageReference
	push := func(urls ...string) {
		for _, u := range urls {
			found = append(found, pageReference{url: u})
		}
	}
	for _, style := range stylePattern.FindAllStringSubmatch(markup, -1) {
		push(cssURLs(style[1])...)
	}
	for _, match := range tagPattern.FindAllStringSubmatch(markup, -1) {
		tag := strings.ToLower(match[1])
		attrs := attributes(match[2])
		add := func(name string) {
			if value := attrs[name]; value != "" {
				push(value)
			}
		}
		switch tag {
		case "img", "source":
			add("src")
			push(srcsetURLs(attrs["srcset"])...)
		case "video":
			add("src")
			add("poster")
		case "audio", "track", "input":
			add("src")
		case "image":
			add("href")
			add("xlink:href")
		case "use":
			for _, name := range []string{"href", "xlink:href"} {
				if value := attrs[name]; value != "" {
					found = append(found, pageReference{url: value, svgUse: true})
				}
			}
		case "link":
			if iconRelPattern.MatchString(attrs["rel"]) {
				add("href")
			}
		}
		add("background")
		if style := attrs["style"]; style != "" {
			push(cssURLs(style)...)
		}
	}
	return found
}

const pageBase = "https://page.invalid/p/"

// servedPath returns where the link serves a reference, or why it is skipped.
func servedPath(reference string) (served, skip string, ok bool) {
	trimmed := strings.TrimSpace(reference)
	if trimmed == "" || strings.HasPrefix(trimmed, "#") || schemePattern.MatchString(trimmed) || strings.HasPrefix(trimmed, "//") {
		return "", "", false
	}
	if strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) {
		return "", SkipOutside, true
	}
	base, _ := url.Parse(pageBase)
	ref, err := url.Parse(trimmed)
	if err != nil {
		return "", SkipUnservable, true
	}
	resolved := base.ResolveReference(ref)
	if resolved.Host != base.Host || !strings.HasPrefix(resolved.Path, "/p/") {
		return "", SkipOutside, true
	}
	served = strings.TrimPrefix(resolved.Path, "/p/")
	if !validServedPath(served) {
		return "", SkipUnservable, true
	}
	return served, "", true
}

// validServedPath is the control plane's rule for an included file's path.
func validServedPath(served string) bool {
	if served == "" || served == "raw" || len(served) > 1024 {
		return false
	}
	for _, r := range served {
		if r < ' ' || r == 0x7f || r == '\\' {
			return false
		}
	}
	segments := strings.Split(served, "/")
	if segments[0] == "_ao" || strings.HasPrefix(segments[0], "~") {
		return false
	}
	for _, segment := range segments {
		if segment == "" || segment == "." || segment == ".." || len(segment) > 255 {
			return false
		}
	}
	return true
}

// File is one file a page uses that may go with it.
type File struct {
	Reference string
	Served    string
	Relative  string
	// Guessed is put together from a script's strings: one that doesn't exist is not reported.
	Guessed bool
	// Video is a guess that is reported as SkipVideo if it exists, never included.
	Video    bool
	Patterns []string
}

// Files lists the files the page at pageRelative uses that may go with it, and those that cannot.
func Files(pageRelative, page string) (files []File, skipped []Skip) {
	files, skipped, _ = Scan(pageRelative, page)
	return files, skipped
}

// Scan is Files, with the paths the page's scripts build and load, for NewGuessReport.
func Scan(pageRelative, page string) (files []File, skipped []Skip, scriptPaths []ScriptPath) {
	folder := path.Dir(pageRelative)
	seen := map[string]bool{}
	listed := map[string]int{}
	for _, ref := range pageReferences(page) {
		served, skip, ok := servedPath(ref.url)
		if !ok {
			continue
		}
		key := "ref:" + ref.url
		if skip == "" {
			key = "path:" + served
			if ref.svgUse {
				key = "use:" + served
			}
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		switch {
		case skip != "":
			skipped = append(skipped, Skip{Reference: ref.url, Reason: skip})
			continue
		case ref.svgUse:
			skipped = append(skipped, Skip{Reference: ref.url, Reason: SkipSVGUse})
			continue
		case videoPattern.MatchString(served):
			skipped = append(skipped, Skip{Reference: ref.url, Reason: SkipVideo})
			continue
		}
		relative := served
		if folder != "." {
			relative = folder + "/" + served
		}
		if relative == pageRelative {
			continue
		}
		listed[served] = len(files)
		files = append(files, File{Reference: ref.url, Served: served, Relative: relative})
	}
	guesses, scriptPaths := pageScriptGuesses(page)
	for _, guess := range guesses {
		served, skip, ok := servedPath(guess.url)
		if !ok || skip != "" || !guessedTypes.MatchString(served) {
			continue
		}
		if at, named := listed[served]; named {
			files[at].Patterns = append(files[at].Patterns, guess.patterns...)
			continue
		}
		if seen["path:"+served] {
			for i := range scriptPaths {
				scriptPaths[i].Reported = scriptPaths[i].Reported || slices.Contains(guess.patterns, scriptPaths[i].Shown)
			}
			continue
		}
		relative := served
		if folder != "." {
			relative = folder + "/" + served
		}
		if relative == pageRelative || !InFolder(pageRelative, relative) {
			continue
		}
		listed[served] = len(files)
		files = append(files, File{Reference: guess.url, Served: served, Relative: relative, Guessed: true, Video: videoPattern.MatchString(served), Patterns: guess.patterns})
	}
	// A whole name left untried may be one the page names another way.
	for i, left := range scriptPaths {
		if served, _, ok := servedPath(left.Shown); ok && !strings.Contains(left.Shown, "…") && seen["path:"+served] {
			scriptPaths[i].Reported = true
		}
	}
	return files, skipped, scriptPaths
}

// GuessedType reports whether a file at name may go as a guess.
func GuessedType(name string) bool {
	return guessedTypes.MatchString(name)
}

// InFolder reports whether relative is inside the folder of the page at pageRelative.
func InFolder(pageRelative, relative string) bool {
	folder := path.Dir(pageRelative)
	return folder == "." || strings.HasPrefix(relative, folder+"/")
}
