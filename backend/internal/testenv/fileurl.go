package testenv

import "path/filepath"

// URLPath turns a file path into the Path field of a "file:" URL. A Windows
// drive path gets a leading slash, so the URL reads "file:///C:/x" and not
// "file:C:%5Cx".
func URLPath(path string) string {
	slashed := filepath.ToSlash(path)
	if len(slashed) >= 2 && slashed[1] == ':' && slashed[0] != '/' {
		return "/" + slashed
	}
	return slashed
}
