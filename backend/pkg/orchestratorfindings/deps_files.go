package orchestratorfindings

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"path"
	"slices"
	"strings"
	"time"
)

// The third source: the lock files on the default branch, for a repository whose packages GitHub does not list. Many have
// their dependency graph off.

const (
	// maxLockFiles bounds the files read of one repository.
	maxLockFiles = 20
	// keptRequests and keptTime are what reading files leaves for asking about the packages in them.
	keptRequests = 25
	keptTime     = 20 * time.Second
)

// otherCode are folders with the lock files of other projects, and testFolders those with files that nothing runs with.
var (
	otherCode   = []string{"node_modules", "vendor"}
	testFolders = []string{"testdata", "fixtures", "__fixtures__", "examples"}
)

// lockFormat is a kind of file that names the versions in use.
type lockFormat struct {
	// file is a pattern for the end of the path.
	file, ecosystem string
	read            func(content string) ([]listedPackage, error)
}

var lockFormats = []lockFormat{
	{"package-lock.json", "NPM", readNPM},
	{"npm-shrinkwrap.json", "NPM", readNPM},
	{"pnpm-lock.yaml", "NPM", readPNPM},
	{"yarn.lock", "NPM", readYarn},
	{"go.mod", "GO", readGoMod},
	{"requirements*.txt", "PIP", readRequirements},
	{"requirements/*.txt", "PIP", readRequirements},
	{"poetry.lock", "PIP", readPoetry},
	{"uv.lock", "PIP", readUV},
	{"Pipfile.lock", "PIP", readPipfile},
	{"Cargo.lock", "RUST", readCargo},
	{"Gemfile.lock", "RUBYGEMS", readGemfile},
	{"composer.lock", "COMPOSER", readComposer},
}

// manifests ask for packages without the versions in use. A lock file of the same ecosystem beside them or further up has those.
var manifests = map[string]string{
	"package.json": "NPM", "pyproject.toml": "PIP", "Pipfile": "PIP", "setup.py": "PIP", "Cargo.toml": "RUST", "Gemfile": "RUBYGEMS", "composer.json": "COMPOSER",
}

// unsupported are kinds of project whose files this scan does not read.
var unsupported = []struct{ file, name, ecosystem string }{
	{".github/workflows/*.y*ml", "GitHub Actions", "ACTIONS"},
	{"build.gradle*", "Gradle", "MAVEN"}, {"pom.xml", "Maven", "MAVEN"}, {"build.sbt", "sbt", "MAVEN"},
	{"*.csproj", "NuGet", "NUGET"}, {"*.fsproj", "NuGet", "NUGET"}, {"*.vbproj", "NuGet", "NUGET"}, {"packages.config", "NuGet", "NUGET"},
	{"Package.swift", "Swift", "SWIFT"}, {"bun.lock*", "Bun", "NPM"}, {"deno.lock", "Deno", "NPM"}, {"pdm.lock", "PDM", "PIP"},
	{"mix.exs", "Mix", "ERLANG"}, {"pubspec.yaml", "Dart", "PUB"},
}

func isNamed(file, pattern string) bool {
	parts := strings.Split(file, "/")
	ok, err := path.Match(pattern, strings.Join(parts[max(0, len(parts)-1-strings.Count(pattern, "/")):], "/"))
	return ok && err == nil
}

// repoFile is a file that says something about dependencies. Any other one is empty.
type repoFile struct {
	Path, SHA string
	// format is how to read a lock file, and kind the index in unsupported, or -1.
	format *lockFormat
	kind   int
}

// UnmarshalJSON keeps nothing of files the scan has no use for: a repository can have a hundred thousand.
func (f *repoFile) UnmarshalJSON(b []byte) error {
	var in struct{ Path, SHA, Type string }
	if err := json.Unmarshal(b, &in); err != nil {
		return err
	}
	found := repoFile{Path: in.Path, SHA: in.SHA, kind: -1}
	if i := slices.IndexFunc(lockFormats, func(l lockFormat) bool { return isNamed(in.Path, l.file) }); i >= 0 {
		found.format = &lockFormats[i]
	}
	for i, kind := range unsupported {
		if isNamed(in.Path, kind.file) {
			found.kind = i
		}
	}
	*f = repoFile{}
	if in.Type == "blob" && (found.format != nil || found.kind >= 0 || manifests[path.Base(in.Path)] != "") {
		*f = found
	}
	return nil
}

func (f repoFile) in(folders []string) bool {
	return slices.ContainsFunc(strings.Split(path.Dir(f.Path), "/"), func(folder string) bool { return slices.Contains(folders, folder) })
}

// readFiles reads which packages the lock files name, since why says that GitHub does not list them.
func (s *depScan) readFiles(ctx context.Context, why string) error {
	var tree struct {
		Truncated bool
		Tree      []repoFile
	}
	_, err := s.GitHub.Get(ctx, "/repos/"+s.repo+"/git/trees/HEAD", url.Values{"recursive": {"1"}}, &tree)
	switch {
	case errors.Is(err, ErrRequestLimit) || endsScan(ctx, err):
		return err
	case errors.Is(err, ErrTooLarge):
		s.gap("The list of the files of " + s.repo + " is too large to check here.")
	case err != nil:
		s.gap(why + ", and GitHub gave neither a list of its packages nor its files, so its dependencies were not checked. " + s.switchOn())
	default:
		return s.readTree(ctx, tree.Tree, tree.Truncated)
	}
	return nil
}

func (s *depScan) readTree(ctx context.Context, tree []repoFile, truncated bool) error {
	if truncated {
		s.gap(s.repo + " has more files than GitHub lists at once, so some of its lock files may have been missed.")
	}
	s.listed, s.fromFiles = []listedPackage{}, true
	var broken, large, unpinned, left []repoFile
	var partial []string
	leftWhy := ""
	files := s.lockFiles(tree)
	for i, file := range files {
		deadline, limited := ctx.Deadline()
		if i == maxLockFiles {
			leftWhy = fmt.Sprintf("were not read, because one scan reads %d of a repository, the nearest to its root first", maxLockFiles)
		} else if s.requestsLeft() <= keptRequests || (limited && time.Until(deadline) < keptTime) {
			leftWhy = "were not read, because the scan had no time or requests left for them"
		}
		if leftWhy != "" {
			left = files[i:]
			break
		}
		// GitHub gives the content in base64, which is what a []byte is in JSON.
		var blob struct{ Content []byte }
		_, err := s.GitHub.Get(ctx, "/repos/"+s.repo+"/git/blobs/"+file.SHA, nil, &blob)
		if endsScan(ctx, err) {
			return err
		}
		var found []listedPackage
		if err == nil {
			found, err = file.format.packages(string(blob.Content))
		}
		switch {
		case errors.Is(err, ErrTooLarge):
			large = append(large, file)
		case err != nil && !errors.Is(err, errNotAll):
			broken = append(broken, file)
		case len(found) > 0 && !slices.ContainsFunc(found, func(p listedPackage) bool { return exactVersion.MatchString(p.version) }):
			unpinned = append(unpinned, file)
			continue
		case err != nil && len(found) > 0:
			partial = append(partial, CleanText(file.Path, 80))
		}
		for _, p := range found {
			p.file = file.Path
			s.listed = append(s.listed, p)
		}
	}
	s.gapForFiles(broken, "could not be read, so what is in them was not checked")
	s.gapForFiles(large, "are too large to check here")
	s.gapForFiles(unpinned, "name no exact versions, so the versions in use are not known")
	s.gapForFiles(left, leftWhy)
	if len(partial) > 0 {
		s.result.Skipped = append(s.result.Skipped, fmt.Sprintf("%s (packages brought in by others, which these files do not name: %s)", s.repo, listed(partial, maxNamed)))
	}
	return nil
}

// switchOn tells how to get a better source.
func (s *depScan) switchOn() string {
	return "An administrator can switch on the dependency graph and Dependabot alerts at " + s.page("settings/security_analysis") + "."
}

// gapForFiles adds one sentence about files, for each of their ecosystems.
func (s *depScan) gapForFiles(files []repoFile, what string) {
	names, ecosystems := make([]string, 0, len(files)), make([]string, 0, len(files))
	for _, file := range files {
		names = append(names, CleanText(file.Path, 80))
		ecosystem := manifests[path.Base(file.Path)]
		if file.format != nil {
			ecosystem = file.format.ecosystem
		}
		ecosystems = append(ecosystems, ecosystem)
	}
	for _, ecosystem := range unique(ecosystems) {
		s.gapForEcosystem(ecosystem, fmt.Sprintf("In %s, these files %s: %s.", s.repo, what, listed(names, maxNamed)))
	}
}

func (s *depScan) gapForEcosystem(ecosystem, why string) {
	s.gapFor(strings.ToLower(ecosystem)+":", why)
	s.gapFor(lessUrgent, why)
}

// lockFiles returns the lock files to read, the nearest to the root first, and reports what they cannot tell.
func (s *depScan) lockFiles(tree []repoFile) []repoFile {
	slices.SortFunc(tree, func(a, b repoFile) int {
		return cmp.Or(strings.Count(a.Path, "/")-strings.Count(b.Path, "/"), strings.Compare(a.Path, b.Path))
	})
	// locked has the folders with a lock file, each with the ecosystem.
	locked := map[[2]string]bool{}
	var locks, open, tests []repoFile
	var kinds, ecosystems []string
	for _, file := range tree {
		folder := path.Dir(file.Path)
		switch {
		case file.Path == "", file.in(otherCode):
		case file.in(testFolders):
			if file.format != nil {
				tests = append(tests, file)
			}
		case file.kind >= 0:
			kind := unsupported[file.kind]
			kinds, ecosystems = append(kinds, kind.name), append(ecosystems, kind.ecosystem)
			locked[[2]string{kind.ecosystem, folder}] = true
		case file.format != nil:
			locks = append(locks, file)
			locked[[2]string{file.format.ecosystem, folder}] = true
		default:
			open = append(open, file)
		}
	}
	open = slices.DeleteFunc(open, func(file repoFile) bool {
		for folder := path.Dir(file.Path); ; folder = path.Dir(folder) {
			if locked[[2]string{manifests[path.Base(file.Path)], folder}] {
				return true
			}
			if folder == "." {
				return false
			}
		}
	})
	s.gapForFiles(open, "have no lock file, so the versions in use are not known")
	names := unique(slices.Clone(kinds))
	for _, ecosystem := range unique(ecosystems) {
		s.gapForEcosystem(ecosystem, fmt.Sprintf("This scan cannot read files of these kinds: %s. Those dependencies of %s were not checked. %s",
			listed(slices.Clone(names), len(names)), s.repo, s.switchOn()))
	}
	if len(tests) > 0 {
		s.result.Skipped = append(s.result.Skipped, fmt.Sprintf("%s (%s in folders for tests or examples)", s.repo, count(len(tests), "lock file")))
	}
	if len(locks)+len(open)+len(kinds)+len(tests) == 0 {
		s.result.Skipped = append(s.result.Skipped, s.repo+" (no dependency files that this scan knows)")
	}
	return locks
}
