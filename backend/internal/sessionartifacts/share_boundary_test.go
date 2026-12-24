package sessionartifacts

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

// The daemon never publishes a link; the CLI's share commands make private links only and never share them.
func TestShareLinksFromTheBackendArePrivate(t *testing.T) {
	_, here, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot locate the backend source")
	}
	backend := filepath.Join(filepath.Dir(here), "..", "..")
	shareCommands := filepath.Join(backend, "internal", "cli", "artifact_share.go")
	forbidden := []string{"/me/artifact-shares", "artifact-shares/uploads", "artifact-shares/finalize", "/artifacts/share", "shareSessionArtifact", "cloudShare:"}
	err := filepath.WalkDir(backend, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if name := entry.Name(); name == "node_modules" || name == "testdata" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") || path == shareCommands {
			return nil
		}
		source, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, needle := range forbidden {
			if strings.Contains(string(source), needle) {
				t.Errorf("%s names %q: only `ao artifact share` publishes, and only private links", path, needle)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	source, err := os.ReadFile(shareCommands)
	if err != nil {
		t.Fatal(err)
	}
	for _, access := range regexp.MustCompile(`"access":\s*([^,}\n]+)`).FindAllStringSubmatch(string(source), -1) {
		if value := strings.TrimSpace(access[1]); value != "sessionartifacts.ShareAccessRestricted" && value != "share.access()" {
			t.Errorf("the share commands send access %s: they make restricted links only", value)
		}
	}
	if sent, private := strings.Count(string(source), `"access": sessionartifacts.ShareAccessRestricted`), strings.Count(string(source), `"privateOnly": true`); sent != 2 || private != sent {
		t.Errorf("the share commands send restricted access %d times and privateOnly %d times: both publishes must send both", sent, private)
	}
	if regexp.MustCompile(`\["(access|emails|teamIds|workspace|privateOnly)"\]\s*=`).MatchString(string(source)) {
		t.Error("the share commands set a link's access, grants or privateOnly outside the two publish bodies")
	}
	for _, needle := range []string{"http.MethodPatch", `"emails":`, `"teamIds":`, `"workspace":`} {
		if strings.Contains(string(source), needle) {
			t.Errorf("the share commands name %s: only the user changes who a link opens for", needle)
		}
	}
	for _, line := range strings.Split(string(source), "\n") {
		if strings.Contains(line, "/grants") && !strings.Contains(line, "http.MethodGet") {
			t.Errorf("the share commands change a link's grants: %s", strings.TrimSpace(line))
		}
	}
}
