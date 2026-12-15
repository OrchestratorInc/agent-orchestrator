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

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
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

// PackSkill packs the skill folder at dir, leaving out what a copy would and
// files that look like secrets (SecretLike).
func PackSkill(ctx context.Context, dir string, limits Limits) ([]byte, BundleInfo, error) {
	var out bytes.Buffer
	zw, err := gzip.NewWriterLevel(&out, gzip.BestCompression)
	if err != nil {
		return nil, BundleInfo{}, err
	}
	tw := tar.NewWriter(zw)
	info, err := collectSkill(ctx, dir, limits, func(name string, mode fs.FileMode, data []byte) error {
		if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: name, Mode: int64(mode), Size: int64(len(data)), Format: tar.FormatPAX}); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	})
	if err != nil {
		return nil, BundleInfo{}, err
	}
	if err := errors.Join(tw.Close(), zw.Close()); err != nil {
		return nil, BundleInfo{}, err
	}
	return out.Bytes(), info, nil
}

// DescribeSkill is what PackSkill would answer for dir, without packing.
func DescribeSkill(ctx context.Context, dir string, limits Limits) (BundleInfo, error) {
	return collectSkill(ctx, dir, limits, nil)
}

// SecretLike reports whether a file name looks like it holds a secret: an
// env file or a private key. Bundles leave such files out.
func SecretLike(name string) bool {
	base := strings.ToLower(path.Base(filepath.ToSlash(name)))
	switch base {
	case ".env", ".netrc", ".npmrc", ".pypirc", ".git-credentials", "credentials.json":
		return true
	case ".env.example", ".env.sample", ".env.template":
		return false
	}
	if strings.HasPrefix(base, ".env.") {
		return true
	}
	for _, ext := range []string{".pem", ".key", ".p12", ".pfx", ".jks", ".keystore"} {
		if strings.HasSuffix(base, ext) {
			return true
		}
	}
	for _, key := range []string{"id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"} {
		if strings.HasPrefix(base, key) && !strings.HasSuffix(base, ".pub") {
			return true
		}
	}
	return false
}

func collectSkill(ctx context.Context, dir string, limits Limits, emit func(name string, mode fs.FileMode, data []byte) error) (BundleInfo, error) {
	if limits.SkillBytes <= 0 || limits.SkillFiles <= 0 {
		limits = BundleLimits
	}
	resolved, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return BundleInfo{}, fileError(filepath.Dir(dir), err)
	}
	if _, ok := readSkill(resolved); !ok {
		return BundleInfo{}, errors.New("no SKILL.md in the skill folder")
	}
	contents, err := scanSkill(ctx, resolved, limits)
	if err != nil {
		return BundleInfo{}, err
	}
	sort.Slice(contents.files, func(i, j int) bool { return contents.files[i].rel < contents.files[j].rel })
	hashes := bundleHash{}
	paths := bundlePaths{}
	var info BundleInfo
	var skillDoc []byte
	for _, file := range contents.files {
		if err := ctx.Err(); err != nil {
			return BundleInfo{}, err
		}
		if SecretLike(file.rel) || SecretLike(file.source) {
			continue
		}
		name, ok := bundlePath(filepath.ToSlash(file.rel))
		if !ok {
			return BundleInfo{}, errors.Errorf("%s cannot be packed", file.rel)
		}
		if err := paths.add(name); err != nil {
			return BundleInfo{}, err
		}
		data, err := readBounded(file.source, limits.SkillBytes-info.Bytes)
		if errors.Is(err, errOverBudget) {
			return BundleInfo{}, errors.Errorf("%s takes the skill over the limit of %d MB", name, limits.SkillBytes>>20)
		}
		if err != nil {
			return BundleInfo{}, fileError(resolved, err)
		}
		mode := bundleMode(file.mode)
		if emit != nil {
			if err := emit(name, mode, data); err != nil {
				return BundleInfo{}, err
			}
		}
		info.Bytes += int64(len(data))
		info.Files++
		hashes.add(name, mode, data)
		if name == skillFile {
			skillDoc = data
		}
	}
	if skillDoc == nil {
		return BundleInfo{}, errors.New("no SKILL.md in the skill folder")
	}
	if len(skillDoc) > skillFileLimit {
		skillDoc = skillDoc[:skillFileLimit]
	}
	info.Name, info.Description, err = parseFrontmatter(skillDoc)
	if err != nil {
		return BundleInfo{}, err
	}
	info.Hash = hashes.sum()
	return info, nil
}

func readBounded(name string, budget int64) ([]byte, error) {
	file, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, max(budget, 0)+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > budget {
		return nil, errOverBudget
	}
	return data, nil
}

var errOverBudget = errors.New("over the size limit")

// bundlePaths refuses a path a bundle cannot hold next to the others: the
// same path in another case, or a file where another path needs a folder.
type bundlePaths struct {
	files map[string]bool
	dirs  map[string]bool
}

func (p *bundlePaths) add(name string) error {
	if p.files == nil {
		p.files, p.dirs = map[string]bool{}, map[string]bool{}
	}
	key := strings.ToLower(name)
	if p.files[key] || p.dirs[key] {
		return errors.Errorf("%s appears twice", name)
	}
	for dir := path.Dir(key); dir != "."; dir = path.Dir(dir) {
		if p.files[dir] {
			return errors.Errorf("%s is inside the file %s", name, dir)
		}
		p.dirs[dir] = true
	}
	p.files[key] = true
	return nil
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
	dest = filepath.Clean(dest)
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
	paths := bundlePaths{}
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
		if err := paths.add(name); err != nil {
			return BundleInfo{}, invalid("%s", err.Error())
		}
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
	if n, err := io.Copy(io.Discard, io.LimitReader(zr, 1<<20)); err != nil || n == 1<<20 {
		return BundleInfo{}, invalid("not a complete gzip stream")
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
