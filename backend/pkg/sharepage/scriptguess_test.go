package sharepage

import (
	"encoding/json"
	"fmt"
	"os"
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

func TestScriptGuessesSharedCases(t *testing.T) {
	raw, err := os.ReadFile("testdata/script_guesses.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name    string   `json:"name"`
		JS      string   `json:"js"`
		Guesses []string `json:"guesses"`
		Loads   []string `json:"loads"`
	}
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	for _, test := range cases {
		t.Run(test.Name, func(t *testing.T) {
			found, loaded := scriptGuesses(test.JS)
			guesses, loads := []string{}, []string{}
			for _, guess := range found {
				guesses = append(guesses, guess.url)
			}
			for _, path := range loaded {
				loads = append(loads, path.Shown)
			}
			if !reflect.DeepEqual(guesses, test.Guesses) || !reflect.DeepEqual(loads, test.Loads) {
				t.Fatalf("guesses = %q, loads = %q, want %q, %q", guesses, loads, test.Guesses, test.Loads)
			}
		})
	}
}

func TestScanReadsScriptsWhole(t *testing.T) {
	const script = "const n = 'logo'; i.src = `icons/${n}.png`;"
	for name, page := range map[string]string{
		"Latin-1 text":            "<script>var a = '" + strings.Repeat("\xe9", 40) + "';" + script + "</SCRIPT>",
		"letters that shrink":     "<script>var a = '" + strings.Repeat("İ", 60) + "';" + script + "</script>",
		"letters that grow":       "<script>var a = '" + strings.Repeat("Ⱥ", 60) + "';" + script + "</script>",
		"comment marks in a page": "<script><!--\n" + script + "\n//--></script>",
		"comment marks in text":   "<script>const a = '<!--';" + script + "const b = '-->';</script>",
		"Babel":                   `<script type="text/babel">` + script + "</script>",
	} {
		files, _, _ := Scan("index.html", page)
		if !slices.ContainsFunc(files, func(file File) bool { return file.Served == "icons/logo.png" }) {
			t.Errorf("%s: files = %+v", name, files)
		}
	}
	if files, _, _ := Scan("index.html", "<!-- <script>"+script+"</script> -->"); len(files) != 0 {
		t.Errorf("commented-out script: files = %+v", files)
	}
}

func TestScriptGuessesNearestNamesFirst(t *testing.T) {
	var library strings.Builder
	for i := range 3 * MaxScriptGuesses {
		fmt.Fprintf(&library, "x(%q);", fmt.Sprintf("word%d", i))
	}
	guesses, loaded := scriptGuesses(library.String() + "y(`other/${z}.png`); const n = 'logo'; i.src = `icons/${n}.png`;")
	found := slices.ContainsFunc(guesses, func(guess scriptGuess) bool { return guess.url == "icons/logo.png" })
	if !found || len(guesses) > MaxScriptGuesses {
		t.Fatalf("found = %v among %d guesses", found, len(guesses))
	}
	report := NewGuessReport(loaded)
	if got := report.Skipped(); !reflect.DeepEqual(got, []Skip{{Reference: "icons/….png", Reason: SkipLimit}}) {
		t.Fatalf("nothing found: skipped = %+v", got)
	}
	report.Found(File{Patterns: []string{"icons/….png"}})
	if got := report.Skipped(); len(got) != 0 {
		t.Fatalf("found: skipped = %+v", got)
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
		want := min(test.count, MaxScriptGuesses)
		for i, file := range files[:want] {
			if !strings.HasPrefix(file.Served, "photos/") {
				t.Fatalf("files[%d] = %s, want a photo", i, file.Served)
			}
		}
		if paths[0] != (ScriptPath{Shown: "photos/…", Cut: test.cut}) {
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

func TestScanReportsWholeNamesPastTheLimit(t *testing.T) {
	var script strings.Builder
	for i := range MaxBareGuesses + 1 {
		fmt.Fprintf(&script, "'p%d.png',", i)
	}
	last := fmt.Sprintf("p%d.png", MaxBareGuesses)
	page := "<script>[" + script.String() + "]</script>"
	_, _, paths := Scan("index.html", page)
	if got := NewGuessReport(paths).Skipped(); !reflect.DeepEqual(got, []Skip{{Reference: last, Reason: SkipLimit}}) {
		t.Errorf("skipped = %+v", got)
	}
	_, _, paths = Scan("index.html", `<img src="`+last+`">`+page)
	if got := NewGuessReport(paths).Skipped(); len(got) != 0 {
		t.Errorf("named in the markup too: skipped = %+v", got)
	}
}
