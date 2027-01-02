// Package renderpage turns a stored agent render into the document the
// sandboxed render route serves: the page with AO's theme and bootstrap.
package renderpage

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"regexp"
	"strings"
	"unicode"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/pagecomments"
)

//go:embed render_bootstrap.js
var bootstrapJS string

//go:embed artifact_find.js
var artifactFindJS string

//go:embed text_edit.js
var textEditJS string

//go:embed deck_mode.js
var deckModeJS string

// bootstrapScript runs the shared find engine, comment mode
// (pagecomments.Core), text editing and the bootstrap as one classic script. The engine is
// an ES module for the renderer, so its single export keyword is dropped, and
// all run inside a function so neither adds a global name that an agent page
// could collide with or replace.
var bootstrapScript = "(function () {\n" + strings.Replace(artifactFindJS, "export function createArtifactSearchEngine(", "function createArtifactSearchEngine(", 1) + "\n" + pagecomments.Core + "\n" + textEditJS + "\n" + deckModeJS + "\n" + bootstrapJS + "\n})();"

// The variables agent pages style against (documented in commands/render.md).
// The host replaces this rule before first paint with the reader's live theme.
const defaultThemeCSS = `:root{color-scheme:dark;--background:oklch(0.210 0.002 250);--foreground:oklch(0.970 0.002 250);--muted:oklch(0.295 0.002 250);--muted-foreground:oklch(0.720 0.002 250);--card:oklch(0.250 0.002 250);--card-foreground:oklch(0.970 0.002 250);--popover:oklch(0.300 0.002 250);--border:oklch(1 0 0 / 7%);--border-strong:oklch(1 0 0 / 4%);--primary:oklch(0.900 0.002 250);--primary-foreground:oklch(0.210 0.002 250);--accent:oklch(0.900 0.002 250);--accent-foreground:oklch(0.210 0.002 250);--success:#4ade80;--warning:#f06445;--destructive:oklch(0.704 0.191 22.216);--code:#79b0dc;--link:#79b0dc;--chart-1:#79b0dc;--chart-2:#2dd4bf;--chart-3:#fbbf24;--chart-4:#c084fc;--chart-5:#fb7185;--chart-6:#a3e635;--radius:0.5rem;--font-sans:ui-sans-serif,system-ui,sans-serif;--font-mono:ui-monospace,Menlo,Consolas,monospace}` +
	`@media (prefers-color-scheme: light){:root{color-scheme:light;--background:oklch(0.97 0 0);--foreground:oklch(0.18 0 0);--muted:oklch(0.935 0 0);--muted-foreground:oklch(0.5 0 0);--card:oklch(0.975 0 0);--card-foreground:oklch(0.18 0 0);--popover:oklch(0.99 0 0);--border:oklch(0.91 0 0);--border-strong:oklch(0.86 0 0);--primary:oklch(0.24 0 0);--primary-foreground:oklch(0.97 0 0);--accent:oklch(0.24 0 0);--accent-foreground:oklch(0.97 0 0);--success:#16a34a;--warning:#c2412d;--destructive:oklch(0.577 0.245 27.325);--code:#304c83;--link:#304c83;--chart-1:#304c83;--chart-2:#0d9488;--chart-3:#d97706;--chart-4:#9333ea;--chart-5:#e11d48;--chart-6:#65a30d}}`

// The inline frame grows to fit the page, so a scrollbar inside the reply would
// read as a box within the thread; it stays hidden. Fullscreen shows it again
// (render_bootstrap.js). The page's own CSS overrides all of this.
const baseCSS = `html{font:14px/1.5 var(--font-sans);color:var(--foreground);-webkit-font-smoothing:antialiased}body{margin:0}pre,code,kbd,samp{font-family:var(--font-mono)}html{scrollbar-width:none}html::-webkit-scrollbar{display:none}` +
	// Pages written for Codex's visualize skill use these token names; they map onto the AO theme.
	// This rule follows #ao-theme, so each alias resolves to the live host theme.
	`:root{--viz-series-1:var(--chart-1);--viz-series-2:var(--chart-2);--viz-series-3:var(--chart-3);--viz-series-4:var(--chart-4);--viz-series-5:var(--chart-5);--viz-series-6:var(--chart-6);--viz-text:var(--foreground);--viz-muted:var(--muted-foreground);--viz-bg:var(--background);--viz-panel:var(--card);--viz-border:var(--border);--viz-accent:var(--accent);--viz-accent-text:var(--accent-foreground);--viz-accent-bg:var(--muted);--viz-warning:var(--warning);--blue:var(--chart-1);--green:var(--success);--orange:var(--warning);--yellow:var(--chart-3);--purple:var(--chart-4);--red:var(--destructive)}`

// Left off a page with its own background: one on <html> stops a <body> background filling the frame.
const themeCanvasCSS = `html{background:var(--background)}`

// recolorMarker marks a page written for a browser's white canvas (see
// writtenForWhiteCanvas). In dark theme the bootstrap checks the contrast the
// page actually shows and, when its text cannot be read on the theme's dark
// background, recolors what the page fixes.
const recolorMarker = `<style id="ao-recolor"></style>`

// themeVariables are the names a page styles against to follow the theme.
var themeVariables = func() map[string]bool {
	names := map[string]bool{}
	for _, css := range []string{defaultThemeCSS, baseCSS} {
		for _, match := range regexp.MustCompile(`(--[a-z0-9-]+):`).FindAllStringSubmatch(css, -1) {
			names[match[1]] = true
		}
	}
	return names
}()

var (
	// A text color the page fixes: the value's first word is captured.
	pageTextColor = regexp.MustCompile(`(?i)(?:^|[^-\w])color\s*:\s*(#|[a-z-]+)`)
	// Values that fix no color of the page's own.
	unfixedColors   = map[string]bool{"var": true, "inherit": true, "initial": true, "unset": true, "revert": true, "revert-layer": true, "currentcolor": true, "transparent": true, "canvastext": true}
	pageVariableUse = regexp.MustCompile(`(?i)var\(\s*(--[a-z0-9-]+)`)
	// A name the page declares, with any space CSS allows before the colon.
	pageVariableDeclaration = regexp.MustCompile(`(?i)(--[a-z0-9-]+)\s*:`)
	// Text that declares no style: scripts and comments.
	pageNotStyle = regexp.MustCompile(`(?is)<script\b.*?</script\s*>|/\*.*?\*/|<!--.*?-->`)
	// The page handles dark itself, or says which scheme it is drawn for.
	pageColorScheme = regexp.MustCompile(`(?i)color-scheme|light-dark\(`)
	// A background on the root or body itself, alone or compounded as in
	// body.dark (not on something inside it, as in body .card, on a pseudo-element,
	// or in a custom property), from a rule, an attribute, or a utility class.
	pageCanvas = regexp.MustCompile(`(?is)(?:(?:^|[\s,;}>])(?:html|body)|:root)(?:[.#][^\s,{}<>+~:\[]*|\[[^\]]*\]|:[\w-]+(?:\([^)]*\))?)*\s*(?:,[^{}<>]*)?\{(?:[^{}]*[;\s])?background(?:-color)?\s*:|<(?:html|body)\b[^>]*\b(?:bgcolor\s*=|style\s*=\s*["'](?:[^"']*[;\s])?background|class\s*=\s*["'][^"']*\bbg-)`)
)

func paintsOwnCanvas(page string) bool {
	return pageCanvas.MatchString(pageNotStyle.ReplaceAllString(page, " "))
}

// writtenForWhiteCanvas reports whether page was written for a browser's
// default white canvas rather than for the theme: it fixes text colors of its
// own, sets no page background, uses no theme variable, and does nothing about
// dark mode. On the theme's dark background such a page's dark text cannot be
// read. A page that sets no colors at all already follows the theme.
func writtenForWhiteCanvas(page string) bool {
	// A script may handle dark mode, so it is read for that and nothing else.
	if pageColorScheme.MatchString(page) {
		return false
	}
	if paintsOwnCanvas(page) {
		return false
	}
	page = pageNotStyle.ReplaceAllString(page, " ")
	// A name the page declares itself is its own variable, not the theme's.
	// Collected once: a page can use a variable many thousands of times.
	var declared map[string]bool
	for _, match := range pageVariableUse.FindAllStringSubmatch(page, -1) {
		// Custom property names are case-sensitive: --FOREGROUND is not --foreground.
		name := match[1]
		if !themeVariables[name] {
			continue
		}
		if declared == nil {
			declared = map[string]bool{}
			for _, declaration := range pageVariableDeclaration.FindAllStringSubmatch(page, -1) {
				declared[declaration[1]] = true
			}
		}
		if !declared[name] {
			return false
		}
	}
	for _, match := range pageTextColor.FindAllStringSubmatch(page, -1) {
		if !unfixedColors[strings.ToLower(match[1])] {
			return true
		}
	}
	return false
}

var (
	// A BOM, whitespace, and comments may precede the doctype. Anything inserted
	// before the doctype would drop the page into quirks mode.
	leadingDoctype = regexp.MustCompile(`(?is)^\x{FEFF}?(?:\s|<!--.*?-->)*<!doctype[^>]*>`)
	// A <meta> whose name attribute is exactly viewport, in any letter case.
	pageViewport = regexp.MustCompile(`(?i)<meta\s(?:[^>]*?\s)?name\s*=\s*(?:"viewport"|'viewport'|viewport[\s/>])`)
)

// ContentSecurityPolicy is the sandbox every served render runs in, wherever
// it is served from (the daemon's render route, the AO Cloud control plane's).
// Scripts run, but the page gets an opaque origin, so it is kept out of the
// app's session and storage and cannot call the server that serves it. No
// popups, no modals, no top navigation. No workers: a worker's requests carry
// no frame, so the desktop app's guard that keeps agent pages off the local
// network could not see them.
const ContentSecurityPolicy = "sandbox allow-scripts allow-forms; worker-src 'none'"

// maxFileNameChars caps a saved render's file name, in runes, before ".html".
const maxFileNameChars = 120

// FileName is the file a saved render is written to: the words of its title,
// split at whitespace, control characters, and characters a file system
// refuses. renderFileName in frontend/src/renderer/lib/render-frame.ts names
// it the same way, so U+FEFF, which JavaScript counts as whitespace, splits too.
func FileName(title string) string {
	words := strings.FieldsFunc(title, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r) || r == '\uFEFF' || strings.ContainsRune(`\/:*?"<>|`, r)
	})
	name := strings.Join(words, " ")
	if runes := []rune(name); len(runes) > maxFileNameChars {
		name = strings.TrimRight(string(runes[:maxFileNameChars]), " ")
	}
	if name == "" {
		name = "Page"
	}
	return name + ".html"
}

// Version names the bootstrap this build injects. The render route puts it in
// the ETag, so a page fetched before a daemon upgrade is not reused after it.
var Version = func() string {
	sum := sha256.Sum256([]byte(inject("") + recolorMarker))
	return hex.EncodeToString(sum[:])[:12]
}()

const (
	themeStyleOpen = `<style id="ao-theme">`
	// viewportMeta is the viewport AO adds to a page with none. Renders stored
	// before the bootstrap moved to serve time have it ahead of their block.
	viewportMeta = `<meta name="viewport" content="width=device-width, initial-scale=1">`
)

// Document is the page the render route serves for stored bytes. Renders are
// stored raw, but ones published before the bootstrap moved to serve time
// carry an earlier copy. That block is AO's own and contiguous: it starts
// with the theme style right after the doctype (and AO's viewport meta),
// where it was injected, and ends at the first </script>, because the
// bootstrap never contains one. It is replaced by the current bootstrap. The
// same markup anywhere else is the agent's, and stays.
func Document(stored []byte) []byte {
	page := string(stored)
	at := 0
	if loc := leadingDoctype.FindStringIndex(page); loc != nil {
		at = loc[1]
	}
	if strings.HasPrefix(page[at:], viewportMeta) {
		at += len(viewportMeta)
	}
	if strings.HasPrefix(page[at:], themeStyleOpen) {
		if end := strings.Index(page[at:], "</script>"); end >= 0 {
			page = page[:at] + page[at+end+len("</script>"):]
		}
	}
	return []byte(inject(page))
}

// inject places the theme style and bootstrap script ahead of the page's own
// markup. Right after the doctype the HTML parser opens the implied <head> for
// them; the page's own <html> start tag then only merges its attributes and its
// <head> start tag is ignored, so the page's styles and scripts still come
// after the bootstrap, with no HTML tokenizer (golang.org/x/net is not a
// dependency). The viewport meta follows the script, outside the block
// Document removes, so injecting twice yields the same document.
func inject(page string) string {
	var b strings.Builder
	b.WriteString(themeStyleOpen + defaultThemeCSS + `</style>`)
	css := baseCSS
	if !paintsOwnCanvas(page) {
		css += themeCanvasCSS
	}
	b.WriteString(`<style>` + css + `</style>`)
	if writtenForWhiteCanvas(page) {
		b.WriteString(recolorMarker)
	}
	b.WriteString(`<script>` + bootstrapScript + `</script>`)
	if !pageViewport.MatchString(page) {
		b.WriteString(viewportMeta)
	}
	if loc := leadingDoctype.FindStringIndex(page); loc != nil {
		return page[:loc[1]] + b.String() + page[loc[1]:]
	}
	return "<!doctype html>" + b.String() + page
}
