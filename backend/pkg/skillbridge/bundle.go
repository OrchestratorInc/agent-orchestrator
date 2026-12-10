package skillbridge

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// BundleInfo describes a bundle: one skill folder as a gzipped tar of regular
// files under relative paths, the form a skill takes to and from Cloud.
type BundleInfo struct {
	Name        string
	Description string
	// Hash covers each file's path, contents and execute bit only.
	Hash  string
	Bytes int64
	Files int
}

// BundleLimits bound a bundle's unpacked size and entries.
var BundleLimits = Limits{SkillBytes: DefaultLimits.SkillBytes, SkillFiles: DefaultLimits.SkillFiles}

// ErrInvalidBundle reports a bundle that is not one skill within its limits.
var ErrInvalidBundle = errors.New("invalid skill bundle")

// PackSkill packs the skill folder at dir, leaving out what a copy would.
func PackSkill(ctx context.Context, dir string, limits Limits) ([]byte, BundleInfo, error) {
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, BundleInfo{}, err
	}
	found, ok := readSkill(resolved)
	if !ok {
		return nil, BundleInfo{}, errors.New("no SKILL.md in the skill folder")
	}
	if found.err != nil {
		return nil, BundleInfo{}, found.err
	}
	contents, err := scanSkill(ctx, resolved, limits)
	if err != nil {
		return nil, BundleInfo{}, err
	}
	sort.Slice(contents.files, func(i, j int) bool { return contents.files[i].rel < contents.files[j].rel })
	var out bytes.Buffer
	zw, err := gzip.NewWriterLevel(&out, gzip.BestCompression)
	if err != nil {
		return nil, BundleInfo{}, err
	}
	tw := tar.NewWriter(zw)
	hashes := bundleHash{}
	for _, file := range contents.files {
		if err := ctx.Err(); err != nil {
			return nil, BundleInfo{}, err
		}
		data, err := os.ReadFile(file.source)
		if err != nil {
			return nil, BundleInfo{}, err
		}
		name := filepath.ToSlash(file.rel)
		mode := bundleMode(file.mode)
		if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: name, Mode: int64(mode), Size: int64(len(data)), Format: tar.FormatPAX}); err != nil {
			return nil, BundleInfo{}, err
		}
		if _, err := tw.Write(data); err != nil {
			return nil, BundleInfo{}, err
		}
		hashes.add(name, mode, data)
	}
	if err := errors.Join(tw.Close(), zw.Close()); err != nil {
		return nil, BundleInfo{}, err
	}
	return out.Bytes(), BundleInfo{
		Name: found.name, Description: found.description, Hash: hashes.sum(),
		Bytes: contents.size, Files: len(contents.files),
	}, nil
}

// ReadBundle checks a bundle and describes it, writing nothing.
func ReadBundle(r io.Reader, limits Limits) (BundleInfo, error) {
	return readBundle(r, limits, nil)
}

// UnpackSkill replaces dest with the bundle's files once all of them are valid.
func UnpackSkill(r io.Reader, dest string, limits Limits) (BundleInfo, error) {
	if !filepath.IsAbs(dest) {
		return BundleInfo{}, errors.Errorf("skill folder must be absolute, got %q", dest)
	}
	if err := os.MkdirAll(filepath.Dir(dest), 0o700); err != nil {
		return BundleInfo{}, err
	}
	staging, err := os.MkdirTemp(filepath.Dir(dest), ".unpack-")
	if err != nil {
		return BundleInfo{}, err
	}
	defer func() { _ = os.RemoveAll(staging) }()
	root, err := os.OpenRoot(staging)
	if err != nil {
		return BundleInfo{}, err
	}
	defer func() { _ = root.Close() }()
	info, err := readBundle(r, limits, func(name string, mode fs.FileMode, data []byte) error {
		rel := filepath.FromSlash(name)
		if dir := filepath.Dir(rel); dir != "." {
			if err := root.MkdirAll(dir, 0o700); err != nil {
				return err
			}
		}
		file, err := root.OpenFile(rel, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
		if err != nil {
			return err
		}
		_, err = file.Write(data)
		return errors.Join(err, file.Close())
	})
	if err != nil {
		return BundleInfo{}, err
	}
	if err := os.RemoveAll(dest); err != nil {
		return BundleInfo{}, err
	}
	return info, os.Rename(staging, dest)
}

func readBundle(r io.Reader, limits Limits, write func(name string, mode fs.FileMode, data []byte) error) (BundleInfo, error) {
	if limits.SkillBytes <= 0 || limits.SkillFiles <= 0 {
		limits = BundleLimits
	}
	invalid := func(format string, args ...any) error {
		return errors.Errorf("%w: %s", ErrInvalidBundle, fmt.Sprintf(format, args...))
	}
	zr, err := gzip.NewReader(r)
	if err != nil {
		return BundleInfo{}, invalid("not gzip")
	}
	tr := tar.NewReader(zr)
	hashes := bundleHash{}
	seen := map[string]bool{}
	var info BundleInfo
	var skillDoc []byte
	for entries := 0; ; entries++ {
		header, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return BundleInfo{}, invalid("not a tar archive")
		}
		if entries >= limits.SkillFiles {
			return BundleInfo{}, invalid("over %d files", limits.SkillFiles)
		}
		name, ok := bundlePath(header.Name)
		if !ok {
			return BundleInfo{}, invalid("path %q is not inside the skill", header.Name)
		}
		switch header.Typeflag {
		case tar.TypeDir:
			continue
		case tar.TypeReg:
		default:
			return BundleInfo{}, invalid("%s is not a regular file", name)
		}
		if seen[strings.ToLower(name)] {
			return BundleInfo{}, invalid("%s appears twice", name)
		}
		seen[strings.ToLower(name)] = true
		if header.Size < 0 || info.Bytes+header.Size > limits.SkillBytes {
			return BundleInfo{}, invalid("over %d MB", limits.SkillBytes>>20)
		}
		data, err := io.ReadAll(io.LimitReader(tr, header.Size+1))
		if err != nil || int64(len(data)) != header.Size {
			return BundleInfo{}, invalid("%s is cut short", name)
		}
		mode := fs.FileMode(0o600)
		if header.Mode&0o100 != 0 {
			mode = 0o700
		}
		info.Bytes += header.Size
		info.Files++
		hashes.add(name, mode, data)
		if name == skillFile {
			skillDoc = data
		}
		if write != nil {
			if err := write(name, mode, data); err != nil {
				return BundleInfo{}, err
			}
		}
	}
	if skillDoc == nil {
		return BundleInfo{}, invalid("no SKILL.md")
	}
	if len(skillDoc) > skillFileLimit {
		skillDoc = skillDoc[:skillFileLimit]
	}
	info.Name, info.Description, err = parseFrontmatter(skillDoc)
	if err != nil {
		return BundleInfo{}, invalid("%s", err.Error())
	}
	info.Hash = hashes.sum()
	return info, nil
}

func bundlePath(name string) (string, bool) {
	if name == "" || strings.ContainsAny(name, "\\\x00") || strings.HasPrefix(name, "/") {
		return "", false
	}
	clean := path.Clean(name)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || !filepath.IsLocal(filepath.FromSlash(clean)) {
		return "", false
	}
	for _, part := range strings.Split(clean, "/") {
		if part == ".git" {
			return "", false
		}
	}
	return clean, true
}

func bundleMode(mode fs.FileMode) fs.FileMode {
	return mode.Perm()&0o100 | 0o600
}

type bundleHash map[string]string

func (h bundleHash) add(name string, mode fs.FileMode, data []byte) {
	sum := sha256.Sum256(data)
	h[name] = fmt.Sprintf("%o %d %s", mode, len(data), hex.EncodeToString(sum[:]))
}

func (h bundleHash) sum() string {
	names := make([]string, 0, len(h))
	for name := range h {
		names = append(names, name)
	}
	sort.Strings(names)
	all := sha256.New()
	for _, name := range names {
		_, _ = fmt.Fprintf(all, "%q %s\n", name, h[name])
	}
	return hex.EncodeToString(all.Sum(nil))
}
