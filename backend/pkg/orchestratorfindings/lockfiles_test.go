package orchestratorfindings

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
)

func lockFormatOf(t *testing.T, file string) *lockFormat {
	t.Helper()
	i := slices.IndexFunc(lockFormats, func(f lockFormat) bool { return isNamed(file, f.file) })
	if i < 0 {
		t.Fatalf("no format for %s", file)
	}
	return &lockFormats[i]
}

// The recorded cases under findingstest/scans have a whole file of each format.
func TestLockFileDetails(t *testing.T) {
	for name, tc := range map[string]struct {
		file, content string
		want          []string
		notAll        bool
	}{
		"pnpm 6 to 8": {"pnpm-lock.yaml", "lockfileVersion: '6.0'\ndependencies:\n  '@acme/a':\n    specifier: ^1\n    version: 1.0.0(b@2.0.0)\n  short:\n    specifier: npm:c@3\n    version: /c@3.0.0\n" +
			"packages:\n\n  /@acme/a@1.0.0(b@2.0.0):\n    resolution: {integrity: x}\n    dev: false\n\n  /b@2.0.0:\n    dev: true\n\n  /c@3.0.0:\n    dev: false\n\n  file:ours:\n    name: ours\n    version: 9.0.0\n    dev: false\n",
			[]string{"@acme/a 1.0.0 RUNTIME", "b 2.0.0 DEVELOPMENT indirect", "c 3.0.0 RUNTIME"}, false},
		"pnpm 9 that misses a package": {"pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      a:\n        specifier: ^1\n        version: 1.0.0\n    devDependencies:\n      b:\n        specifier: ^1\n        version: 1.0.0\n" +
			"packages:\n\n  a@1.0.0:\n    resolution: {integrity: x}\n\n  b@1.0.0:\n    resolution: {integrity: x}\n\nsnapshots:\n\n  a@1.0.0:\n    dependencies:\n      c: 1.0.0\n    transitivePeerDependencies:\n      - b\n\n  b@1.0.0: {}\n",
			[]string{"a 1.0.0 RUNTIME", "b 1.0.0"}, false},
		"pnpm 9 in circles": {"pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters:\n  .:\n    optionalDependencies:\n      a:\n        specifier: npm:@acme/a\n        version: '@acme/a@1.0.0(b@1.0.0)'\n    devDependencies:\n      c:\n        specifier: ^1\n        version: 1.0.0\n" +
			"packages:\n  '@acme/a@1.0.0':\n    resolution: {integrity: x}\n  b@1.0.0:\n    resolution: {integrity: x}\n  c@1.0.0:\n    resolution: {integrity: x}\nsnapshots:\n  '@acme/a@1.0.0(b@1.0.0)':\n    dependencies:\n      b: 1.0.0\n      ours: link:../ours\n  b@1.0.0:\n    optionalDependencies:\n      short: '@acme/a@1.0.0(b@1.0.0)'\n  c@1.0.0:\n    dependencies:\n      b: 1.0.0\n",
			[]string{"@acme/a 1.0.0 RUNTIME", "b 1.0.0 RUNTIME indirect", "c 1.0.0 DEVELOPMENT"}, false},
		"pnpm without packages":     {"pnpm-lock.yaml", "lockfileVersion: '9.0'\r\n\r\nimporters:\r\n\r\n  .: {}\r\n", nil, false},
		"npm without packages":      {"package-lock.json", `{"name":"web","lockfileVersion":3,"packages":{"":{"name":"web"}}}`, nil, false},
		"the same twice":            {"package-lock.json", `{"lockfileVersion":3,"packages":{"node_modules/a":{"version":"1.0.0"},"node_modules/b/node_modules/a":{"version":"1.0.0"}}}`, []string{"a 1.0.0 RUNTIME"}, false},
		"an alias of npm 6":         {"package-lock.json", `{"lockfileVersion":1,"dependencies":{"short":{"version":"npm:@acme/a@1.0.0"}}}`, []string{"@acme/a 1.0.0 RUNTIME"}, false},
		"yarn with a strange entry": {"yarn.lock", "# yarn lockfile v1\n\na@1:\n  version \"1.0.0\"\n\nstrange:\n  version \"2.0.0\"\n", []string{"a 1.0.0"}, false},
		"yarn on Windows":           {"yarn.lock", "# yarn lockfile v1\r\n\r\n\"a@>= 1.0.0, < 2\", a@^1.1.0:\r\n  version \"1.1.0\"\r\n", []string{"a 1.1.0"}, false},
		"yarn's patched ones":       {"yarn.lock", "__metadata:\n  version: 8\n\n\"a@patch:a@npm%3A1.0.0#~/x.patch\":\n  version: 1.0.0\n\n\"ours@portal:../ours\":\n  version: 0.0.0-use.local\n", []string{"a 1.0.0"}, false},
		"go.mod replacements": {"go.mod", "module \"acme\" // the web\ngo 1.24\nrequire (\n\ta.test/a v1.0.0 // indirect; needed\n\ta.test/b v1.0.0\n\ta.test/c v1.0.0\n)\nreplace (\n\ta.test/b v0.9.0 => a.test/x v1.0.0\n\ta.test/c v1.0.0 => ../c\n)\nexclude a.test/a v0.1.0\n",
			[]string{"a.test/a v1.0.0 indirect", "a.test/b v1.0.0"}, false},
		"requirements in a folder":    {"requirements/base.txt", "a===1.0.0\nb[x,y] >= 1 , < 2\n-e ./ours\nhttps://a.test/c.whl\n./d.whl\nd==1.0,!=1.1 # why\n", []string{"a 1.0.0", "b >= 1 , < 2", "d ==1.0,!=1.1"}, true},
		"poetry without packages":     {"poetry.lock", "package = []\n\n[metadata]\nlock-version = \"2.0\"\n", nil, false},
		"cargo from git":              {"Cargo.lock", "[[package]]\nname = \"a\"\nversion = \"1.0.0\"\nsource = \"git+https://github.com/acme/a#0057852\"\n", []string{"a 1.0.0"}, false},
		"uv's own packages":           {"uv.lock", "[[package]]\nname = \"a\"\nversion = \"1.0.0\"\nsource = { virtual = \"tools\" }\n\n[[package]]\nname = \"b\"\nversion = \"1.0.0\"\nsource = { git = \"https://a.test/b\" }\n", []string{"b 1.0.0"}, false},
		"gems from git":               {"Gemfile.lock", "GIT\n  remote: https://a.test/a.git\n  specs:\n    a (1.0.0.rc1)\n      b (>= 1)\n\nGEM\n  specs:\n    b (1.0.0)\n\nDEPENDENCIES\n  a!\n", []string{"a 1.0.0.rc1", "b 1.0.0 indirect"}, false},
		"requirements of pip-compile": {"requirements.txt", "# This file is autogenerated by pip-compile with Python 3.12\na==1.0.0\n    # via b\n", []string{"a 1.0.0"}, false},
		"requirements with hashes":    {"requirements.txt", "a==1.0.0 \\\r\n    --hash=sha256:aa\r\n", []string{"a 1.0.0"}, false},
		"no requirements but prose":   {"requirements-notes.txt", "This is a note.\nSee https://a.test.\n", nil, true},
	} {
		found, err := lockFormatOf(t, tc.file).packages(tc.content)
		if errors.Is(err, errNotAll) != tc.notAll || (err != nil && !tc.notAll) {
			t.Errorf("%s: %v", name, err)
		}
		var got []string
		for _, p := range found {
			line := p.Name + " " + p.version
			if p.scope != "" {
				line += " " + p.scope
			}
			if p.indirect {
				line += " indirect"
			}
			got = append(got, line)
		}
		if !slices.Equal(got, tc.want) {
			t.Errorf("%s:\n%q, want\n%q", name, got, tc.want)
		}
	}
}

func TestLockFilesAreUntrusted(t *testing.T) {
	deep := strings.Repeat(`{"dependencies":{"a":`, maxNesting+2) + `{}` + strings.Repeat(`}}`, maxNesting+2)
	var many, large strings.Builder
	for i := range maxFilePackages + 1 {
		fmt.Fprintf(&many, "a%d==1.0.0\n", i)
	}
	large.WriteString(strings.Repeat("a", maxPackageText+1) + "==1.0.0\n")
	for name, tc := range map[string]struct {
		file, content string
		want          error
	}{
		"npm 6, nested too deep":  {"package-lock.json", deep, errStrange},
		"npm, nested without end": {"package-lock.json", `{"packages":` + strings.Repeat(`{"a":`, 100_000), nil},
		"too many packages":       {"requirements.txt", many.String(), ErrTooLarge},
		"a name without end":      {"requirements.txt", large.String(), errStrange},
		"a name that is no text":  {"requirements.txt", "a\xff==1.0.0\n", errStrange},
		"a merge conflict":        {"requirements.txt", "a==1.0.0\n<<<<<<< HEAD\nb==1.0.0\n", errStrange},
	} {
		found, err := lockFormatOf(t, tc.file).packages(tc.content)
		if err == nil || len(found) > 0 || (tc.want != nil && !errors.Is(err, tc.want)) {
			t.Errorf("%s: %d packages and %v, want %v", name, len(found), err, tc.want)
		}
	}
	for _, format := range lockFormats {
		if strings.HasPrefix(format.file, "requirements") {
			continue
		}
		for _, content := range []string{"", "{}", "[]", "null", "0", "\n\n", "<html>a@1:</html>", "version https://git-lfs.github.com/spec/v1\nsize 1\n"} {
			if found, err := format.packages(content); err == nil {
				t.Errorf("%s with %q: %v, want an error", format.file, content, found)
			}
		}
	}
}

func FuzzLockFiles(f *testing.F) {
	for _, content := range []string{"", "'", "\"a@", "@", "? \"@", "  version", "lockfileVersion:\npackages:\n  'a", "module a\nreplace => b\nreplace a => ", "[[package]]\nname = ", "DEPENDENCIES\n  \nGEM\n     (", "# yarn lockfile v1\n@:\n  version:", "a == \\\n1"} {
		f.Add(content)
	}
	f.Fuzz(func(t *testing.T, content string) {
		for i := range lockFormats {
			found, _ := lockFormats[i].packages(content)
			for _, p := range found {
				if p.Name == "" || len(p.Name) > maxPackageText || len(p.version) > maxPackageText {
					t.Errorf("%s: %+v", lockFormats[i].file, p)
				}
			}
		}
	})
}

func TestFilesOfARepository(t *testing.T) {
	var folder repoFile
	if err := json.Unmarshal([]byte(`{"path":"go.mod","type":"tree"}`), &folder); err != nil || folder.Path != "" {
		t.Errorf("a folder is a file: %+v, %v", folder, err)
	}
	for file, want := range map[string]bool{
		"package-lock.json": true, "a/b/go.mod": true, "requirements-dev.txt": true, "a/requirements/dev.txt": true, "requirements.in": false, "docs/notes.txt": false,
		"go.sum": false, "a/pom.xml": true, "app/build.gradle.kts": true, "Web.csproj": true, "package.json": true, "my-package.json": false, ".github/workflows/ci.yml": true,
	} {
		in, err := json.Marshal(map[string]string{"path": file, "type": "blob", "sha": "1"})
		if err != nil {
			t.Fatal(err)
		}
		var got repoFile
		if err := json.Unmarshal(in, &got); err != nil || (got.Path != "") != want {
			t.Errorf("%s: %+v, %v", file, got, err)
		}
	}
}
