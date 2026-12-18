package pagecomments

import (
	"strings"
	"testing"
)

func TestScriptsCanBeServedInline(t *testing.T) {
	for name, source := range map[string]string{"Core": Core, "Script": Script} {
		if strings.Contains(strings.ToLower(source), "</script") {
			t.Fatalf("%s contains a closing script tag", name)
		}
	}
}

func TestCoreDeclaresOnlyTheFactory(t *testing.T) {
	if !strings.Contains(Core, "function createCommentMode(notify, zoomOf) {") {
		t.Fatal("Core does not declare createCommentMode(notify, zoomOf)")
	}
	if !strings.HasPrefix(Script, "(function () {\n") || !strings.HasSuffix(Script, "\n})();") {
		t.Fatal("Script is not wrapped in one function")
	}
}

func TestVersionNamesTheScript(t *testing.T) {
	if len(Version) != 12 {
		t.Fatalf("Version = %q, want 12 hex characters", Version)
	}
}
