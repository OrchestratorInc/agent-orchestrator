package sharepage

import (
	"reflect"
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

	paths := ScriptPaths(builtPage)
	if !reflect.DeepEqual(paths, []string{"sidebar-options/…", "photos/person-….jpg"}) {
		t.Fatalf("ScriptPaths = %v", paths)
	}
	included := []File{{Served: "sidebar-options/org-vercel.png", Guessed: true, Patterns: []string{"sidebar-options/…"}}}
	want := []Skip{{Reference: "photos/person-….jpg", Reason: SkipScriptPath}}
	if got := UnfilledScriptPaths(paths, included); !reflect.DeepEqual(got, want) {
		t.Fatalf("UnfilledScriptPaths = %+v", got)
	}
}

func TestScriptGuessesStayInThePagesFolder(t *testing.T) {
	js := "const urls = [\"https://cdn.example/a.png\", \"../up.png\", \"/abs.png\", \"data.json\"]; img.src = `${base}/${name}`; const route = `users/${id}`;"
	guesses, loaded := scriptGuesses(js)
	if len(guesses) != 0 || len(loaded) != 0 {
		t.Fatalf("guesses = %+v, loaded = %v", guesses, loaded)
	}
	guesses, loaded = scriptGuesses(`const icon = new Image(); icon.src = "icons/" + kind; const k = "star.svg";`)
	if !reflect.DeepEqual(loaded, []string{"icons/…"}) || len(guesses) != 2 || guesses[1].url != "icons/star.svg" {
		t.Fatalf("guesses = %+v, loaded = %v", guesses, loaded)
	}
}

func TestScriptGuessesSingleQuotedConcatenation(t *testing.T) {
	guesses, loaded := scriptGuesses(`img.src = 'icons/' + kind; const k = 'star.svg';`)
	if !reflect.DeepEqual(loaded, []string{"icons/…"}) || len(guesses) != 2 || guesses[1].url != "icons/star.svg" {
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
	if got := UnfilledScriptPaths(ScriptPaths(page), []File{*logo}); len(got) != 0 {
		t.Fatalf("UnfilledScriptPaths = %+v", got)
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

func TestPageGuessingSharesOneBudget(t *testing.T) {
	page := "<script>" + strings.Repeat("`${x}`;", MaxScriptBuiltPaths) + "</script>" +
		"<script>const n = 'a.png'; img.src = `icons/${n}`;</script>"
	if paths := ScriptPaths(page); len(paths) != 0 {
		t.Fatalf("ScriptPaths = %v", paths)
	}
}
