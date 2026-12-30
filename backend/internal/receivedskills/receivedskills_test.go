package receivedskills

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/skillbridge"
)

const (
	laptop  = "0123456789abcdef0123456789abcdef"
	desktop = "fedcba9876543210fedcba9876543210"
)

func skillDoc(name string) tar.Header {
	return entry("SKILL.md", "---\nname: "+name+"\ndescription: d\n---\nDo it.\n")
}

func entry(name, body string) tar.Header {
	return tar.Header{Typeflag: tar.TypeReg, Name: name, Mode: 0o600, Size: int64(len(body)), PAXRecords: map[string]string{"TEST.body": body}}
}

func bundle(t *testing.T, entries ...tar.Header) []byte {
	t.Helper()
	var out bytes.Buffer
	zw := gzip.NewWriter(&out)
	tw := tar.NewWriter(zw)
	for _, header := range entries {
		body := header.PAXRecords["TEST.body"]
		header.PAXRecords = nil
		if err := tw.WriteHeader(&header); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := errors.Join(tw.Close(), zw.Close()); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func hashOf(t *testing.T, packed []byte) string {
	t.Helper()
	info, err := skillbridge.ReadBundle(bytes.NewReader(packed), skillbridge.BundleLimits)
	if err != nil {
		t.Fatal(err)
	}
	return info.Hash
}

func newStore(t *testing.T) (store *Store, dataDir, home string) {
	t.Helper()
	home, dataDir = t.TempDir(), t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	return NewStore(dataDir), dataDir, home
}

func put(t *testing.T, store *Store, device, folder string, packed []byte) Skill {
	t.Helper()
	skill, err := store.Put(context.Background(), device, folder, hashOf(t, packed), packed, store.Removals(device))
	if err != nil {
		t.Fatalf("put %s: %v", folder, err)
	}
	return skill
}

func folders(t *testing.T, store *Store, device string) map[string]Skill {
	t.Helper()
	skills, err := store.List(context.Background(), device)
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]Skill{}
	for _, skill := range skills {
		found[skill.Folder] = skill
	}
	return found
}

func TestPutRefusesWhatItCannotTrustAndWritesNothing(t *testing.T) {
	good := bundle(t, skillDoc("deploy"))
	reservedName := bundle(t, skillDoc("Using-AO"))
	link := bundle(t, skillDoc("deploy"), tar.Header{Typeflag: tar.TypeSymlink, Name: "run.sh", Linkname: "/etc/passwd"})
	outside := bundle(t, skillDoc("deploy"), entry("../../skills/using-ao/SKILL.md", "x"))
	for name, tc := range map[string]struct {
		device, folder, hash string
		packed               []byte
		want                 error
	}{
		"device leaving the store":  {"../../skills", "deploy", hashOf(t, good), good, ErrInvalidDevice},
		"folder leaving the device": {laptop, "../" + desktop, hashOf(t, good), good, ErrInvalidFolder},
		"hidden folder":             {laptop, manifestName, hashOf(t, good), good, ErrInvalidFolder},
		"folder with a slash":       {laptop, "a/b", hashOf(t, good), good, ErrInvalidFolder},
		"folder ending in a dot":    {laptop, "deploy.", hashOf(t, good), good, ErrInvalidFolder},
		"another hash":              {laptop, "deploy", strings.Repeat("0", 64), good, ErrHashMismatch},
		"no hash":                   {laptop, "deploy", "", good, ErrHashMismatch},
		"Orchestrator's folder":     {laptop, "Bug-Triage", hashOf(t, good), good, ErrReserved},
		"Orchestrator's name":       {laptop, "mine", hashOf(t, reservedName), reservedName, ErrReserved},
		"link":                      {laptop, "deploy", "", link, skillbridge.ErrInvalidBundle},
		"path leaving the skill":    {laptop, "deploy", "", outside, skillbridge.ErrInvalidBundle},
		"not an archive":            {laptop, "deploy", "", []byte("hello"), skillbridge.ErrInvalidBundle},
	} {
		t.Run(name, func(t *testing.T) {
			store, dataDir, _ := newStore(t)
			if _, err := store.Put(context.Background(), tc.device, tc.folder, tc.hash, tc.packed, store.Removals(tc.device)); !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
			if entries, err := os.ReadDir(dataDir); err != nil || len(entries) != 0 {
				t.Fatalf("a refused skill left %v, %v", entries, err)
			}
		})
	}
}

func TestAComputerChangesOnlyItsOwnSkills(t *testing.T) {
	store, dataDir, _ := newStore(t)
	first, second := bundle(t, skillDoc("deploy"), entry("old.md", "old")), bundle(t, skillDoc("deploy"), entry("new.md", "new"))
	put(t, store, laptop, "deploy", first)
	put(t, store, desktop, "deploy", first)
	put(t, store, laptop, "deploy", second)
	if got := folders(t, store, laptop)["deploy"].Hash; got != hashOf(t, second) {
		t.Fatalf("hash = %s, want the second write's", got)
	}
	for path, want := range map[string]bool{
		filepath.Join(laptop, "deploy", "new.md"):  true,
		filepath.Join(laptop, "deploy", "old.md"):  false,
		filepath.Join(desktop, "deploy", "old.md"): true,
	} {
		if _, err := os.Stat(filepath.Join(dataDir, rootName, path)); (err == nil) != want {
			t.Fatalf("%s present = %v, want %v", path, err == nil, want)
		}
	}
	if err := store.DeleteAll(laptop); err != nil {
		t.Fatal(err)
	}
	if roots := Roots(dataDir); len(roots) != 1 || filepath.Base(roots[0]) != desktop {
		t.Fatalf("roots = %v, want only the other computer's", roots)
	}
	if err := store.Delete(desktop, "deploy"); err != nil || len(Roots(dataDir)) != 0 {
		t.Fatalf("delete the last skill: %v, roots = %v", err, Roots(dataDir))
	}
}

func TestAnUploadCannotLandAfterItsComputerTookItsSkillsBack(t *testing.T) {
	store, _, _ := newStore(t)
	packed := bundle(t, skillDoc("deploy"))
	begun := store.Removals(laptop)
	if err := store.DeleteAll(laptop); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Put(context.Background(), laptop, "deploy", hashOf(t, packed), packed, begun); !errors.Is(err, ErrWithdrawn) {
		t.Fatalf("late upload: got %v, want %v", err, ErrWithdrawn)
	}
	ended, end := context.WithCancel(context.Background())
	end()
	if _, err := store.Put(ended, laptop, "deploy", hashOf(t, packed), packed, store.Removals(laptop)); !errors.Is(err, ErrWithdrawn) {
		t.Fatalf("ended upload: got %v, want %v", err, ErrWithdrawn)
	}
	if left := folders(t, store, laptop); len(left) != 0 {
		t.Fatalf("stored anyway: %v", left)
	}
	put(t, store, laptop, "deploy", packed)
}

func TestADamagedManifestStillListsItsSkillsForRemoval(t *testing.T) {
	store, dataDir, _ := newStore(t)
	put(t, store, laptop, "deploy", bundle(t, skillDoc("deploy")))
	dir := filepath.Join(dataDir, rootName, laptop)
	if err := os.WriteFile(filepath.Join(dir, manifestName), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	if skill, found := folders(t, store, laptop)["deploy"]; !found || skill.Hash != "" {
		t.Fatalf("got %+v, found %v; want it listed without a hash", skill, found)
	}
	if err := store.Delete(laptop, "deploy"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "deploy")); !os.IsNotExist(err) {
		t.Fatalf("the skill is still on disk: %v", err)
	}
}

func TestARenameInCaseOnlySurvivesDeletingTheOldName(t *testing.T) {
	store, dataDir, _ := newStore(t)
	packed := bundle(t, skillDoc("deploy"))
	put(t, store, laptop, "Deploy", packed)
	put(t, store, laptop, "deploy", packed)
	if err := store.Delete(laptop, "Deploy"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dataDir, rootName, laptop, "deploy", "SKILL.md")); err != nil {
		t.Fatalf("the renamed skill is gone: %v", err)
	}
	if got := folders(t, store, laptop); len(got) != 1 || got["deploy"].Hash == "" {
		t.Fatalf("skills = %v", got)
	}
}

func TestLimitsHoldForOneComputersSkillsTogether(t *testing.T) {
	store, _, _ := newStore(t)
	packed := bundle(t, skillDoc("deploy"), entry("data.txt", strings.Repeat("x", 600)))
	store.total = 1000
	put(t, store, laptop, "deploy", packed)
	put(t, store, laptop, "deploy", packed)
	if _, err := store.Put(context.Background(), laptop, "second", hashOf(t, packed), packed, store.Removals(laptop)); !errors.Is(err, ErrFull) {
		t.Fatalf("err = %v, want ErrFull", err)
	}
	if got := folders(t, store, laptop); len(got) != 1 {
		t.Fatalf("skills = %v", got)
	}
}

func TestOverriddenOnlyByADifferentInstalledSkill(t *testing.T) {
	store, _, home := newStore(t)
	packed := bundle(t, skillDoc("deploy"))
	installed := filepath.Join(home, ".claude", "skills", "deploy")
	if _, err := skillbridge.UnpackSkill(bytes.NewReader(packed), installed, skillbridge.BundleLimits); err != nil {
		t.Fatal(err)
	}
	if put(t, store, laptop, "deploy", packed).Overridden {
		t.Fatal("the same skill on both computers counts as a difference")
	}
	if err := os.WriteFile(filepath.Join(installed, "extra.md"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !folders(t, store, laptop)["deploy"].Overridden {
		t.Fatal("a different installed skill of the same name is not reported")
	}
}
