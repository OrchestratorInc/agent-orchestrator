package renderpage

import (
	"bytes"
	"regexp"
	"strings"
	"testing"
)

func TestInjectLandsAfterTheDoctype(t *testing.T) {
	cases := map[string]struct{ page, wantPrefix, wantSuffix string }{
		"doctype": {
			page:       "<!DOCTYPE html><html lang=\"en\"><head><title>x</title></head><body>b</body></html>",
			wantPrefix: "<!DOCTYPE html><style id=\"ao-theme\">",
			wantSuffix: "<html lang=\"en\"><head><title>x</title></head><body>b</body></html>",
		},
		"bom and comment before doctype": {
			page:       "\xef\xbb\xbf<!-- made by an agent -->\n<!doctype html><p>x</p>",
			wantPrefix: "\xef\xbb\xbf<!-- made by an agent -->\n<!doctype html><style id=\"ao-theme\">",
			wantSuffix: "<p>x</p>",
		},
		"no doctype": {
			page:       "<div>x</div>",
			wantPrefix: "<!doctype html><style id=\"ao-theme\">",
			wantSuffix: "<div>x</div>",
		},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			got := inject(tc.page)
			if !strings.HasPrefix(got, tc.wantPrefix) {
				t.Fatalf("prefix = %.160q", got)
			}
			if !strings.HasSuffix(got, tc.wantSuffix) {
				t.Fatalf("page body not preserved verbatim: %.160q", got[len(got)-min(len(got), 160):])
			}
			for _, want := range []string{`<meta name="viewport"`, "ui/notifications/size-changed", "ui/open-link", "ao/open-image", "--viz-series-1:var(--chart-1)", "--blue:var(--chart-1)"} {
				if !strings.Contains(got, want) {
					t.Errorf("bootstrap missing %q", want)
				}
			}
		})
	}
}

func TestInjectKeepsThePagesViewport(t *testing.T) {
	got := inject(`<!doctype html><meta name="viewport" content="width=500">`)
	if n := strings.Count(got, `name="viewport"`); n != 1 {
		t.Fatalf("viewport metas = %d, want the page's own only", n)
	}
}

func TestPageViewport(t *testing.T) {
	for page, want := range map[string]bool{
		`<meta name="viewport" content="width=device-width">`:        true,
		`<META charset="utf-8" Name='Viewport' content="width=600">`: true,
		"<meta\n  content=\"width=400\"\n  name=viewport>":           true,
		`<meta name=viewport/>`:                                      true,
		`<meta name="description" content="viewport">`:               false,
		`<meta data-name="viewport">`:                                false,
		`<meta name="viewport-fit">`:                                 false,
		`<metadata name="viewport">`:                                 false,
		`<p>name="viewport"</p>`:                                     false,
	} {
		if got := pageViewport.MatchString(page); got != want {
			t.Errorf("pageViewport(%q) = %v, want %v", page, got, want)
		}
	}
}

// The find engine is an ES module for the renderer but runs here as part of a
// classic script: any module syntax left after dropping its one export would
// be a syntax error that stops the whole bootstrap on every rendered page.
func TestInjectedFindEngineIsAClassicScript(t *testing.T) {
	if n := strings.Count(artifactFindJS, "export function createArtifactSearchEngine("); n != 1 {
		t.Fatalf("artifact_find.js declares createArtifactSearchEngine with export %d times, want 1", n)
	}
	module := regexp.MustCompile(`(?m)^\s*(export|import)\b|\bimport\s*\(|\bimport\.meta\b`)
	if loc := module.FindStringIndex(bootstrapScript); loc != nil {
		t.Fatalf("injected bootstrap keeps module syntax %q", bootstrapScript[loc[0]:loc[1]])
	}
	if !strings.Contains(bootstrapScript, "function createArtifactSearchEngine(") {
		t.Fatal("injected bootstrap lost the find engine")
	}
	if !strings.HasPrefix(bootstrapScript, "(function () {") || !strings.HasSuffix(bootstrapScript, "})();") {
		t.Fatal("find engine would be a global of every rendered page")
	}
	if !strings.Contains(inject(""), "<script>"+bootstrapScript+"</script>") {
		t.Fatal("inject does not serve the combined bootstrap")
	}
}

func TestBootstrapCannotCloseItsOwnElements(t *testing.T) {
	if strings.Contains(strings.ToLower(bootstrapScript), "</script") {
		t.Fatal("bootstrap script would end its own <script> element")
	}
	if strings.Contains(strings.ToLower(defaultThemeCSS+baseCSS), "</style") {
		t.Fatal("bootstrap CSS would end its own <style> element")
	}
}

// What PublishRender stored before the bootstrap moved to serve time: the
// optional viewport meta, then the theme style, base style, and script.
const earlierStoredPage = "<!doctype html>" +
	`<meta name="viewport" content="width=device-width, initial-scale=1">` +
	`<style id="ao-theme">:root{--old-theme:1}</style><style>html{--old-base:1}</style>` +
	`<script>/* old bootstrap */ s.replace(/[;{}<>]/g, "")</script>` +
	`<html lang="en"><body><p>chart</p><script>draw()</script></body></html>`

func TestDocumentReplacesAnEarlierBootstrap(t *testing.T) {
	got := string(Document([]byte(earlierStoredPage)))
	if n := strings.Count(got, `<style id="ao-theme">`); n != 1 {
		t.Fatalf("theme styles = %d, want 1: %.300q", n, got)
	}
	for _, old := range []string{"--old-theme", "--old-base", "old bootstrap"} {
		if strings.Contains(got, old) {
			t.Errorf("earlier bootstrap %q survived", old)
		}
	}
	if !strings.Contains(got, bootstrapJS) {
		t.Error("current bootstrap missing")
	}
	if n := strings.Count(got, `name="viewport"`); n != 1 {
		t.Errorf("viewport metas = %d, want 1", n)
	}
	if !strings.HasSuffix(got, `<html lang="en"><body><p>chart</p><script>draw()</script></body></html>`) {
		t.Errorf("page body not preserved: %q", got[len(got)-min(len(got), 160):])
	}
}

// Only the block right after the doctype is AO's; the same markup later in the
// page is the agent's own (a page about renders, say), and stays.
func TestDocumentKeepsTheThemeMarkupInThePagesOwnContent(t *testing.T) {
	page := "<!doctype html><p>Before</p><pre>&lt;style id=\"ao-theme\"&gt;</pre>" +
		`<script>const t = '<style id="ao-theme">';</script><p>After</p><script>draw()</script>`
	got := string(Document([]byte(page)))
	if !strings.HasSuffix(got, page[len("<!doctype html>"):]) {
		t.Fatalf("page content changed: %.400q", got)
	}
}

func TestDocumentIsIdempotent(t *testing.T) {
	for _, page := range []string{
		"<p>x</p>",
		"<!doctype html><p>x</p><script>go()</script>",
		`<!doctype html><meta name="viewport" content="width=500"><p>x</p>`,
		earlierStoredPage,
	} {
		once := Document([]byte(page))
		if twice := Document(once); !bytes.Equal(once, twice) {
			t.Errorf("Document(Document(%.40q)) differs from Document once:\n once=%.300q\ntwice=%.300q", page, once, twice)
		}
	}
	if got := string(Document([]byte("<p>x</p>"))); got != inject("<p>x</p>") {
		t.Errorf("a raw page should only be injected: %.200q", got)
	}
}

func TestVersionIsAShortDigestOfTheBootstrap(t *testing.T) {
	if !regexp.MustCompile(`^[0-9a-f]{12}$`).MatchString(Version) {
		t.Fatalf("Version = %q, want 12 hex chars", Version)
	}
}

func TestBootstrapStylesFullscreenAndScrollableFrames(t *testing.T) {
	// Fullscreen centers a width-capped top-level block (the page's own margins
	// win over this low-specificity rule) and shows the scrollbar; a scrollable
	// frame, AO's own field, shows the scrollbar alone.
	for _, want := range []string{
		`"body>*{margin-inline:auto}" + showScrollbar`,
		`showScrollbar = "html{scrollbar-width:auto}html::-webkit-scrollbar{display:block}"`,
		`scrollable ? showScrollbar : ""`,
		`"ao-display"`, `"fullscreen"`, ".displayMode", ".scrollable",
	} {
		if !strings.Contains(bootstrapJS, want) {
			t.Errorf("bootstrap missing %q", want)
		}
	}
}

func TestFileName(t *testing.T) {
	for title, want := range map[string]string{
		"Weekly spend":                         "Weekly spend.html",
		"CI <main>: p95 / p99 | \"flaky\"?":    "CI main p95 p99 flaky.html",
		"line one\r\nline two\x00\x7f":         "line one line two.html",
		"":                                     "Page.html",
		"  ***  ":                              "Page.html",
		"\ufeffBOM\ufefftitle\ufeff":           "BOM title.html",
		"nbsp\u00a0em\u2003space":              "nbsp em space.html",
		strings.Repeat("ab ", 50):              strings.TrimSpace(strings.Repeat("ab ", 40)) + ".html",
		strings.Repeat("ж", 125):               strings.Repeat("ж", 120) + ".html",
		strings.Repeat("z", 120) + " overflow": strings.Repeat("z", 120) + ".html",
	} {
		if got := FileName(title); got != want {
			t.Errorf("FileName(%q) = %q, want %q", title, got, want)
		}
	}
}

// A page with dark text of its own and no background was written for a white
// canvas; on the theme's dark background its text cannot be read, so it is
// marked for the bootstrap to recolor in dark theme.
func TestInjectMarksAPageWrittenForAWhiteCanvas(t *testing.T) {
	for _, tc := range []struct {
		name, page string
		want       bool
	}{
		{"fixed text color, no background", `<style>body{font:16px system-ui;color:#1f2937}.meta{color:#6b7280}</style><p>x</p>`, true},
		{"named text color", `<p style="color: navy">x</p>`, true},
		{"background only on a part of the page", `<style>h1{color:#111}.card-body,.tag{background:#fee2e2}body .x{background:#fff}</style>`, true},
		{"its own variable with a theme name", `<style>:root{--muted:#6b7280}p{color:var(--muted)}h1{color:#111}</style>`, true},
		{"its own variable, space before the colon", `<style>:root{--muted :#555}p{color:var(--muted)}h1{color:#111}</style>`, true},
		{"no colors at all", `<h1>Title</h1><p>x</p>`, false},
		{"color only in a comment", `<style>/* color:#111 */</style><!-- color: red --><p>Plain</p>`, false},
		{"color only in a script", `<p>Plain</p><script>draw({color: palette.primary, background: "x"})</script>`, false},
		{"background on a compound body selector", `<style>body.dark{background:#111}p{color:#eee}</style><body class="dark"><p>x</p>`, false},
		{"background on a compound root selector", `<style>html[data-mode=night],:root:not(.x){background:#111}p{color:#eee}</style>`, false},
		{"theme variable, declared only in another case", `<style>:root{--FOREGROUND:#555}p{color:var(--foreground)}h1{color:#79b0dc}</style>`, false},
		{"styled with the theme", `<style>h1{color:#79b0dc}p{color:var(--muted-foreground)}</style>`, false},
		{"visualize tokens", `<style>h1{color:#79b0dc}p{color:var(--viz-muted)}</style>`, false},
		{"color that fixes nothing", `<style>a{color:inherit}b{color:var(--mine)}i{border-color:#111;background-color:#eee}</style>`, false},
		{"its own page background", `<style>body{background:#0b0b0b;color:#eee}</style>`, false},
		{"background on html in a list", `<style>html, body{margin:0;background-color:#111}p{color:#eee}</style>`, false},
		{"background on the body tag", `<body style="margin:0;background:#111"><p style="color:#eee">x</p>`, false},
		{"utility class background", `<body class="min-h-screen bg-slate-950"><p style="color:#eee">x</p>`, false},
		{"handles dark itself", `<style>p{color:#111}@media (prefers-color-scheme: dark){p{color:#eee}}</style>`, false},
	} {
		got := inject("<!doctype html>" + tc.page)
		if has := strings.Contains(got, recolorMarker); has != tc.want {
			t.Errorf("%s: marked = %v, want %v", tc.name, has, tc.want)
		}
		if !strings.HasSuffix(got, tc.page) {
			t.Errorf("%s: page content changed", tc.name)
		}
	}
	// The marker sits in the block Document replaces, ahead of the bootstrap that reads it.
	got := inject(`<p style="color:#111">x</p>`)
	if marker, script := strings.Index(got, recolorMarker), strings.Index(got, "<script>"); marker < 0 || marker > script {
		t.Errorf("marker at %d, want before the bootstrap at %d", marker, script)
	}
	if once := Document([]byte(got)); !bytes.Equal(once, []byte(got)) {
		t.Error("Document changed an already marked page")
	}
}

func TestInjectLeavesTheCanvasToAPageWithItsOwnBackground(t *testing.T) {
	for _, page := range []string{
		`<!doctype html><style>body { background: #f7f1e8 }</style><main>hi</main>`,
		`<!doctype html><style>html{background-color:#fff}</style><p>hi</p>`,
		`<!doctype html><body class="bg-stone-50"><p>hi</p></body>`,
		`<!doctype html><style>body[data-x="a:b"]{background:white}</style><body data-x="a:b">Hi</body>`,
	} {
		if strings.Contains(inject(page), themeCanvasCSS) {
			t.Errorf("theme background painted over the page's own canvas: %q", page)
		}
	}
	for _, page := range []string{
		`<!doctype html><p style="color:#333">hi</p>`,
		`<!doctype html><style>body .card { background: #fff }</style><div class="card">hi</div>`,
		`<!doctype html><!-- body { background: red } --><p>hi</p>`,
		`<!doctype html><style>html{--background-color:red}</style><p>hi</p>`,
		`<!doctype html><style>body::before{background:red}</style><p>hi</p>`,
	} {
		if !strings.Contains(inject(page), themeCanvasCSS) {
			t.Errorf("page without its own background is missing the theme background: %q", page)
		}
	}
}
