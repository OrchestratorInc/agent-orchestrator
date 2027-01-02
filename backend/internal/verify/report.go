package verify

import (
	"encoding/base64"
	"html/template"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const (
	reportLogBytes  = 12 << 10
	maxInlineSheet  = 8 << 20
	reportFile      = "report.html"
	shortCommitSize = 10
)

// WriteReport writes the run's one-page report beside its files. It loads
// nothing from the network.
func WriteReport(outDir, title string, recipe Recipe, result *Result) error {
	result.Report = reportFile
	file, err := os.Create(filepath.Join(outDir, reportFile))
	if err != nil {
		return err
	}
	view := struct {
		*Result
		Title, ShortCommit, URL, Test, TestOutput string
		SheetData                                 template.URL
	}{Result: result, Title: title, ShortCommit: result.Commit, URL: recipe.URL, Test: recipe.Test}
	if len(view.ShortCommit) > shortCommitSize {
		view.ShortCommit = view.ShortCommit[:shortCommitSize]
	}
	if result.TestLog != "" {
		view.TestOutput = tail(filepath.Join(outDir, result.TestLog), reportLogBytes)
	}
	if result.Sheet != "" {
		if data, err := os.ReadFile(filepath.Join(outDir, result.Sheet)); err == nil && len(data) <= maxInlineSheet {
			view.SheetData = template.URL("data:image/png;base64," + base64.StdEncoding.EncodeToString(data)) //nolint:gosec // our own picture
		}
	}
	err = reportPage.Execute(file, view)
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	return err
}

// tail is the end of the file at path, from the start of a line.
func tail(path string, limit int64) string {
	file, err := os.Open(path) //nolint:gosec // a log this run wrote
	if err != nil {
		return ""
	}
	defer func() { _ = file.Close() }()
	cut := false
	if info, err := file.Stat(); err == nil && info.Size() > limit {
		_, _ = file.Seek(-limit, io.SeekEnd)
		cut = true
	}
	data, _ := io.ReadAll(io.LimitReader(file, limit))
	text := strings.ToValidUTF8(string(data), "?")
	if _, rest, ok := strings.Cut(text, "\n"); cut && ok {
		text = "...\n" + rest
	}
	return strings.TrimSpace(text)
}

var reportPage = template.Must(template.New("report").Parse(`{{define "with"}}{{range .}} + {{.Name}} at {{printf "%.10s" .Commit}}{{if .Local}} (not on origin){{end}}{{end}}{{end -}}
{{define "base"}}{{with .}}{{if .Problem}}, without the newest {{.Branch}} ({{.Problem}}){{else}} + {{.Branch}} at {{printf "%.10s" .Commit}}{{with .Day}} of {{.}}{{end}}{{end}}{{end}}{{end -}}
<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>{{.Title}}</title>
<style>
:root{color-scheme:light dark;--fg:#1b1c1f;--dim:#6a6d75;--line:#e2e3e7;--bg:#fff;--soft:#f6f6f8;--ok:#1a7f4b;--bad:#c0362c}
@media(prefers-color-scheme:dark){:root{--fg:#ececef;--dim:#9b9ea7;--line:#2d2f35;--bg:#141519;--soft:#1c1e23;--ok:#4cc38a;--bad:#ff7a70}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:32px 20px 56px}h1{font-size:22px;margin:0 0 4px}h2{font-size:15px;margin:28px 0 8px}
.state{font-weight:600}.ok{color:var(--ok)}.bad{color:var(--bad)}.dim{color:var(--dim)}
table{width:100%;border-collapse:collapse}td{padding:8px 0;border-top:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}td:last-child{text-align:right;white-space:nowrap;padding-left:12px}
video,img{width:100%;border:1px solid var(--line);border-radius:8px;background:var(--soft)}
pre{background:var(--soft);border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;font:12.5px/1.5 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
</style></head><body><main>
<h1>{{.Title}}</h1>
<div class="state {{if .OK}}ok{{else}}bad{{end}}">{{if .OK}}Passed{{else}}Failed{{end}}</div>
<div class="dim">{{if .Branch}}{{.Branch}} at {{end}}{{.ShortCommit}}{{template "base" .Base}}{{template "with" .With}}{{if .Dirty}}, with changes that are not committed{{end}}. {{if .Machine}}On another machine. {{end}}{{if .WithPerson}}Interactive mode enabled (--with-me). {{end}}{{.Finished}}</div>
{{range .Repos}}<div class="dim">With {{or .Repository .Name}}{{with .Branch}} {{.}}{{end}} at {{printf "%.10s" .Commit}}{{template "base" .Base}}{{template "with" .With}}{{if .Dirty}}, with changes that are not committed{{end}}</div>
{{end}}{{with .RecipeNote}}<p>{{.}}</p>
{{end}}<h2>Steps</h2>
<table>{{range .Steps}}<tr><td><span class="{{if .OK}}ok{{else}}bad{{end}}">{{if .OK}}&#10003;{{else}}&#10007;{{end}}</span> {{.Name}}{{if .Detail}}<br><span class="dim">{{.Detail}}</span>{{end}}</td><td class="dim">{{printf "%.1f" .Seconds}} s</td></tr>{{end}}</table>
{{if .OpenPorts}}<p class="bad">Other computers could reach port {{range $i, $port := .OpenPorts}}{{if $i}}, {{end}}{{$port}}{{end}} of the app while it ran.</p>
{{end}}<h2>{{if and .Video (not .Recording)}}Recording of the test{{else}}Video{{end}}</h2>
{{if and .Video (not .Recording)}}<p class="dim">Everything the browser showed, for checking. It is not a demo: it has no subtitles, and pages load and jump as fast as the test goes.</p>{{end}}
{{if .Video}}<video controls muted playsinline preload="metadata" src="{{.Video}}"></video>{{if .Recording}}<p class="dim">Waiting is cut and each subtitle is held long enough to read. <a href="{{.Recording}}">The whole recording</a></p>{{end}}{{else}}<p class="dim">No video: {{or .NoVideo "the run ended before the recording started"}}.{{if .Recording}} <a href="{{.Recording}}">The whole recording</a> also has what the test left out.{{end}}</p>{{end}}
{{if .SheetData}}<h2>Frames</h2><img alt="Frames of the video" src="{{.SheetData}}">{{end}}
{{if .TestOutput}}<h2>Test output</h2><pre>{{.TestOutput}}</pre>{{end}}
</main></body></html>
`))
