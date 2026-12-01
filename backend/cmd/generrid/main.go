// Command generrid reads the error ID registry (contracts/errors/ids.json) and
// writes the Go and TypeScript constants generated from it. It is invoked via
// `go generate` (see pkg/errid) or `npm run errid`; the outputs are committed.
//
// With -check it validates the registry and writes nothing. With -check and
// -base it also checks that nothing an older copy of the registry holds was
// removed, renumbered or renamed.
package main

import (
	"flag"
	"fmt"
	"log"
	"os"
	"path/filepath"
)

// registryPath is the registry, relative to the repository root.
const registryPath = "contracts/errors/ids.json"

// outputs are the generated files, relative to the repository root, and the
// codebase digit each one holds.
var outputs = []struct {
	path  string
	digit int
	ts    bool
}{
	{"backend/pkg/errid/ids_gen.go", 1, false},
	{"packages/shared/telemetry/error-ids/desktop.gen.ts", 2, true},
	{"packages/shared/telemetry/error-ids/mobile.gen.ts", 3, true},
	{"packages/shared/telemetry/error-ids/shared.gen.ts", 4, true},
}

func main() {
	root := flag.String("root", "../../..", "repository root (the default suits go generate in backend/pkg/errid)")
	check := flag.Bool("check", false, "validate the registry and write nothing")
	base := flag.String("base", "", "with -check: an older copy of the registry that must not lose an entry")
	flag.Parse()
	if err := run(*root, *check, *base); err != nil {
		log.SetFlags(0)
		log.Fatalf("generrid: %v", err)
	}
}

func run(root string, check bool, basePath string) error {
	if basePath != "" && !check {
		return fmt.Errorf("-base needs -check")
	}
	reg, err := loadRegistry(filepath.Join(root, registryPath))
	if err != nil {
		return err
	}
	if err := reg.validate(); err != nil {
		return err
	}
	if basePath != "" {
		base, err := loadRegistry(basePath)
		if err != nil {
			return err
		}
		if err := reg.compareBase(base); err != nil {
			return err
		}
	}
	if check {
		return nil
	}
	for _, out := range outputs {
		content := renderTS(reg.entries(out.digit))
		if !out.ts {
			content = renderGo(reg.entries(out.digit)) + reg.renderGoCauses(out.digit)
		}
		path := filepath.Join(root, out.path)
		if err := os.MkdirAll(filepath.Dir(path), 0o750); err != nil {
			return fmt.Errorf("create %s: %w", filepath.Dir(path), err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil { //nolint:gosec // G306: a committed source file
			return fmt.Errorf("write %s: %w", path, err)
		}
	}
	return nil
}
