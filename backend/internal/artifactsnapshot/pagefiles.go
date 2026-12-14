package artifactsnapshot

import (
	"html"
	"net/url"
	"path"
	"regexp"
	"strings"
)

// The files a published HTML page uses: the images and other files it refers
// to by relative path, which its link serves beside it at the path the
// browser asks for. Ported from the desktop's cloud-share-page-files.ts so a
// page published from a phone (prepared here) serves the same files as one
// published from the desktop.
//
// Only files inside the page's own folder are included: one the page reaches
// with "..", or by an absolute path, would be asked for at another path than
// the one it has here. Video is never included: the share domain does not
// serve it. Scripts are not read, nor URLs a script builds.

// MaxPageFiles is the most files a link serves beside its page (the control
// plane's limit).
const MaxPageFiles = 200

// MaxPageLookups bounds how many references a page's lookup resolves, found
// or not, so a page naming thousands of missing images stops early.
const MaxPageLookups = 1000

// MaxScannedPage is the largest page whose files are looked for; a larger
// page is published alone.
const MaxScannedPage = 32 << 20

// Why a file the page uses is not included.
const (
	SkipOutside    = "outside"
	SkipUnservable = "unservable"
	SkipMissing    = "missing"
	SkipLimit      = "limit"
	SkipSVGUse     = "svg_use"
	SkipVideo      = "video"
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

// pageReferences lists every URL the page loads a file from by markup, in
// the order it uses them.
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

// servedPath returns where the link serves a reference, relative to its
// root; a skip reason; or ok=false for a reference that loads no file of the
// page's (a fragment, an external or data URL).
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

// pageLookup is one file the page uses that may be included: served is
// where its link serves it, relative where it is in the session's artifacts.
type pageLookup struct {
	reference string
	served    string
	relative  string
}

// planPageFiles lists, in the page's order, the files to look up and what is
// skipped without a lookup. pageRelative is the page's path in the session's
// artifacts once its symlinks are followed.
func planPageFiles(pageRelative, page string) (lookups []pageLookup, skipped []Skip) {
	folder := path.Dir(pageRelative)
	seen := map[string]bool{}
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
		lookups = append(lookups, pageLookup{reference: ref.url, served: served, relative: relative})
	}
	return lookups, skipped
}

// inFolder reports whether relative is inside the page's folder.
func inFolder(folder, relative string) bool {
	return folder == "." || strings.HasPrefix(relative, folder+"/")
}

// PageFile is one file an HTML page uses that may go with it: Served is
// where its link serves it, Relative its path in the session's artifacts.
type PageFile struct {
	Served   string
	Relative string
}

// PageFiles lists, in the page's order, the files the page at pageRelative
// uses that may go with it, and what it uses that cannot. Each must still be
// found inside the page's folder (InPageFolder).
func PageFiles(pageRelative, page string) ([]PageFile, []Skip) {
	lookups, skipped := planPageFiles(pageRelative, page)
	files := make([]PageFile, len(lookups))
	for i, lookup := range lookups {
		files[i] = PageFile{Served: lookup.served, Relative: lookup.relative}
	}
	return files, skipped
}

// InPageFolder reports whether relative is inside the folder of the page at pageRelative.
func InPageFolder(pageRelative, relative string) bool {
	return inFolder(path.Dir(pageRelative), relative)
}
