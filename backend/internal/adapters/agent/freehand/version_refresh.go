package freehand

// SupportsTerminalVersionRefresh keeps Freehand terminals from being resumed
// unattended on a new release until that path has been audited.
func (*Plugin) SupportsTerminalVersionRefresh() bool { return false }
