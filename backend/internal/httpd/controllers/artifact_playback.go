package controllers

import (
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/playbackcopy"
	previewutil "github.com/OrchestratorInc/agent-orchestrator/backend/internal/preview"
)

// playbackQuery asks for the file a video is best played from.
const playbackQuery = "playback"

// opensPlayback is whether a player asks for a video from its start. One that
// asks for a later part is reading the original, from before the switch went on.
func opensPlayback(r *http.Request) bool {
	from := r.Header.Get("Range")
	return r.URL.Query().Has(playbackQuery) && (from == "" || strings.HasPrefix(from, "bytes=0-"))
}

// redirectToPlayback sends a player to the video's copy, or to the video while
// it has none. A player reads one file in many requests, which all follow the
// first redirect, so a copy finished meanwhile never mixes with the original.
func redirectToPlayback(w http.ResponseWriter, r *http.Request, root, asset string) {
	file, _, _, err := previewutil.OpenWorkspaceFile(root, asset)
	if err != nil {
		writeArtifactFileNotFound(w, r)
		return
	}
	defer func() { _ = file.Close() }()
	query := r.URL.Query()
	query.Del(playbackQuery)
	_, tail, _ := strings.Cut(r.URL.EscapedPath(), "/preview/files/")
	to := "./" + path.Base(tail)
	if name, err := playbackcopy.Name(file); err == nil && hasFile(root, name) {
		to = strings.Repeat("../", strings.Count(tail, "/")) + filepath.ToSlash(name)
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Location", to+"?"+query.Encode())
	w.WriteHeader(http.StatusFound)
}

func hasFile(dir, name string) bool {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return false
	}
	defer func() { _ = root.Close() }()
	_, err = root.Stat(name)
	return err == nil
}
