// Package modeldefault names the model and effort new sessions start on when
// nobody chose one: not the session, its project, its orchestrator, or the
// person. The local daemon and AO Cloud both read it.
package modeldefault

// Default is a model id and the effort that goes with it.
type Default struct {
	Model  string
	Effort string
}

var defaults = map[string]Default{
	"claude-code": {Model: "claude-opus-5-6", Effort: "high"},
}

// For returns the default for harness, if AO sets one.
func For(harness string) (Default, bool) {
	value, ok := defaults[harness]
	return value, ok
}
