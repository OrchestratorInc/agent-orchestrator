package localshell

import (
	"path/filepath"
	"slices"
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
	// after skips the first operand: a mode or an owner.
	after := func(s *scan, args []value) {
		if ops := operands(args); len(ops) > 1 {
			s.writeAll(ops[1:])
		}
	}
	into := func(s *scan, args []value) {
		if dir, ok := flagValue(args, "-t", "--target-directory"); ok {
			s.write(dir)
			return
		}
		ops := operands(args, "-m", "-o", "-g", "-e", "--exclude", "--include", "--rsh")
		switch {
		case len(ops) == 1:
			s.write(here)
		case len(ops) > 1:
			if last := ops[len(ops)-1]; !remotePath(last.text) {
				s.write(last)
			}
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
		"rm": every(), "rmdir": every(), "unlink": every(), "shred": every("-n", "-s"), "trash": every(),
		"mkdir": every("-m", "--mode"), "touch": every("-t", "-d", "-r"), "tee": every(), "sponge": every(),
		"truncate": every("-s", "--size", "-r"), "mv": every("-S"),
		"chmod": after, "chown": after, "chgrp": after,
		"cp": into, "ln": into, "install": into, "rsync": into, "scp": into, "ditto": into,
		"gofmt": fixer("-w"), "goimports": fixer("-w"), "gofumpt": fixer("-w"), "prettier": fixer("-w", "--write"),
		"eslint": fixer("--fix"), "ruff": fixer("--fix"), "biome": fixer("--write", "--fix"),
		"sort": output("-o", "--output"), "tree": output("-o"), "base64": output("-o", "--output"),
		"gzip": compress, "gunzip": compress, "bzip2": compress, "xz": compress,
		"sed": sedWrites, "perl": perlWrites, "find": findWrites, "dd": ddWrites, "patch": patchWrites,
		"curl": curlWrites, "wget": wgetWrites, "tar": tarWrites, "unzip": unzipWrites, "zip": zipWrites,
		"yq": yqWrites, "uniq": uniqWrites,
	}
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
	for i, a := range args {
		switch a.text {
		case "-delete":
			s.writeAll(roots)
		case "-fprint", "-fprint0", "-fprintf", "-fls":
			if i+1 < len(args) {
				s.write(args[i+1])
			}
		case "-exec", "-execdir", "-ok", "-okdir":
			for _, root := range roots {
				var command []value
				for _, arg := range args[i+1:] {
					if arg.text == ";" || arg.text == "+" {
						break
					}
					if arg.text == "{}" {
						arg = value{filepath.Join(root.text, "found"), root.known}
					}
					command = append(command, arg)
				}
				s.call(command)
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
		s.write(dir)
		return
	}
	if ops := operands(args, "-i", "--input", "-p"); len(ops) > 0 {
		s.write(ops[0])
		return
	}
	s.write(here)
}

func curlWrites(s *scan, args []value) {
	s.outputFlags(args, "--output", "--dump-header", "--cookie-jar")
	for i, a := range args {
		if len(a.text) < 2 || a.text[0] != '-' || a.text[1] == '-' {
			continue
		}
		// -sLo x, -ox: the value ends the bundle. A letter that takes a value before it hides it.
		at := strings.IndexAny(a.text, "oOHXdmuAeFbcTwxr")
		if at < 0 {
			continue
		}
		switch rest := a.text[at+1:]; {
		case a.text[at] == 'O':
			s.curlRemoteName(args)
		case a.text[at] != 'o':
		case rest != "":
			s.write(value{rest, a.known})
		case i+1 < len(args):
			s.write(args[i+1])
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

func tarWrites(s *scan, args []value) {
	if len(args) == 0 {
		return
	}
	mode := args[0].text
	switch {
	case long(args, "--extract", "--get") || (!strings.HasPrefix(mode, "--") && strings.Contains(mode, "x")):
		if short(args, "O") || long(args, "--to-stdout") {
			return
		}
		if dir, ok := flagValue(args, "-C", "--directory", "--cd"); ok {
			s.write(dir)
			return
		}
		s.write(here)
	case !strings.HasPrefix(mode, "--") && strings.ContainsAny(mode, "cru") && strings.HasSuffix(mode, "f") && len(args) > 1:
		s.write(args[1])
	}
}

func unzipWrites(s *scan, args []value) {
	if short(args, "l") || short(args, "p") || short(args, "t") || short(args, "Z") {
		return
	}
	if dir, ok := flagValue(args, "-d"); ok {
		s.write(dir)
		return
	}
	s.write(here)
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
