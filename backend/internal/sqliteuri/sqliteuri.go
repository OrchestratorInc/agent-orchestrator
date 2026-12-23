// Package sqliteuri makes file paths safe inside a SQLite "file:" URI.
package sqliteuri

import "path/filepath"

// Path returns path with forward slashes. A Windows drive path gets a leading
// slash. Without it, SQLite reads "file:C:/x" as a URI with the authority "C:"
// and refuses to open it. "file:/C:/x" is a plain path.
func Path(path string) string {
	slashed := filepath.ToSlash(path)
	if len(slashed) >= 2 && slashed[1] == ':' && slashed[0] != '/' {
		return "/" + slashed
	}
	return slashed
}
