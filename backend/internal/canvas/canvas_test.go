package canvas

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
)

const session = domain.SessionID("s-1")

func ptr[T any](v T) *T { return &v }

func newFrame(title string, w, h int, html string) FrameInput {
	return FrameInput{Title: ptr(title), Width: ptr(w), Height: ptr(h), HTML: ptr(html)}
}

func TestReadEmptyCanvas(t *testing.T) {
	doc, err := NewStore(t.TempDir()).Read(session)
	if err != nil {
		t.Fatal(err)
	}
	if doc.Revision != 0 || len(doc.Frames) != 0 || doc.Frames == nil {
		t.Fatalf("empty canvas = %+v", doc)
	}
}

func TestPutPlacesNewFramesInARow(t *testing.T) {
	store := NewStore(t.TempDir())
	doc, ids, err := store.Put(session, []FrameInput{
		newFrame("Home screen", 390, 844, "<p>home</p>"),
		newFrame("Home screen", 390, 844, "<p>alt</p>"),
		{ID: "settings", Title: ptr("Settings"), X: ptr(0), Y: ptr(1000), Width: ptr(1200), Height: ptr(800), HTML: ptr("<p>s</p>")},
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"home-screen", "home-screen-2", "settings"}; !equal(ids, want) {
		t.Fatalf("ids = %v, want %v", ids, want)
	}
	got := [][2]int{}
	for _, f := range doc.Frames {
		got = append(got, [2]int{f.X, f.Y})
	}
	if want := [][2]int{{0, 0}, {390 + FrameGap, 0}, {0, 1000}}; len(got) != 3 || got[0] != want[0] || got[1] != want[1] || got[2] != want[2] {
		t.Fatalf("places = %v, want %v", got, want)
	}
	if doc.Revision != 1 {
		t.Fatalf("revision = %d, want 1", doc.Revision)
	}
	html, err := store.FrameHTML(session, "home-screen-2")
	if err != nil || string(html) != "<p>alt</p>" {
		t.Fatalf("FrameHTML = %q, %v", html, err)
	}
}

func TestPutUpdatesOnlyGivenFields(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, _, err := store.Put(session, []FrameInput{newFrame("Card", 300, 200, "<p>v1</p>")}); err != nil {
		t.Fatal(err)
	}
	doc, _, err := store.Put(session, []FrameInput{{ID: "card", X: ptr(40), Y: ptr(-20)}})
	if err != nil {
		t.Fatal(err)
	}
	f := doc.Frames[0]
	if f.X != 40 || f.Y != -20 || f.Width != 300 || f.Title != "Card" || f.Revision != 2 {
		t.Fatalf("frame = %+v", f)
	}
	if html, _ := store.FrameHTML(session, "card"); string(html) != "<p>v1</p>" {
		t.Fatalf("a move rewrote the page: %q", html)
	}
}

func TestPutRejectsBadInputAndWritesNothing(t *testing.T) {
	cases := map[string]FrameInput{
		"no title":     {Width: ptr(100), Height: ptr(100), HTML: ptr("x")},
		"no size":      {Title: ptr("a"), HTML: ptr("x")},
		"no html":      {Title: ptr("a"), Width: ptr(100), Height: ptr(100)},
		"tiny":         newFrame("a", 4, 100, "x"),
		"bad id":       {ID: "Bad ID", Title: ptr("a"), Width: ptr(100), Height: ptr(100), HTML: ptr("x")},
		"empty html":   newFrame("a", 100, 100, "  "),
		"far away":     {Title: ptr("a"), X: ptr(MaxCoordinate + 1), Width: ptr(100), Height: ptr(100), HTML: ptr("x")},
		"blank title":  newFrame(" ", 100, 100, "x"),
		"traversal id": {ID: "../x", Title: ptr("a"), Width: ptr(100), Height: ptr(100), HTML: ptr("x")},
	}
	for name, in := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			store := NewStore(dir)
			_, _, err := store.Put(session, []FrameInput{newFrame("ok", 100, 100, "x"), in})
			if !errors.Is(err, ErrInvalid) {
				t.Fatalf("err = %v, want ErrInvalid", err)
			}
			if _, err := os.Stat(filepath.Join(dir, "canvas")); !os.IsNotExist(err) {
				t.Fatalf("a rejected batch wrote the canvas: %v", err)
			}
		})
	}
}

func TestDeleteRemovesFramesAndPages(t *testing.T) {
	dir := t.TempDir()
	store := NewStore(dir)
	if _, _, err := store.Put(session, []FrameInput{newFrame("A", 100, 100, "a"), newFrame("B", 100, 100, "b")}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Delete(session, []string{"a", "missing"}); !errors.Is(err, ErrFrameNotFound) {
		t.Fatalf("delete of a missing frame: %v", err)
	}
	doc, err := store.Delete(session, []string{"a"})
	if err != nil {
		t.Fatal(err)
	}
	if len(doc.Frames) != 1 || doc.Frames[0].ID != "b" {
		t.Fatalf("frames = %+v", doc.Frames)
	}
	if _, err := store.FrameHTML(session, "a"); !errors.Is(err, ErrFrameNotFound) {
		t.Fatalf("deleted page still readable: %v", err)
	}
}

func TestDirRejectsUnsafeSessionIDs(t *testing.T) {
	store := NewStore(t.TempDir())
	for _, id := range []domain.SessionID{"", ".", "..", "a/b", `a\b`} {
		if _, err := store.Dir(id); err == nil {
			t.Errorf("Dir(%q) accepted an unsafe id", id)
		}
	}
}

func TestSubscribeSignalsChanges(t *testing.T) {
	store := NewStore(t.TempDir())
	changes, stop := store.Subscribe(session)
	defer stop()
	other, stopOther := store.Subscribe("other")
	defer stopOther()
	if _, _, err := store.Put(session, []FrameInput{newFrame("A", 100, 100, "a")}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-changes:
	case <-time.After(time.Second):
		t.Fatal("no change signal")
	}
	select {
	case <-other:
		t.Fatal("another session's subscriber was signalled")
	default:
	}
}

func equal(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestPutRestoresPagesWhenTheManifestWriteFails(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a read-only directory the test user cannot write")
	}
	store := NewStore(t.TempDir())
	if _, _, err := store.Put(session, []FrameInput{{ID: "a", Title: ptr("A"), Width: ptr(100), Height: ptr(100), HTML: ptr("<p>old</p>")}}); err != nil {
		t.Fatal(err)
	}
	dir, _ := store.Dir(session)
	// Pages can still be written under frames/, but the manifest cannot be replaced.
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })

	_, _, err := store.Put(session, []FrameInput{
		{ID: "a", HTML: ptr("<p>new</p>")},
		{ID: "b", Title: ptr("B"), Width: ptr(100), Height: ptr(100), HTML: ptr("<p>b</p>")},
	})
	if err == nil {
		t.Fatal("put succeeded with a read-only canvas folder")
	}
	if html, err := store.FrameHTML(session, "a"); err != nil || string(html) != "<p>old</p>" {
		t.Fatalf("frame a = %q, %v; want the page from before the failed put", html, err)
	}
	if _, err := store.FrameHTML(session, "b"); !errors.Is(err, ErrFrameNotFound) {
		t.Fatalf("frame b page left behind: %v", err)
	}
	// The listed page was never touched, and the change's own pages are gone.
	if names := framePages(t, dir); !slices.Equal(names, []string{"a.r1.html"}) {
		t.Fatalf("pages after the failed put = %v", names)
	}
	if doc, err := store.Read(session); err != nil || doc.Revision != 1 || len(doc.Frames) != 1 {
		t.Fatalf("canvas = %+v, %v", doc, err)
	}
}

func TestPutRejectsAutoPlacementPastTheBoardEdge(t *testing.T) {
	store := NewStore(t.TempDir())
	// In the board's far corner every clear spot is past its edge.
	edge := FrameInput{ID: "edge", Title: ptr("Edge"), X: ptr(MaxCoordinate), Y: ptr(MaxCoordinate), Width: ptr(100), Height: ptr(100), HTML: ptr("<p>e</p>")}
	if _, _, err := store.Put(session, []FrameInput{edge}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Put(session, []FrameInput{newFrame("Next", 100, 100, "<p>n</p>")}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("auto-placed past the edge: %v", err)
	}
	// An explicit place on the board still works.
	if _, _, err := store.Put(session, []FrameInput{{Title: ptr("Next"), X: ptr(0), Y: ptr(400), Width: ptr(100), Height: ptr(100), HTML: ptr("<p>n</p>")}}); err != nil {
		t.Fatal(err)
	}
}

func TestPutPlaceIfNewPlacesOnlyTheFramesItCreates(t *testing.T) {
	store := NewStore(t.TempDir())
	at := func(doc Doc, id string) [2]int {
		for _, f := range doc.Frames {
			if f.ID == id {
				return [2]int{f.X, f.Y}
			}
		}
		t.Fatalf("no frame %q in %+v", id, doc.Frames)
		return [2]int{}
	}
	placed := func(title string) FrameInput {
		f := newFrame(title, 720, 520, "<p>"+title+"</p>")
		f.X, f.Y, f.PlaceIfNew = ptr(9000), ptr(9000), true
		return f
	}
	if _, _, err := store.Put(session, []FrameInput{newFrame("A", 720, 520, "<p>a</p>")}); err != nil {
		t.Fatal(err)
	}
	doc, _, err := store.Put(session, []FrameInput{placed("B")})
	if err != nil {
		t.Fatal(err)
	}
	if got := at(doc, "b"); got != [2]int{800, 0} {
		t.Fatalf("new frame at %v, want the canvas's place (800,0)", got)
	}
	// A frame made earlier in the call is moved by a later entry, and a frame
	// that already exists is moved as asked.
	doc, _, err = store.Put(session, []FrameInput{
		placed("C"),
		{ID: "c", Y: ptr(3000), PlaceIfNew: true},
		{ID: "a", X: ptr(-2000), PlaceIfNew: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := at(doc, "c"); got != [2]int{0, 3000} {
		t.Fatalf("frame made and moved in one call at %v, want (0,3000)", got)
	}
	if got := at(doc, "a"); got != [2]int{-2000, 0} {
		t.Fatalf("existing frame at %v, want it moved to (-2000,0)", got)
	}
}

func TestFramePagesNeedAListedFrame(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, _, err := store.Put(session, []FrameInput{newFrame("A", 100, 100, "<p>a</p>")}); err != nil {
		t.Fatal(err)
	}
	dir, _ := store.Dir(session)
	// A page a failed delete left behind.
	if err := os.WriteFile(filepath.Join(dir, "frames", "gone.html"), []byte("<p>gone</p>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.FrameHTML(session, "gone"); !errors.Is(err, ErrFrameNotFound) {
		t.Fatalf("unlisted page readable: %v", err)
	}
	if listed, err := store.HasFrame(session, "gone"); listed || err != nil {
		t.Fatalf("HasFrame(gone) = %v, %v", listed, err)
	}
	if listed, err := store.HasFrame(session, "a"); !listed || err != nil {
		t.Fatalf("HasFrame(a) = %v, %v", listed, err)
	}
}

func TestCommentsPinToFramesAndResolve(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, _, err := store.Put(session, []FrameInput{newFrame("Home", 390, 844, "<p>home</p>")}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.AddComment(session, CommentInput{FrameID: "nope", Text: "hi"}); !errors.Is(err, ErrFrameNotFound) {
		t.Fatalf("comment on a missing frame = %v", err)
	}
	if _, _, err := store.AddComment(session, CommentInput{FrameID: "home", Text: "  "}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("empty comment = %v", err)
	}
	_, first, err := store.AddComment(session, CommentInput{
		FrameID: "home", X: 5000, Y: -3, Text: " Bigger button ",
		Element: &ElementRef{Selector: "main > button", Tag: "BUTTON", Text: "Sign in"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if first.X != 390 || first.Y != 0 || first.Text != "Bigger button" || first.Element == nil || first.Element.Tag != "button" {
		t.Fatalf("comment = %+v", first)
	}
	doc, err := store.ResolveComments(session, []string{first.ID})
	if err != nil || len(doc.Comments) != 0 {
		t.Fatalf("resolve = %+v, %v", doc.Comments, err)
	}
	_, second, err := store.AddComment(session, CommentInput{FrameID: "home", Text: "again"})
	if err != nil || second.ID == first.ID {
		t.Fatalf("second comment = %+v, %v (first was %s)", second, err, first.ID)
	}
	if _, err := store.ResolveComments(session, []string{first.ID}); !errors.Is(err, ErrCommentNotFound) {
		t.Fatalf("resolving a resolved comment = %v", err)
	}
	doc, err = store.Delete(session, []string{"home"})
	if err != nil || len(doc.Comments) != 0 {
		t.Fatalf("deleting the frame kept its comments: %+v, %v", doc.Comments, err)
	}
}

func TestAreaCommentsStayInsideTheirFrame(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, _, err := store.Put(session, []FrameInput{newFrame("Home", 390, 844, "<p>home</p>")}); err != nil {
		t.Fatal(err)
	}
	_, area, err := store.AddComment(session, CommentInput{FrameID: "home", X: 300, Y: 800, Width: 200, Height: 100, Text: "Too tight"})
	if err != nil || area.Width != 90 || area.Height != 44 {
		t.Fatalf("area comment = %+v, %v", area, err)
	}
	_, spot, err := store.AddComment(session, CommentInput{FrameID: "home", X: 10, Y: 10, Width: 50, Text: "spot"})
	if err != nil || spot.Width != 0 || spot.Height != 0 {
		t.Fatalf("a comment without both sides is a spot: %+v, %v", spot, err)
	}
}

func TestMarkCommentsSentKeepsThemOpen(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, _, err := store.Put(session, []FrameInput{newFrame("Home", 390, 844, "<p>home</p>")}); err != nil {
		t.Fatal(err)
	}
	_, comment, err := store.AddComment(session, CommentInput{FrameID: "home", Text: "bigger"})
	if err != nil {
		t.Fatal(err)
	}
	if comment.Sent {
		t.Fatal("a new comment is already sent")
	}
	doc, err := store.MarkCommentsSent(session, []string{comment.ID, "gone"})
	if err != nil || len(doc.Comments) != 1 || !doc.Comments[0].Sent {
		t.Fatalf("mark sent = %+v, %v", doc.Comments, err)
	}
	again, err := store.MarkCommentsSent(session, []string{comment.ID})
	if err != nil || again.Revision != doc.Revision {
		t.Fatalf("marking twice changed the canvas: %d → %d, %v", doc.Revision, again.Revision, err)
	}
	if _, err := store.MarkCommentsSent(session, nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("no ids = %v", err)
	}
}

func framePages(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(dir, "frames"))
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	slices.Sort(names)
	return names
}

func TestPutWritesARewriteToANewPageAndDropsTheOld(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, _, err := store.Put(session, []FrameInput{{ID: "a", Title: ptr("A"), Width: ptr(100), Height: ptr(100), HTML: ptr("<p>one</p>")}}); err != nil {
		t.Fatal(err)
	}
	// A move keeps the page file; a rewrite gets a new one.
	if _, _, err := store.Put(session, []FrameInput{{ID: "a", X: ptr(40)}}); err != nil {
		t.Fatal(err)
	}
	dir, _ := store.Dir(session)
	if names := framePages(t, dir); !slices.Equal(names, []string{"a.r1.html"}) {
		t.Fatalf("pages after a move = %v", names)
	}
	if _, _, err := store.Put(session, []FrameInput{{ID: "a", HTML: ptr("<p>two</p>")}}); err != nil {
		t.Fatal(err)
	}
	if names := framePages(t, dir); !slices.Equal(names, []string{"a.r3.html"}) {
		t.Fatalf("pages after a rewrite = %v", names)
	}
	if html, err := store.FrameHTML(session, "a"); err != nil || string(html) != "<p>two</p>" {
		t.Fatalf("frame a = %q, %v", html, err)
	}
	if _, err := store.Delete(session, []string{"a"}); err != nil {
		t.Fatal(err)
	}
	if names := framePages(t, dir); len(names) != 0 {
		t.Fatalf("pages after delete = %v", names)
	}
}

func TestPutReadsAndReplacesAnUnversionedPage(t *testing.T) {
	store := NewStore(t.TempDir())
	dir, _ := store.Dir(session)
	// A canvas written before pages were versioned: no page in the manifest.
	if err := os.MkdirAll(filepath.Join(dir, "frames"), 0o700); err != nil {
		t.Fatal(err)
	}
	manifest := `{"revision":1,"frames":[{"id":"a","title":"A","x":0,"y":0,"width":100,"height":100,"revision":1}],"comments":[]}`
	if err := os.WriteFile(filepath.Join(dir, "canvas.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "frames", "a.html"), []byte("<p>old</p>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if html, err := store.FrameHTML(session, "a"); err != nil || string(html) != "<p>old</p>" {
		t.Fatalf("unversioned page = %q, %v", html, err)
	}
	if _, _, err := store.Put(session, []FrameInput{{ID: "a", HTML: ptr("<p>new</p>")}}); err != nil {
		t.Fatal(err)
	}
	if names := framePages(t, dir); !slices.Equal(names, []string{"a.r2.html"}) {
		t.Fatalf("pages after the rewrite = %v", names)
	}
}

func TestARecreatedFrameNeverReusesARevision(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, _, err := store.Put(session, []FrameInput{newFrame("Card", 300, 200, "<p>old</p>")}); err != nil {
		t.Fatal(err)
	}
	_, read, err := store.FrameSource(session, "card")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Delete(session, []string{"card"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Put(session, []FrameInput{func() FrameInput { f := newFrame("Card", 300, 200, "<p>new</p>"); f.ID = "card"; return f }()}); err != nil {
		t.Fatal(err)
	}
	// A save made from the deleted frame is refused, not written over the new one.
	if _, _, err := store.Put(session, []FrameInput{{ID: "card", HTML: ptr("<p>old edited</p>"), BaseRevision: ptr(read)}}); !errors.Is(err, ErrFrameChanged) {
		t.Fatalf("save from the deleted frame: err = %v", err)
	}
	_, fresh, err := store.FrameSource(session, "card")
	if err != nil || fresh <= read {
		t.Fatalf("recreated frame revision = %d (was %d), %v", fresh, read, err)
	}
	if _, _, err := store.Put(session, []FrameInput{{ID: "card", HTML: ptr("<p>new edited</p>"), BaseRevision: ptr(fresh)}}); err != nil {
		t.Fatalf("save from the new frame: %v", err)
	}
}

func TestPutRefusesAChangeMadeFromAStaleRevision(t *testing.T) {
	store := NewStore(t.TempDir())
	if _, _, err := store.Put(session, []FrameInput{newFrame("Card", 300, 200, "<p>v1</p>")}); err != nil {
		t.Fatal(err)
	}
	html, revision, err := store.FrameSource(session, "card")
	if err != nil || string(html) != "<p>v1</p>" || revision != 1 {
		t.Fatalf("source = %q r%d, %v", html, revision, err)
	}
	// The agent rewrites the frame after the page was read.
	if _, _, err := store.Put(session, []FrameInput{{ID: "card", HTML: ptr("<p>agent</p>")}}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Put(session, []FrameInput{{ID: "card", HTML: ptr("<p>v1 edited</p>"), BaseRevision: ptr(revision)}}); !errors.Is(err, ErrFrameChanged) {
		t.Fatalf("stale write: err = %v", err)
	}
	if html, _ := store.FrameHTML(session, "card"); string(html) != "<p>agent</p>" {
		t.Fatalf("stale write replaced the page: %q", html)
	}
	if _, _, err := store.Put(session, []FrameInput{{ID: "gone", HTML: ptr("<p>x</p>"), BaseRevision: ptr(1)}}); !errors.Is(err, ErrFrameChanged) {
		t.Fatalf("write to a missing frame: err = %v", err)
	}
	if _, _, err := store.Put(session, []FrameInput{{ID: "card", HTML: ptr("<p>agent edited</p>"), BaseRevision: ptr(2)}}); err != nil {
		t.Fatalf("current write: %v", err)
	}
}

// placeAll places frames of the given sizes one after another, as a run of
// canvas_put_frames calls without coordinates would.
func placeAll(sizes [][2]int) [][2]int {
	var frames []Frame
	got := [][2]int{}
	for _, s := range sizes {
		x, y := nextPlace(frames, s[0], s[1], nil, nil)
		frames = append(frames, Frame{X: x, Y: y, Width: s[0], Height: s[1]})
		got = append(got, [2]int{x, y})
	}
	return got
}

func repeatSize(n, w, h int) [][2]int {
	sizes := make([][2]int, n)
	for i := range sizes {
		sizes[i] = [2]int{w, h}
	}
	return sizes
}

// The renderer's nextCanvasFramePlace tests expect the same places.
func TestNextPlaceGrowsABalancedGrid(t *testing.T) {
	got := placeAll(repeatSize(9, 720, 520))
	want := [][2]int{{0, 0}, {800, 0}, {0, 600}, {800, 600}, {1600, 0}, {1600, 600}, {0, 1200}, {800, 1200}, {1600, 1200}}
	if !slices.Equal(got, want) {
		t.Fatalf("places = %v, want %v", got, want)
	}
}

func TestNextPlaceFillsARowOfPhonesBeforeWrapping(t *testing.T) {
	got := placeAll(repeatSize(7, 390, 844))
	want := [][2]int{{0, 0}, {470, 0}, {940, 0}, {1410, 0}, {1880, 0}, {2350, 0}, {0, 924}}
	if !slices.Equal(got, want) {
		t.Fatalf("places = %v, want %v", got, want)
	}
}

func TestNextPlaceFillsAHoleBeforeGrowingTheBoard(t *testing.T) {
	frames := []Frame{
		{X: 0, Y: 0, Width: 720, Height: 520},
		{X: 1600, Y: 0, Width: 720, Height: 520},
		{X: 0, Y: 600, Width: 2320, Height: 520},
	}
	if x, y := nextPlace(frames, 720, 520, nil, nil); x != 800 || y != 0 {
		t.Fatalf("place = %d,%d, want 800,0", x, y)
	}
}

// A frame given only y is placed along that line, clear of the frames on it.
func TestNextPlaceKeepsAGivenCoordinate(t *testing.T) {
	frames := []Frame{{X: 0, Y: 0, Width: 1200, Height: 100}}
	y := 0
	if x, gotY := nextPlace(frames, 1200, 100, nil, &y); x != 1280 || gotY != 0 {
		t.Fatalf("place = %d,%d, want 1280,0", x, gotY)
	}
	x := 0
	if gotX, y := nextPlace(frames, 1200, 100, &x, nil); gotX != 0 || y != 180 {
		t.Fatalf("place = %d,%d, want 0,180", gotX, y)
	}
}

// A spot past the board's edge is not chosen while a clear one is on it.
func TestNextPlaceSkipsSpotsPastTheEdge(t *testing.T) {
	frames := []Frame{{X: 0, Y: MaxCoordinate, Width: 1200, Height: 100}}
	if x, y := nextPlace(frames, 1200, 100, nil, nil); x != 1280 || y != MaxCoordinate {
		t.Fatalf("place = %d,%d, want 1280,%d", x, y, MaxCoordinate)
	}
}
