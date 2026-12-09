package dictation

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"os"
	"path/filepath"
	"runtime"
)

//go:embed requirements/*.txt
var requirements embed.FS

type pythonLock struct {
	content []byte
	marker  string
}

func readLock(name string) pythonLock {
	content, err := requirements.ReadFile("requirements/" + name + ".txt")
	if err != nil {
		panic(err)
	}
	digest := sha256.Sum256(content)
	return pythonLock{content: content, marker: "ao-ready-" + hex.EncodeToString(digest[:])}
}

var ggufLock = readLock("gguf")
var fermionLock = func() pythonLock {
	if _, supported := uvAsset(); !supported {
		return pythonLock{}
	}
	if runtime.GOOS == "linux" {
		return readLock("fermion-linux")
	}
	return readLock("fermion-" + runtime.GOOS + "-" + runtime.GOARCH)
}()

func (s *Service) installPackages(ctx context.Context, uv, python string, lock pythonLock, cpuTorch bool) error {
	path := filepath.Join(filepath.Dir(filepath.Dir(python)), "requirements.txt")
	if err := os.WriteFile(path, lock.content, 0o600); err != nil {
		return err
	}
	args := []string{"pip", "install", "--python", python, "--require-hashes", "--only-binary", ":all:", "--no-deps", "-r", path}
	if cpuTorch {
		args = append(args, "--torch-backend", "cpu")
	}
	return s.run(ctx, uv, args...)
}
