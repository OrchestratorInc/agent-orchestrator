package dictation

import (
	"compress/gzip"
	"context"
	"io"
	"os"
	"path/filepath"
	"runtime"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

const (
	tinyASRRevision       = "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239"
	tinyASRURL            = "https://huggingface.co/TelegramMessenger/TinyASR/resolve/" + tinyASRRevision + "/models/"
	tinyASRVADBytes       = 1936861
	tinyASRVADChecksum    = "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13"
	tinyASRUnpackedMaxLen = 256 << 20
)

func tinyASRModels() []modelSpec {
	pack := func(id, name, fallback, checksum string, bytes int64, languages ...string) modelSpec {
		return modelSpec{
			id: "tinyasr/" + id, pack: id, name: "TinyASR · " + name, bytes: bytes, checksum: checksum, license: "apache-2.0", languages: languages,
			description: "Small and fast, with no extra runtime to install. Recognizes one language at a time: the one set under Language, or " + fallback + ".",
		}
	}
	return []modelSpec{
		pack("en-ru-uk", "English, Russian, Ukrainian", "English", "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53", 33400935, "en", "ru", "uk"),
		pack("en-es-it-pt", "English, Spanish, Italian, Portuguese", "English", "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20", 32201841, "en", "es", "it", "pt"),
		pack("hi-mr-ur", "Hindi, Marathi, Urdu", "Hindi", "e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed", 31845582, "hi", "mr", "ur"),
	}
}

func (m modelSpec) tinyasr() bool { return m.pack != "" }

func (m modelSpec) languageControl() bool { return m.gguf() || m.tinyasr() }

// The app ships the engine in <resources>/tinyasr; Windows dev daemons run one folder deeper than <resources>/daemon.
func tinyASRRunner() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	name := "ao-tinyasr"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	resources := filepath.Dir(filepath.Dir(exe))
	for _, root := range []string{resources, filepath.Dir(resources)} {
		if runner := filepath.Join(root, "tinyasr", name); fileExists(runner) {
			return runner
		}
	}
	return ""
}

func (s *Service) tinyASRVADPath() string {
	return filepath.Join(s.root, "models", "tinyasr-silero-vad.onnx")
}

func (s *Service) installTinyASR(ctx context.Context, m modelSpec) error {
	weights := make([]int64, 0, 2)
	needVAD := !fileExists(s.tinyASRVADPath())
	if needVAD {
		weights = append(weights, tinyASRVADBytes)
	}
	download := !s.downloaded(m)
	if download {
		weights = append(weights, m.bytes)
	}
	step := s.planInstall(weights...)
	if needVAD {
		step("Downloading silence detection")
		if err := s.downloadGzip(ctx, "silero_vad.onnx.gz", s.tinyASRVADPath(), tinyASRVADBytes, tinyASRVADChecksum); err != nil {
			return err
		}
	}
	if !download {
		return nil
	}
	step("Downloading and verifying " + m.name)
	if err := s.downloadGzip(ctx, m.pack+".tzf.gz", s.modelPath(m), m.bytes, m.checksum); err != nil {
		return err
	}
	return os.WriteFile(s.marker(m), []byte(tinyASRRevision), 0o600)
}

func (s *Service) downloadGzip(ctx context.Context, name, dest string, size int64, checksum string) error {
	archive := dest + ".gz"
	defer func() { _ = os.Remove(archive) }()
	if err := downloadVerified(ctx, tinyASRURL+name, archive, size, checksum, func(done int64) { s.stepProgress(float64(done) / float64(size)) }); err != nil {
		return err
	}
	in, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	reader, err := gzip.NewReader(in)
	if err != nil {
		return err
	}
	out, err := os.CreateTemp(filepath.Dir(dest), ".unpack-*")
	if err != nil {
		return err
	}
	defer func() { _ = out.Close(); _ = os.Remove(out.Name()) }()
	n, err := io.Copy(out, io.LimitReader(reader, tinyASRUnpackedMaxLen+1))
	if err != nil {
		return err
	}
	if n > tinyASRUnpackedMaxLen {
		return errors.New("speech model is larger than expected")
	}
	if err := out.Close(); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return os.Rename(out.Name(), dest)
}
