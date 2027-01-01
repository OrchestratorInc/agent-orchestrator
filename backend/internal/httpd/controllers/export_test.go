package controllers

// SetArtifactTempWritten makes fn run after a save's temporary file is
// written and before the last check, until the returned func undoes it.
func SetArtifactTempWritten(fn func()) (undo func()) {
	artifactTempWritten = fn
	return func() { artifactTempWritten = nil }
}
