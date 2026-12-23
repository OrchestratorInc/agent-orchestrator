package dictation

import (
	"compress/gzip"
	"context"
	"io"
	"os"
	"path/filepath"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const tinyasrVersion = "1"

// TinyASR (GPL-3.0) is deliberately not part of Orchestrator's build: no
// TinyASR code is linked into or shipped with the Apache-2.0 daemon, desktop
// app or dictation helper. Recognition runs in a separate user-installed
// program (ao-tinyasr, built by the user from upstream TinyASR plus the
// runner source in frontend/native/dictation-helper/tinyasr-runner) that the
// helper drives over pipes. The runner is found at AO_TINYASR_BIN when set
// to an absolute path, else at <root>/tinyasr/ao-tinyasr.
const tinyasrRunnerEnv = "AO_TINYASR_BIN"

func (s *Service) tinyasrRunnerPath() string {
	if p := os.Getenv(tinyasrRunnerEnv); p != "" && filepath.IsAbs(p) {
		return p
	}
	return filepath.Join(s.root, "tinyasr", "ao-tinyasr")
}

func (s *Service) tinyasrRunnerInstalled() bool {
	info, err := os.Stat(s.tinyasrRunnerPath())
	return err == nil && !info.IsDir() && info.Mode().Perm()&0o111 != 0
}

func (s *Service) tinyasrPackDir(m modelSpec) string {
	return filepath.Join(s.root, "models", "tinyasr", m.pack)
}

func (s *Service) tinyasrVadPath() string {
	return filepath.Join(s.root, "models", "tinyasr", "silero_vad.onnx")
}

func (s *Service) tinyasrParaPath() string {
	return filepath.Join(s.root, "models", "tinyasr", "tinypar.tpar")
}

func (s *Service) installTinyASR(ctx context.Context, m modelSpec) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if available, reason := modelAvailability(m, s.host); !available {
		return ConflictError(reason)
	}
	if err := os.MkdirAll(s.root, 0o700); err != nil {
		return err
	}
	needPack := !s.downloaded(m)
	needVad := !fileExists(s.tinyasrVadPath())
	needPara := !fileExists(s.tinyasrParaPath())
	weights := make([]int64, 0, 3)
	if needVad {
		weights = append(weights, tinyasrVad.Size)
	}
	if needPara {
		weights = append(weights, tinyasrPara.Size)
	}
	if needPack {
		weights = append(weights, m.bytes)
	}
	step := s.planInstall(weights...)
	if len(weights) == 0 {
		step("Checking TinyASR models")
	}
	base := "https://huggingface.co/TelegramMessenger/TinyASR/resolve/" + tinyasrSourceVersion + "/models/"
	if needVad {
		step("Downloading silence detection")
		if err := s.downloadTinyASRAsset(ctx, base+tinyasrVad.Filename, s.tinyasrVadPath(), tinyasrVad, func(done int64) {
			s.stepProgress(float64(done) / float64(tinyasrVad.Size))
		}); err != nil {
			return err
		}
	}
	if needPara {
		step("Downloading paragraph model")
		if err := s.downloadTinyASRAsset(ctx, base+tinyasrPara.Filename, s.tinyasrParaPath(), tinyasrPara, func(done int64) {
			s.stepProgress(float64(done) / float64(tinyasrPara.Size))
		}); err != nil {
			return err
		}
	}
	if needPack {
		step("Downloading and verifying " + m.name)
		dest := filepath.Join(s.tinyasrPackDir(m), "model.tzf")
		if err := s.downloadTinyASRAsset(ctx, base+m.filename, dest, tinyasrAsset{Size: m.bytes, SHA256: m.checksum}, func(done int64) {
			s.stepProgress(float64(done) / float64(m.bytes))
		}); err != nil {
			return err
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return os.WriteFile(s.marker(m), []byte(tinyasrVersion), 0o600)
}

func (s *Service) downloadTinyASRAsset(ctx context.Context, url, dest string, asset tinyasrAsset, onProgress ...func(int64)) error {
	var progress func(int64)
	if len(onProgress) > 0 {
		progress = onProgress[0]
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return err
	}
	archive, err := os.CreateTemp(filepath.Dir(dest), ".download-*")
	if err != nil {
		return err
	}
	archiveName := archive.Name()
	defer os.Remove(archiveName)
	defer archive.Close()
	if err := downloadVerified(ctx, url, archiveName+".gz", asset.Size, asset.SHA256, progress); err != nil {
		return err
	}
	compressed, err := os.Open(archiveName + ".gz")
	if err != nil {
		return err
	}
	defer compressed.Close()
	defer os.Remove(archiveName + ".gz")
	gz, err := gzip.NewReader(compressed)
	if err != nil {
		return errors.Errorf("unpack %s: %w", filepath.Base(dest), err)
	}
	defer gz.Close()
	out, err := os.OpenFile(archiveName, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	unpacked, err := io.Copy(out, io.LimitReader(gz, 512*1024*1024+1))
	if err != nil {
		out.Close()
		return errors.Errorf("unpack %s: %w", filepath.Base(dest), err)
	}
	if unpacked > 512*1024*1024 {
		out.Close()
		return errors.Errorf("unpack %s: archive expands past 512 MB", filepath.Base(dest))
	}
	if err := out.Close(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return os.Rename(archiveName, dest)
}
