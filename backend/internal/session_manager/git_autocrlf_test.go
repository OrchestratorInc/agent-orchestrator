package sessionmanager

import "os"

// The tests write files with LF line ends and compare the bytes after git
// checks them out. A global core.autocrlf=true (the Git for Windows default)
// changes them to CRLF. Turn it off for each git process that this test
// binary starts, also the processes that the product code starts.
func init() {
	if _, set := os.LookupEnv("GIT_CONFIG_COUNT"); set {
		return
	}
	_ = os.Setenv("GIT_CONFIG_COUNT", "1")
	_ = os.Setenv("GIT_CONFIG_KEY_0", "core.autocrlf")
	_ = os.Setenv("GIT_CONFIG_VALUE_0", "false")
}
