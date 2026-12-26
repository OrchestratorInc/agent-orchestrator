//go:build windows

package supervisor

import (
	"crypto/sha256"
	"fmt"
	"net"

	"github.com/Microsoft/go-winio"
)

func Listen(runFilePath string) (net.Listener, string, error) {
	// Match the desktop's ASCII case folding even when attaching by another spelling.
	key := []byte(runFilePath)
	for i, b := range key {
		if b >= 'A' && b <= 'Z' {
			key[i] += 'a' - 'A'
		}
	}
	name := fmt.Sprintf(`\\.\pipe\ao-supervise-%x`, sha256.Sum256(key))
	ln, err := winio.ListenPipe(name, nil)
	if err != nil {
		return nil, "", err
	}
	return ln, name, nil
}
