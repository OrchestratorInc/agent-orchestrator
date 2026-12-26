package sessionimport

import "path/filepath"

func auggieRoot(home string) string { return filepath.Join(home, ".augment") }
