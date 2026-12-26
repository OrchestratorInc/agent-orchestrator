package orchestratorpolicy

import (
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// here is the folder a command writes to when it names none.
var here = value{text: ".", known: true}

// fileWriters check the files a command changes, by its name.
var fileWriters map[string]func(*scan, []value)

func init() {
	every := func(valued ...string) func(*scan, []value) {
		return func(s *scan, args []value) { s.writeAll(operands(args, valued...)) }
	}
	// into writes its last operand or the folder -t names. follows is set for a
	// command that writes through a symlink already in that folder, and merges for
	// one that always copies whole folders.
	into := func(follows, merges bool) func(*scan, []value) {
		return func(s *scan, args []value) {
			ops := operands(args, "-t", "--target-directory", "-m", "-o", "-g", "-e", "--exclude", "--include", "--rsh")
			target, ok := flagValue(args, "-t", "--target-directory")
			switch {
			case ok:
			case len(ops) == 0:
				return
			case len(ops) == 1:
				target = here
			default:
				target, ops = ops[len(ops)-1], ops[:len(ops)-1]
				if remotePath(target.text) {
					return
				}
			}
			if merges || short(args, "r") || short(args, "R") || short(args, "a") || long(args, "--recursive", "--archive", "--parents", "--relative") {
				s.merge(target)
			} else {
				s.write(target)
			}
			if follows {
				s.writeInto(target, ops)
			}
		}
	}
	// recursive checks everything under the operands when one of flags is given.
	recursive := func(skip int, flags string) func(*scan, []value) {
		return func(s *scan, args []value) {
			ops := operands(args)
			ops = ops[min(skip, len(ops)):]
			if strings.ContainsFunc(flags, func(flag rune) bool { return short(args, string(flag)) }) || long(args, "--recursive") {
				s.tree(ops, everything, true)
				return
			}
			s.writeAll(ops)
		}
	}
	// fixer writes its operands (the current folder when it names none) only with one of flags.
	fixer := func(flags ...string) func(*scan, []value) {
		return func(s *scan, args []value) {
			if !long(args, flags...) {
				return
			}
			ops := operands(args)
			if len(ops) == 0 {
				ops = []value{here}
			}
			s.writeAll(ops)
		}
	}
	output := func(flags ...string) func(*scan, []value) {
		return func(s *scan, args []value) { s.outputFlags(args, flags...) }
	}
	compress := func(s *scan, args []value) {
		if !short(args, "c") && !short(args, "l") && !short(args, "t") && !long(args, "--stdout", "--list", "--test") {
			s.writeAll(operands(args))
		}
	}
	fileWriters = map[string]func(*scan, []value){
		"rm": recursive(0, "rR"), "rmdir": every(), "unlink": every(), "shred": every("-n", "-s"), "trash": func(s *scan, args []value) { s.tree(operands(args), everything, true) },
		"mkdir": mkdirWrites, "touch": every("-t", "-d", "-r"), "tee": every(), "sponge": every(),
		"truncate": every("-s", "--size", "-r"), "mv": mvWrites,
		"chmod": recursive(1, "R"), "chown": recursive(1, "R"), "chgrp": recursive(1, "R"),
		"cp": into(true, false), "ln": into(false, false), "install": into(false, false), "rsync": into(false, false), "scp": into(true, false), "ditto": into(false, true),
		"gofmt": fixer("-w"), "goimports": fixer("-w"), "gofumpt": fixer("-w"), "prettier": fixer("-w", "--write"),
		"eslint": fixer("--fix"), "ruff": fixer("--fix"), "biome": fixer("--write", "--fix"),
		"sort": output("-o", "--output"), "tree": output("-o"), "base64": output("-o", "--output"),
		"gzip": compress, "gunzip": compress, "bzip2": compress, "xz": compress,
		"sed": sedWrites, "perl": perlWrites, "find": findWrites, "dd": ddWrites, "patch": patchWrites,
		"curl": curlWrites, "wget": wgetWrites, "tar": tarWrites, "unzip": unzipWrites, "zip": zipWrites,
		"yq": yqWrites, "uniq": uniqWrites,
	}
}

// writeInto checks the file each source becomes when target is a folder.
func (s *scan) writeInto(target value, sources []value) {
	for _, dir := range s.paths(target.text) {
		if info, err := os.Stat(dir); err != nil || !info.IsDir() {
			continue
		}
		for _, source := range sources {
			if name := filepath.Base(source.text); source.known && name != "." && name != ".." {
				s.write(value{dir + string(filepath.Separator) + name, target.known})
			}
		}
	}
}

func mkdirWrites(s *scan, args []value) {
	ops := operands(args, "-m", "--mode")
	s.writeAll(ops)
	s.creates(ops)
}

func mvWrites(s *scan, args []value) {
	sources := operands(args, "-S", "-t", "--target-directory")
	target, ok := flagValue(args, "-t", "--target-directory")
	if !ok && len(sources) > 0 {
		target, sources = sources[len(sources)-1], sources[:len(sources)-1]
	}
	s.tree(sources, everything, true)
	s.write(target)
}

// remotePath reports an rsync or scp target on another machine.
func remotePath(path string) bool {
	host, _, ok := strings.Cut(path, ":")
	return ok && !strings.Contains(host, "/")
}

func sedWrites(s *scan, args []value) {
	if !short(args, "i") && !long(args, "--in-place") {
		return
	}
	ops := slices.DeleteFunc(operands(args, "-e", "-f", "--expression", "--file"), func(a value) bool { return a.known && a.text == "" })
	if !long(args, "-e", "-f", "--expression", "--file") && len(ops) > 0 {
		ops = ops[1:] // the script
	}
	s.writeAll(ops)
}

func perlWrites(s *scan, args []value) {
	inPlace, files := false, []value{}
	for i := 0; i < len(args); i++ {
		text := args[i].text
		if len(text) > 1 && text[0] == '-' {
			inPlace = inPlace || strings.Contains(strings.TrimSuffix(text, "e"), "i")
			if strings.HasSuffix(text, "e") || strings.HasSuffix(text, "E") {
				i++ // the program
			}
			continue
		}
		files = append(files, args[i])
	}
	if inPlace {
		s.writeAll(files)
	}
}

func findWrites(s *scan, args []value) {
	roots := []value{}
	for _, a := range args {
		if strings.HasPrefix(a.text, "-") || a.text == "(" || a.text == "!" {
			break
		}
		roots = append(roots, a)
	}
	if len(roots) == 0 {
		roots = append(roots, here)
	}
	depth := everything
	if levels, ok := flagValue(args, "-maxdepth"); ok {
		if n, err := strconv.Atoi(levels.text); err == nil && levels.known {
			depth = n
		}
	}
	for i, a := range args {
		// Only the tests before an action decide what it is given.
		kind, _ := flagValue(args[:i], "-type")
		filesOnly := kind.text == "f" && !long(args[:i], "-o", "-or", "-not", "!", ",")
		reach := depth
		if !filesOnly {
			reach++ // a folder found at the last level may be a repo
		}
		switch a.text {
		case "-delete":
			s.tree(roots, depth, false)
		case "-fprint", "-fprint0", "-fprintf", "-fls":
			if i+1 < len(args) {
				s.write(args[i+1])
			}
		case "-exec", "-execdir", "-ok", "-okdir":
			for _, root := range roots {
				found := filepath.Join(root.text, "found")
				var command []value
				for _, arg := range args[i+1:] {
					if arg.text == ";" || arg.text == "+" {
						break
					}
					if arg.text == "{}" {
						arg = value{found, root.known}
					}
					command = append(command, arg)
				}
				for _, path := range s.paths(found) {
					s.child(func(c *scan) {
						c.found, c.foundDepth, c.foundFiles = filepath.Clean(path), reach, filesOnly
						c.call(command)
					})
				}
			}
		}
	}
}

func ddWrites(s *scan, args []value) {
	for _, a := range args {
		if path, ok := strings.CutPrefix(a.text, "of="); ok {
			s.write(value{path, a.known})
		}
	}
}

func patchWrites(s *scan, args []value) {
	if long(args, "--dry-run", "-C", "--check") {
		return
	}
	if dir, ok := flagValue(args, "-d", "--directory"); ok {
		s.merge(dir)
		return
	}
	if ops := operands(args, "-i", "--input", "-p"); len(ops) > 0 {
		s.write(ops[0])
		return
	}
	s.merge(here)
}

func curlWrites(s *scan, args []value) {
	s.outputFlags(args, "--output", "--dump-header", "--cookie-jar")
	for i := 0; i < len(args); i++ {
		text := args[i].text
		if len(text) < 2 || text[0] != '-' || text[1] == '-' {
			continue
		}
		// -sLo x, -ox: a letter that takes a value ends the bundle.
		for at := 1; at < len(text); at++ {
			if text[at] == 'O' {
				s.curlRemoteName(args)
			}
			if !strings.ContainsRune("AbcCdDeEFhHKmoPQrtTuUwxXyYz", rune(text[at])) {
				continue
			}
			file := value{text[at+1:], args[i].known}
			if file.text == "" && file.known {
				i++
				if i == len(args) {
					return
				}
				file = args[i]
			}
			if strings.ContainsRune("oDc", rune(text[at])) {
				s.write(file)
			}
			break
		}
	}
	if long(args, "--remote-name", "--remote-name-all") {
		s.curlRemoteName(args)
	}
}

func (s *scan) curlRemoteName(args []value) {
	if dir, ok := flagValue(args, "--output-dir"); ok {
		s.write(dir)
		return
	}
	s.write(here)
}

func wgetWrites(s *scan, args []value) {
	if long(args, "--spider") {
		return
	}
	for i, a := range args {
		if a.text == "--output-document" || (len(a.text) > 1 && a.text[0] == '-' && a.text[1] != '-' && strings.HasSuffix(a.text, "O")) {
			if i+1 < len(args) {
				s.write(args[i+1])
			}
			return
		}
		if _, file, ok := strings.Cut(a.text, "O"); ok && file != "" && a.text[0] == '-' && a.text[1] != '-' {
			s.write(value{file, a.known})
			return
		}
		if file, ok := strings.CutPrefix(a.text, "--output-document="); ok {
			s.write(value{file, a.known})
			return
		}
	}
	if dir, ok := flagValue(args, "-P", "--directory-prefix"); ok {
		s.write(dir)
		return
	}
	s.write(here)
}

// tarValued are tar's other long options that take the next argument.
var tarValued = []string{
	"--add-file", "--after-date", "--block-size", "--blocking-factor", "--checkpoint-action", "--exclude", "--exclude-from",
	"--exclude-ignore", "--exclude-ignore-recursive", "--exclude-tag", "--exclude-tag-all", "--exclude-tag-under", "--files-from",
	"--format", "--group", "--group-map", "--include", "--index-file", "--info-script", "--label", "--level", "--listed-incremental",
	"--mode", "--mtime", "--newer", "--newer-mtime", "--new-volume-script", "--options", "--owner", "--owner-map", "--record-size",
	"--rmt-command", "--rsh-command", "--sort", "--starting-file", "--strip-components", "--suffix", "--tape-length", "--to-command",
	"--transform", "--use-compress-program", "--volno-file", "--warning", "--xform",
}

func tarWrites(s *scan, args []value) {
	var archives, dirs []value
	extracts, changes, prints := false, false, false
	take := func(flag byte, v value) {
		switch flag {
		case 'f':
			archives = append(archives, v)
		case 'C':
			dirs = append(dirs, v)
		}
	}
	for i := 0; i < len(args); i++ {
		text := args[i].text
		if text == "--" {
			break
		}
		if name, attached, ok := strings.Cut(text, "="); strings.HasPrefix(text, "--") {
			flag, named := map[string]byte{"--file": 'f', "--directory": 'C', "--cd": 'C'}[name]
			switch {
			case !named && !ok && slices.Contains(tarValued, name):
				i++
			case named && ok:
				take(flag, value{attached, args[i].known})
			case named && i+1 < len(args):
				i++
				take(flag, args[i])
			}
			extracts = extracts || name == "--extract" || name == "--get"
			changes = changes || slices.Contains([]string{"--create", "--append", "--update", "--concatenate", "--catenate", "--delete"}, name)
			prints = prints || name == "--to-stdout"
			continue
		}
		dashed := strings.HasPrefix(text, "-")
		if !dashed && i > 0 {
			continue
		}
		// tar -czf x or -fx, and the old tar czf x, whose values follow in order.
		letters := strings.TrimPrefix(text, "-")
		for at := 0; at < len(letters); at++ {
			letter := letters[at]
			extracts = extracts || letter == 'x'
			changes = changes || strings.IndexByte("cruA", letter) >= 0
			prints = prints || letter == 'O'
			if strings.IndexByte("fCTXbIKNVLgHF", letter) < 0 {
				continue
			}
			if dashed && at+1 < len(letters) {
				take(letter, value{letters[at+1:], args[i].known})
				break
			}
			if i+1 < len(args) {
				i++
				take(letter, args[i])
			}
		}
	}
	switch {
	case extracts && !prints:
		if len(dirs) == 0 {
			dirs = append(dirs, here)
		}
		for _, dir := range dirs {
			s.merge(dir)
		}
	case changes:
		s.writeAll(archives)
	}
}

func unzipWrites(s *scan, args []value) {
	if short(args, "l") || short(args, "p") || short(args, "t") || short(args, "Z") {
		return
	}
	if dir, ok := flagValue(args, "-d"); ok {
		s.merge(dir)
		return
	}
	s.merge(here)
}

func zipWrites(s *scan, args []value) {
	if ops := operands(args); len(ops) > 0 {
		s.write(ops[0])
	}
}

func yqWrites(s *scan, args []value) {
	if !short(args, "i") && !long(args, "--inplace") {
		return
	}
	if ops := operands(args); len(ops) > 1 {
		s.writeAll(ops[1:])
	}
}

func uniqWrites(s *scan, args []value) {
	if ops := operands(args, "-f", "-s", "-w"); len(ops) > 1 {
		s.write(ops[1])
	}
}
