package domain

import (
	"strings"
	"testing"
)

func TestArtifactContentCategory(t *testing.T) {
	for path, want := range map[string]string{
		"report.html":     "html",
		"docs/Plan.MD":    "markdown",
		"shots/a.png":     "image",
		"rows.csv":        "csv",
		"rows.TSV":        "csv",
		"notes.txt":       "text",
		"server.log":      "log",
		"data.json":       "json",
		"events.jsonl":    "json",
		"config.yaml":     "yaml",
		"ci.yml":          "yaml",
		"feed.xml":        "xml",
		"Cargo.toml":      "toml",
		"deck.pdf":        "pdf",
		"clip.mov":        "video",
		"brief.docx":      "document",
		"OLD.DOC":         "document",
		"notes.odt":       "document",
		"sales.XLSX":      "spreadsheet",
		"budget.xls":      "spreadsheet",
		"plan.ods":        "spreadsheet",
		"Deck.PPTX":       "presentation",
		"talk.ppt":        "presentation",
		"pitch.odp":       "presentation",
		"letter.rtf":      "text",
		"src/main.go":     "code",
		"App.TSX":         "code",
		"fix.patch":       "code",
		"run.sh":          "code",
		"style.css":       "code",
		"query.sql":       "code",
		"eda.ipynb":       "notebook",
		"site.zip":        "archive",
		"logs.tar.gz":     "archive",
		"notes.weird-ext": "other",
		"brand.icon":      "other",
		"Makefile":        "no_extension",
		".env":            "no_extension",
	} {
		got := ArtifactContentCategory(path)
		if got != want {
			t.Errorf("ArtifactContentCategory(%q) = %q, want %q", path, got, want)
		}
		if !ValidArtifactContentCategory(got) {
			t.Errorf("ArtifactContentCategory(%q) = %q, which ValidArtifactContentCategory refuses", path, got)
		}
	}
	for _, hostile := range []string{"", "HTML", "/Users/alice/a.html", "png", "docx", "Document", "JSON", "yml", "tsv", "py", "ipynb", "zip", "Bundle"} {
		if ValidArtifactContentCategory(hostile) {
			t.Errorf("ValidArtifactContentCategory(%q) = true", hostile)
		}
	}
}

func TestArtifactExtensionsBelongToOneCategory(t *testing.T) {
	seen := map[string]string{}
	for category, extensions := range artifactExtensionGroups {
		if !ValidArtifactContentCategory(category) {
			t.Errorf("category %q is not in ValidArtifactContentCategory", category)
		}
		for _, extension := range strings.Fields(extensions) {
			if other, ok := seen[extension]; ok {
				t.Errorf("extension %q is in both %q and %q", extension, other, category)
			}
			seen[extension] = category
		}
	}
}

func TestArtifactSizeBucket(t *testing.T) {
	for size, want := range map[int64]string{
		0: "xs", 10*1024 - 1: "xs", 10 * 1024: "s", 100*1024 - 1: "s", 100 * 1024: "m",
		1024*1024 - 1: "m", 1024 * 1024: "l", 10*1024*1024 - 1: "l", 10 * 1024 * 1024: "xl",
	} {
		if got := ArtifactSizeBucket(size); got != want || !ValidArtifactSizeBucket(got) {
			t.Errorf("ArtifactSizeBucket(%d) = %q, want %q", size, got, want)
		}
	}
	if ValidArtifactSizeBucket("2048") {
		t.Error("ValidArtifactSizeBucket accepted a byte count")
	}
}

func TestArtifactSource(t *testing.T) {
	for _, tc := range []struct {
		kind      SessionKind
		requested RequestedOutput
		want      string
	}{
		{KindWorker, RequestedOutputArtifact, "artifacts_tab"},
		{KindWorker, "", "worker"},
		{KindOrchestrator, "", "orchestrator"},
	} {
		if got := ArtifactSource(tc.kind, tc.requested); got != tc.want || !ValidArtifactSource(got) {
			t.Errorf("ArtifactSource(%q, %q) = %q, want %q", tc.kind, tc.requested, got, tc.want)
		}
	}
	if !ValidArtifactRegisterFailure(ArtifactRegisterSessionNotFound) {
		t.Error("refused session_not_found")
	}
	if ValidArtifactSource("mer-1") || ValidArtifactRegisterFailure("ARTIFACT_PATH_OUTSIDE_DIR") {
		t.Error("accepted a value outside the vocabulary")
	}
}
