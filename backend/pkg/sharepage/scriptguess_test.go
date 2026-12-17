package sharepage

import (
	"reflect"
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
