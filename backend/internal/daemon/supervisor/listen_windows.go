//go:build windows

package supervisor

import (
	"crypto/sha256"
	"fmt"
	"net"

	"github.com/Microsoft/go-winio"
)

func Listen(runFilePath string) (net.Listener, string, error) {
	name := fmt.Sprintf(`\\.\pipe\ao-supervise-%x`, sha256.Sum256([]byte(runFilePath)))
	ln, err := winio.ListenPipe(name, nil)
	if err != nil {
		return nil, "", err
	}
	return ln, name, nil
}
