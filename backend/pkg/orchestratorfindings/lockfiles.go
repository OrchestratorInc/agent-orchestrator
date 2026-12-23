package orchestratorfindings

import (
	"encoding/json"
	"errors"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// Readers of lock files. A lock file is untrusted: a reader takes the names and versions, and an answer it does not
// understand is an error. The formats that are not JSON are written by programs, always in the same way, so reading them line
// by line is enough and keeps no tree of them in memory.

const (
	// maxFilePackages bounds the packages of one file, maxNesting how deep they are in each other, and maxPackageText a name
	// or version.
	maxFilePackages = 20_000
	maxNesting      = 100
	maxPackageText  = 300

	forRuntime     = "RUNTIME"
	forDevelopment = "DEVELOPMENT"
)

var (
	errStrange = errors.New("not a lock file of its kind")
	// errNotAll comes with the packages of a file that does not name those they bring in.
	errNotAll = errors.New("the file does not name all packages in use")
)

func (f *lockFormat) packages(content string) ([]listedPackage, error) {
	if !utf8.ValidString(content) || strings.Contains(content, "\n<<<<<<< ") {
		return nil, errStrange
	}
	found, err := f.read(content)
	if err != nil && !errors.Is(err, errNotAll) {
		return nil, err
	}
	found = slices.DeleteFunc(found, func(p listedPackage) bool { return p.Name == "" || isLocal(p.version) })
	if len(found) > maxFilePackages {
		return nil, ErrTooLarge
	}
	for i := range found {
		found[i].Ecosystem = f.ecosystem
		if len(found[i].Name) > maxPackageText || len(found[i].version) > maxPackageText {
			return nil, errStrange
		}
	}
	return unique(found), err
}

// isLocal reports that a package is a folder of the repository itself.
func isLocal(version string) bool {
	return slices.ContainsFunc([]string{"file:", "link:", "portal:", "workspace:"}, func(kind string) bool { return strings.HasPrefix(version, kind) })
}

func scopeOf(development bool) string {
	if development {
		return forDevelopment
	}
	return forRuntime
}

// markIndirect marks the packages that direct leaves out, when it has any.
func markIndirect(packages []listedPackage, direct map[string]bool) {
	for i := range packages {
		packages[i].indirect = len(direct) > 0 && !direct[packages[i].Name]
	}
}

// npmAlias is the package behind a version such as "npm:parser@1.0.0".
func npmAlias(name, version string) (string, string) {
	if alias, ok := strings.CutPrefix(version, "npm:"); ok {
		if i := strings.LastIndex(alias, "@"); i > 0 {
			return alias[:i], alias[i+1:]
		}
	}
	return name, version
}

func readNPM(content string) ([]listedPackage, error) {
	type nested struct {
		Version      string
		Dev          bool
		Dependencies map[string]nested
	}
	var lock struct {
		LockfileVersion int
		Packages        map[string]struct {
			Name, Version                                       string
			Dev, Link                                           bool
			Dependencies, DevDependencies, OptionalDependencies map[string]string
		}
		Dependencies map[string]nested
	}
	if err := json.Unmarshal([]byte(content), &lock); err != nil {
		return nil, err
	}
	if lock.LockfileVersion == 0 && lock.Dependencies == nil {
		return nil, errStrange
	}
	var out []listedPackage
	const folder = "node_modules/"
	direct := map[string]bool{}
	for at, p := range lock.Packages {
		if !strings.Contains(at, folder) {
			for _, names := range []map[string]string{p.Dependencies, p.DevDependencies, p.OptionalDependencies} {
				for name := range names {
					direct[name] = true
				}
			}
		}
	}
	for _, at := range slices.Sorted(maps.Keys(lock.Packages)) {
		p, i := lock.Packages[at], strings.LastIndex(at, folder)
		if i < 0 || p.Link {
			continue
		}
		// The folder can have another name than the package in it.
		name := at[i+len(folder):]
		found := listedPackage{depPackage: depPackage{Name: name}, version: p.Version, scope: scopeOf(p.Dev), indirect: len(direct) > 0 && !direct[name]}
		if p.Name != "" {
			found.Name = p.Name
		}
		out = append(out, found)
	}
	if lock.Packages != nil {
		return out, nil
	}
	var walk func(packages map[string]nested, depth int) error
	walk = func(packages map[string]nested, depth int) error {
		if depth > maxNesting {
			return errStrange
		}
		for _, name := range slices.Sorted(maps.Keys(packages)) {
			p := packages[name]
			found := listedPackage{scope: scopeOf(p.Dev)}
			found.Name, found.version = npmAlias(name, p.Version)
			out = append(out, found)
			if err := walk(p.Dependencies, depth+1); err != nil {
				return err
			}
		}
		return nil
	}
	return out, walk(lock.Dependencies, 0)
}

var (
	// pnpm writes "/parser/1.0.0_react@17.0.0", "/parser@1.0.0(react@17.0.0)" and, since version 9, "parser@1.0.0".
	pnpmOldKey = regexp.MustCompile(`^/((?:@[^/@]+/)?[^/@]+)[/@]([^(_]+)`)
	pnpmKey    = regexp.MustCompile(`^((?:@[^/@]+/)?[^/@]+)@([^(]+)`)
)

func pnpmPackage(key string) listedPackage {
	for _, form := range []*regexp.Regexp{pnpmOldKey, pnpmKey} {
		if m := form.FindStringSubmatch(key); m != nil {
			return listedPackage{depPackage: depPackage{Name: m[1]}, version: m[2]}
		}
	}
	return listedPackage{version: key}
}

// pnpmGraph has what each package asks for, as pnpm writes it since version 9 instead of saying what is for development only.
type pnpmGraph struct {
	asksFor map[string][]string
	// asked is what the projects ask for at run time.
	asked []string
}

// node is the key of a package in the graph. The version of an alias has the name of the package, and is the key.
func (g *pnpmGraph) node(name, version string) string {
	if plain, _, _ := strings.Cut(version, "("); strings.LastIndex(plain, "@") > 0 {
		return version
	}
	return name + "@" + version
}

// mark tells apart what is in use at run time and what only for development.
func (g *pnpmGraph) mark(packages []listedPackage) {
	seen, atRunTime, whole := map[string]bool{}, map[string]bool{}, true
	for next := g.asked; len(next) > 0; {
		node := next[len(next)-1]
		next = next[:len(next)-1]
		if seen[node] {
			continue
		}
		seen[node] = true
		asksFor, ok := g.asksFor[node]
		whole = whole && ok
		// What follows the "(" is which other packages it runs with.
		key, _, _ := strings.Cut(node, "(")
		atRunTime[key] = true
		next = append(next, asksFor...)
	}
	for i := range packages {
		if p := &packages[i]; atRunTime[p.id] {
			p.scope = forRuntime
		} else if whole {
			p.scope = forDevelopment
		}
	}
}

func readPNPM(content string) ([]listedPackage, error) {
	var out []listedPackage
	direct, graph := map[string]bool{}, pnpmGraph{asksFor: map[string][]string{}}
	groups := []string{"dependencies", "devDependencies", "optionalDependencies"}
	top, group, name, known := "", "", "", false
	for line := range strings.Lines(content) {
		indent, key, value := yamlPair(line)
		// A project of a workspace has its groups under "importers", and a single one at the top.
		inner := indent
		if top == "importers" {
			inner -= 4
		}
		switch {
		case key == "":
		case indent == 0:
			top, group = key, key
			known = known || key == "lockfileVersion"
		case top == "packages" && indent == 2:
			out = append(out, pnpmPackage(key))
			out[len(out)-1].id = key
		case top == "packages" && indent == 4 && len(out) > 0:
			switch p := &out[len(out)-1]; {
			case key == "dev":
				p.scope = scopeOf(value == "true")
			case key == "name":
				p.Name = value
			case key == "version" && !isLocal(p.version):
				p.version = value
			}
		case top == "snapshots" && indent == 2:
			name, graph.asksFor[key] = key, nil
		case top == "snapshots" && indent == 4, top == "importers" && inner == 0:
			group = key
		case !slices.Contains(groups, group):
		case top == "snapshots" && indent == 6 && !isLocal(value):
			graph.asksFor[name] = append(graph.asksFor[name], graph.node(key, value))
		case top == "snapshots":
		case inner == 2:
			name, direct[key], direct[pnpmPackage(value).Name] = key, true, true
		case inner == 4 && key == "version":
			direct[pnpmPackage(value).Name] = true
			if group != "devDependencies" && !isLocal(value) {
				graph.asked = append(graph.asked, graph.node(name, value))
			}
		}
	}
	if !known {
		return nil, errStrange
	}
	if len(graph.asksFor) > 0 {
		graph.mark(out)
	}
	for i := range out {
		out[i].id = ""
	}
	markIndirect(out, direct)
	return out, nil
}

// yamlPair reads one line such as "  'a: b': c".
func yamlPair(line string) (indent int, key, value string) {
	text := strings.TrimLeft(line, " ")
	indent, text = len(line)-len(text), strings.TrimSpace(text)
	if text != "" && (text[0] == '\'' || text[0] == '"') {
		if end := strings.IndexByte(text[1:], text[0]); end >= 0 {
			return indent, text[1 : end+1], strings.Trim(text[end+2:], `: '"`)
		}
	}
	key, value, _ = strings.Cut(text+" ", ": ")
	return indent, strings.TrimSpace(key), strings.Trim(value, ` '"`)
}

func readYarn(content string) ([]listedPackage, error) {
	if !strings.Contains(content, "# yarn lockfile v1") && !strings.Contains(content, "__metadata:") {
		return nil, errStrange
	}
	var out []listedPackage
	for line := range strings.Lines(content) {
		if version, ok := strings.CutPrefix(line, "  version"); ok && len(out) > 0 {
			if p := &out[len(out)-1]; !isLocal(p.version) {
				p.version = strings.Trim(version, ": \"\r\n")
			}
			continue
		}
		// An entry starts with what was asked for, such as `"parser@^1.0.0", parser@^1.1.0:` or `? "parser@npm:^1.0.0"`.
		asked, _, _ := strings.Cut(strings.Trim(strings.TrimPrefix(line, "? "), ": \"\r\n"), ",")
		if asked == "" || strings.HasPrefix(line, " ") || strings.HasPrefix(line, "#") {
			continue
		}
		name, version, ok := strings.Cut(asked[1:], "@")
		if !ok {
			// The file's own entry, whose version must not go to the package before it.
			out = append(out, listedPackage{})
			continue
		}
		var p listedPackage
		p.Name, p.version = npmAlias(asked[:1]+name, strings.Trim(version, `"`))
		out = append(out, p)
	}
	return out, nil
}

func readGoMod(content string) ([]listedPackage, error) {
	var out []listedPackage
	var replaced [][]string
	block, version, isModule := "", "", false
	for line := range strings.Lines(content) {
		line, comment, _ := strings.Cut(line, "//")
		words := strings.Fields(strings.ReplaceAll(line, `"`, ""))
		switch {
		case len(words) == 0:
			continue
		case block == "" && len(words) == 2 && words[1] == "(":
			block = words[0]
			continue
		case words[0] == ")":
			block = ""
			continue
		case block != "":
			words = append([]string{block}, words...)
		}
		switch {
		case words[0] == "module":
			isModule = true
		case words[0] == "go" && len(words) == 2:
			version = words[1]
		case words[0] == "require" && len(words) == 3:
			out = append(out, listedPackage{depPackage: depPackage{Name: words[1]}, version: words[2], indirect: strings.HasPrefix(strings.TrimSpace(comment), "indirect")})
		case words[0] == "replace":
			replaced = append(replaced, words[1:])
		}
	}
	if !isModule {
		return nil, errStrange
	}
	for _, words := range replaced {
		// "old => new v1.2.3" or "old v1.0.0 => new v1.2.3", where new can also be a folder, which has no version.
		i := slices.Index(words, "=>")
		if i < 1 || len(words) < i+2 {
			return nil, errStrange
		}
		for j := range out {
			if p := &out[j]; p.Name == words[0] && (i == 1 || p.version == words[1]) {
				if p.version = "file:"; len(words) == i+3 {
					p.Name, p.version = words[i+1], words[i+2]
				}
			}
		}
	}
	if version == "" || compareVersions(version, "1.17") < 0 {
		return out, errNotAll
	}
	return out, nil
}

// madeFromAll is in a requirements file that a program wrote with everything the project uses. pip wants a hash for every
// package as soon as one has it.
var madeFromAll = regexp.MustCompile(`(?i)autogenerated by|--hash=`)

var requirement = regexp.MustCompile(`^([A-Za-z0-9][\w.-]*)\s*(?:\[[^\]]*\])?\s*((?:[=<>!~@(][^;]*)?)(?:;|$)`)

func readRequirements(content string) ([]listedPackage, error) {
	var out []listedPackage
	for line := range strings.Lines(strings.NewReplacer("\\\r\n", " ", "\\\n", " ").Replace(content)) {
		line, _, _ = strings.Cut(line, "#")
		line, _, _ = strings.Cut(line, " --")
		// A line can also be an option, a file or an address.
		if m := requirement.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
			version := strings.TrimSpace(m[2])
			if exact := strings.TrimSpace(strings.TrimLeft(version, "=")); strings.HasPrefix(version, "==") && exactVersion.MatchString(exact) {
				version = exact
			}
			out = append(out, listedPackage{depPackage: depPackage{Name: m[1]}, version: version})
		}
	}
	if !madeFromAll.MatchString(content) {
		return out, errNotAll
	}
	return out, nil
}

// tomlPackages reads the name, version and source of each [[package]].
func tomlPackages(content string) ([]map[string]string, error) {
	var out []map[string]string
	inside := false
	for line := range strings.Lines(content) {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "[") {
			if inside = line == "[[package]]"; inside {
				out = append(out, map[string]string{})
			}
			continue
		}
		if key, value, ok := strings.Cut(line, " = "); ok && inside && slices.Contains([]string{"name", "version", "source"}, key) {
			out[len(out)-1][key] = strings.Trim(value, `"`)
		}
	}
	if out == nil && !strings.Contains(content, "package = []") {
		return nil, errStrange
	}
	return out, nil
}

func readTOML(content string, isOwn func(source string) bool) ([]listedPackage, error) {
	packages, err := tomlPackages(content)
	var out []listedPackage
	for _, p := range packages {
		if !isOwn(p["source"]) {
			out = append(out, listedPackage{depPackage: depPackage{Name: p["name"]}, version: p["version"]})
		}
	}
	return out, err
}

func readPoetry(content string) ([]listedPackage, error) {
	return readTOML(content, func(string) bool { return false })
}

func readUV(content string) ([]listedPackage, error) {
	return readTOML(content, func(source string) bool {
		kind := strings.Trim(source, "{ ")
		return strings.HasPrefix(kind, "editable") || strings.HasPrefix(kind, "virtual") || strings.HasPrefix(kind, "directory")
	})
}

func readCargo(content string) ([]listedPackage, error) {
	return readTOML(content, func(source string) bool { return source == "" })
}

func readPipfile(content string) ([]listedPackage, error) {
	type packages map[string]struct{ Version string }
	var lock struct {
		Meta             map[string]any `json:"_meta"`
		Default, Develop packages
	}
	if err := json.Unmarshal([]byte(content), &lock); err != nil {
		return nil, err
	}
	if lock.Meta == nil {
		return nil, errStrange
	}
	var out []listedPackage
	for i, group := range []packages{lock.Default, lock.Develop} {
		for _, name := range slices.Sorted(maps.Keys(group)) {
			out = append(out, listedPackage{depPackage: depPackage{Name: name}, version: strings.TrimPrefix(group[name].Version, "=="), scope: scopeOf(i == 1)})
		}
	}
	return out, nil
}

func readGemfile(content string) ([]listedPackage, error) {
	var out []listedPackage
	var direct map[string]bool
	section := ""
	for line := range strings.Lines(content) {
		text := strings.TrimSpace(line)
		switch indent := len(line) - len(strings.TrimLeft(line, " ")); {
		case text == "":
		case indent == 0:
			if section = text; section == "DEPENDENCIES" {
				direct = map[string]bool{}
			}
		case section == "DEPENDENCIES" && indent == 2:
			name, _, _ := strings.Cut(text, " ")
			direct[strings.TrimSuffix(name, "!")] = true
		case (section == "GEM" || section == "GIT") && indent == 4:
			name, version, _ := strings.Cut(strings.TrimSuffix(text, ")"), " (")
			// What follows a "-" is the platform.
			version, _, _ = strings.Cut(version, "-")
			out = append(out, listedPackage{depPackage: depPackage{Name: name}, version: version})
		}
	}
	if direct == nil {
		return nil, errStrange
	}
	markIndirect(out, direct)
	return out, nil
}

func readComposer(content string) ([]listedPackage, error) {
	type packages []struct{ Name, Version string }
	var lock struct {
		Packages    packages
		PackagesDev packages `json:"packages-dev"`
	}
	if err := json.Unmarshal([]byte(content), &lock); err != nil {
		return nil, err
	}
	if lock.Packages == nil {
		return nil, errStrange
	}
	var out []listedPackage
	for i, group := range []packages{lock.Packages, lock.PackagesDev} {
		for _, p := range group {
			out = append(out, listedPackage{depPackage: depPackage{Name: p.Name}, version: p.Version, scope: scopeOf(i == 1)})
		}
	}
	return out, nil
}
