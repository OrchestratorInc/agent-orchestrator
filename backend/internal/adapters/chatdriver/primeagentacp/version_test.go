package primeagentacp

import "testing"

// Prime Agent before 0.10.8 has no session/load, so its Chat would only fail
// after a restart; the probe refuses it up front.
func TestCheckVersion(t *testing.T) {
	for output, wantErr := range map[string]bool{
		"prime-agent 0.10.2\n": true,
		"0.7.2":                true,
		"prime-agent 0.10.8":   false,
		"1.0.0":                false,
		"dev build":            false,
	} {
		if err := checkVersion(output); (err != nil) != wantErr {
			t.Errorf("checkVersion(%q) = %v, want error %v", output, err, wantErr)
		}
	}
}
