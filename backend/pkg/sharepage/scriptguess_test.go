package sharepage

import (
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// Like the sidebar prototype in #8614: most images are put on the page by a script, from names in its data.
const builtPage = "<img src=\"sidebar-options/ao-mascot.svg\">\n<script>\n" +
	"const PROJECTS = { landing: { logo: \"org-vercel.png\" }, docs: { logo: \"org-gone.png\" } };\n" +
	"const AGENTS = { claude: \"claude-code.svg\" };\n" +
	"const mark = (p) => `<img src=\"sidebar-options/${p.logo}\">`;\n" +
	"const agent = (a) => `<img src=\"sidebar-options/${AGENTS[a]}\">`;\n" +
	"team.innerHTML = [5].map((n) => `<img src=\"photos/person-${n}.jpg\">`).join(\"\");\n" +
	"</script>\n<script type=\"text/plain\">const notRun = `<img src=\"plain/${x}\">`; \"plain/a.png\"</script>"

func TestFilesGuessesScriptBuiltPaths(t *testing.T) {
	files, skipped := Files("proto/index.html", builtPage)
	if len(skipped) != 0 {
		t.Fatalf("skipped = %+v", skipped)
	}
	var markup []string
	guessed := map[string][]string{}
	for _, file := range files {
		if file.Guessed {
			guessed[file.Served] = file.Patterns
		} else {
			markup = append(markup, file.Served)
		}
	}
	if !reflect.DeepEqual(markup, []string{"sidebar-options/ao-mascot.svg"}) {
		t.Fatalf("markup files = %v", markup)
	}
	for _, served := range []string{"sidebar-options/org-vercel.png", "sidebar-options/org-gone.png", "sidebar-options/claude-code.svg"} {
		if !reflect.DeepEqual(guessed[served], []string{"sidebar-options/…"}) {
			t.Fatalf("guess %s = %v (all: %v)", served, guessed[served], guessed)
		}
	}
	// A bare name is guessed beside the page too; a script that doesn't run is not read.
	if _, ok := guessed["org-vercel.png"]; !ok {
		t.Fatalf("bare guess missing: %v", guessed)
	}
	if _, ok := guessed["plain/a.png"]; ok {
		t.Fatalf("guessed from a script that doesn't run: %v", guessed)
	}

	_, _, paths := Scan("proto/index.html", builtPage)
	report := NewGuessReport(paths)
	report.Found(File{Patterns: []string{"sidebar-options/…"}})
	want := []Skip{{Reference: "photos/person-….jpg", Reason: SkipScriptPath}}
	if got := report.Skipped(); !reflect.DeepEqual(got, want) {
		t.Fatalf("Skipped = %+v", got)
	}
}

func TestScriptGuessesStayInThePagesFolder(t *testing.T) {
	js := "const urls = [\"https://cdn.example/a.png\", \"../up.png\", \"/abs.png\", \"data.json\"]; img.src = `${base}/${name}`; const route = `users/${id}`;"
	guesses, loaded := scriptGuesses(js)
	if len(guesses) != 0 || len(loaded) != 0 {
		t.Fatalf("guesses = %+v, loaded = %v", guesses, loaded)
	}
	guesses, loaded = scriptGuesses(`const icon = new Image(); icon.src = "icons/" + kind; const k = "star.svg";`)
	if !reflect.DeepEqual(loaded, []ScriptPath{{Shown: "icons/…"}}) || len(guesses) != 2 || guesses[0].url != "icons/star.svg" {
		t.Fatalf("guesses = %+v, loaded = %v", guesses, loaded)
	}
}

func TestScriptGuessesSingleQuotedConcatenation(t *testing.T) {
	guesses, loaded := scriptGuesses(`img.src = 'icons/' + kind; const k = 'star.svg';`)
	if !reflect.DeepEqual(loaded, []ScriptPath{{Shown: "icons/…"}}) || len(guesses) != 2 || guesses[0].url != "icons/star.svg" {
		t.Fatalf("guesses = %+v, loaded = %v", guesses, loaded)
	}
}

func TestScriptGuessesNeverClimbOutEscaped(t *testing.T) {
	for _, name := range []string{`%2e%2e/private.png`, `%2E%2E%2fprivate.png`, `..%5cprivate.png`, `%zz.png`} {
		if guessable(name) {
			t.Fatalf("guessable(%q)", name)
		}
	}
	if !guessable("my%20photo.png") {
		t.Fatal("an escaped space is a name")
	}
}

func TestFilesKeepsAGuesssPatternsOnAFileThePageNames(t *testing.T) {
	page := "<img src=\"icons/logo.png\"><script>const names = ['logo.png']; img.src = `icons/${name}`;</script>"
	files, _ := Files("index.html", page)
	var logo *File
	for i := range files {
		if files[i].Served == "icons/logo.png" {
			if logo != nil {
				t.Fatalf("listed twice: %+v", files)
			}
			logo = &files[i]
		}
	}
	if logo == nil || logo.Guessed || !reflect.DeepEqual(logo.Patterns, []string{"icons/…"}) {
		t.Fatalf("icons/logo.png = %+v", logo)
	}
	_, _, paths := Scan("index.html", page)
	report := NewGuessReport(paths)
	report.Found(*logo)
	if got := report.Skipped(); len(got) != 0 {
		t.Fatalf("Skipped = %+v", got)
	}
}

func TestScriptGuessesRefuseQueriesAndLongParts(t *testing.T) {
	for _, name := range []string{"notes.md?x.png", "data.json#a.svg"} {
		if guessable(name) {
			t.Fatalf("guessable(%q)", name)
		}
	}
	guesses, loaded := scriptGuesses("const n = 'a.png'; img.src = `" + strings.Repeat("d", 201) + "/${n}`;")
	if len(loaded) != 0 || len(guesses) != 1 || guesses[0].url != "a.png" {
		t.Fatalf("guesses = %+v, loaded = %v", guesses, loaded)
	}
}

func TestFilesMergesTheBuiltPathsOfAGuessSpelledTwice(t *testing.T) {
	page := "<script>const a = 'icons/logo.png'; const b = '%6cogo.png'; img.src = 'icons/' + b;</script>"
	files, _ := Files("index.html", page)
	var logo []File
	for _, file := range files {
		if file.Served == "icons/logo.png" {
			logo = append(logo, file)
		}
	}
	if len(logo) != 1 || !logo[0].Guessed || !reflect.DeepEqual(logo[0].Patterns, []string{"icons/…"}) {
		t.Fatalf("icons/logo.png = %+v", logo)
	}
}

func TestScriptGuessesFromBuiltPaths(t *testing.T) {
	for _, test := range []struct{ name, js, url, shown string }{
		{"concatenated ending", `const n = ['logo']; i.src = 'icons/' + n[0] + '.png'`, "icons/logo.png", "icons/….png"},
		{"concatenated call", `i.src = "icons/" + pick(a, "b") + ".png"; const n = "logo"`, "icons/logo.png", "icons/….png"},
		{"markup in strings", `el.innerHTML = '<img src="icons/' + n + '.png">'; const n = "logo"`, "icons/logo.png", "icons/….png"},
		{"compact JSON", `const n={"My App":"x.png"};i.src="icons/"+n`, "icons/x.png", "icons/…"},
		{"link tag", "h.innerHTML = `<link rel=\"icon\" href=\"icons/${n}\">`; const n = 'x.png'", "icons/x.png", "icons/…"},
	} {
		t.Run(test.name, func(t *testing.T) {
			guesses, loaded := scriptGuesses(test.js)
			found := slices.ContainsFunc(guesses, func(guess scriptGuess) bool {
				return guess.url == test.url && slices.Contains(guess.patterns, test.shown)
			})
			if !found || !slices.Contains(loaded, ScriptPath{Shown: test.shown}) {
				t.Fatalf("guesses = %+v, loaded = %v", guesses, loaded)
			}
		})
	}
}

func TestScriptGuessesTakeNoLinkForALoadedFile(t *testing.T) {
	for _, js := range []string{"el.innerHTML = `<a href=\"docs/${slug}\">`", `location.href = 'docs/' + slug`, `a.setAttribute("href", "docs/" + slug)`} {
		if _, loaded := scriptGuesses(js); len(loaded) != 0 {
			t.Errorf("%s: loaded = %v", js, loaded)
		}
	}
}

func TestScanFillsLargeGalleriesAndSaysWhenItStops(t *testing.T) {
	gallery := func(count int) string {
		var names strings.Builder
		for i := range count {
			fmt.Fprintf(&names, "%q,", fmt.Sprintf("p%d.jpg", i))
		}
		return "<script>const all = [" + names.String() + "]</script><script>i.src = `photos/${x}`</script>"
	}
	for _, test := range []struct {
		count int
		cut   bool
	}{{300, false}, {MaxScriptGuesses + 1, true}} {
		files, _, paths := Scan("index.html", gallery(test.count))
		for i := range min(test.count, MaxScriptGuesses) {
			if want := fmt.Sprintf("photos/p%d.jpg", i); files[i].Served != want {
				t.Fatalf("files[%d] = %s, want %s", i, files[i].Served, want)
			}
		}
		if !reflect.DeepEqual(paths, []ScriptPath{{Shown: "photos/…", Cut: test.cut}}) {
			t.Fatalf("%d names: paths = %+v", test.count, paths)
		}
	}
}

func TestScanMarksGuessedVideos(t *testing.T) {
	files, _, _ := Scan("index.html", `<script>const n='a.mp4'; v.src='clips/'+n</script>`)
	if len(files) == 0 || files[0].Served != "clips/a.mp4" || !files[0].Video {
		t.Fatalf("files = %+v", files)
	}
	_, skipped, paths := Scan("index.html", `<video src="clips/a.mp4"></video><script>const n='a.mp4'; v.src='clips/'+n</script>`)
	if got := append(skipped, NewGuessReport(paths).Skipped()...); !reflect.DeepEqual(got, []Skip{{Reference: "clips/a.mp4", Reason: SkipVideo}}) {
		t.Fatalf("skipped = %+v", got)
	}
}
