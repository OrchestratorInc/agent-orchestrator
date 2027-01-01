package sharepage

import (
	"reflect"
	"testing"
)

func TestFiles(t *testing.T) {
	page := `<img src="shot.png"><img src="img/a.png?v=2"><img src="shot.png">
<img src="../up.png"><img src="https://cdn.example/x.png"><video src="clip.mp4"></video>
<svg><use href="sprite.svg#a"></use></svg><a href="index.html">self</a>
<div style="background:url('bg.jpg')"></div>`
	files, skipped := Files("proof/index.html", page)
	want := []File{
		{Reference: "shot.png", Served: "shot.png", Relative: "proof/shot.png"},
		{Reference: "img/a.png?v=2", Served: "img/a.png", Relative: "proof/img/a.png"},
		{Reference: "bg.jpg", Served: "bg.jpg", Relative: "proof/bg.jpg"},
	}
	if !reflect.DeepEqual(files, want) {
		t.Fatalf("files = %+v", files)
	}
	reasons := map[string]string{}
	for _, skip := range skipped {
		reasons[skip.Reference] = skip.Reason
	}
	if reasons["../up.png"] != SkipOutside || reasons["clip.mp4"] != SkipVideo || reasons["sprite.svg#a"] != SkipSVGUse {
		t.Fatalf("skipped = %+v", skipped)
	}
	if !InFolder("proof/index.html", "proof/img/a.png") || InFolder("proof/index.html", "other/a.png") || !InFolder("index.html", "a/b.png") {
		t.Fatal("InFolder")
	}
}
