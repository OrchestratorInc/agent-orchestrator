package chat_test

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mediadetect"
	chatsvc "github.com/OrchestratorInc/agent-orchestrator/backend/internal/service/chat"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/storage/sqlite/store"
)

type mediaDetail struct {
	Event string `json:"event"`
	Media struct {
		ID       string `json:"id"`
		Kind     string `json:"kind"`
		MIMEType string `json:"mimeType"`
		Title    string `json:"title"`
		Caption  string `json:"caption"`
		Filename string `json:"filename"`
		Bytes    int64  `json:"bytes"`
		Path     string `json:"path"`
		Width    int    `json:"width"`
		Height   int    `json:"height"`
	} `json:"media"`
}

func mediaRows(s store.ConversationSnapshot) []domain.ConversationActivity {
	var rows []domain.ConversationActivity
	for _, a := range s.Activities {
		var d mediaDetail
		if a.Kind == domain.ActivityKindSystem && json.Unmarshal(a.Detail, &d) == nil && d.Event == "media" {
			rows = append(rows, a)
		}
	}
	return rows
}

func sampleMP4() []byte {
	buf := make([]byte, 24)
	binary.BigEndian.PutUint32(buf[:4], 24)
	copy(buf[4:8], "ftyp")
	copy(buf[8:12], "isom")
	copy(buf[16:20], "iso2")
	copy(buf[20:24], "avc1")
	return buf
}

func samplePNG() []byte {
	return []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde")
}

func TestPublishMediaPhotoAndVideoOnRunningTurn(t *testing.T) {
	h, _ := steerHarness(t)
	ctx := context.Background()

	videoBytes := sampleMP4()
	uploadID, _, err := h.renders.Upload(ctx, bytes.NewReader(videoBytes))
	if err != nil {
		t.Fatalf("Upload: %v", err)
	}

	res, err := h.svc.PublishMedia(ctx, testSession, chatsvc.MediaInput{
		UploadID: uploadID,
		Title:    "  Login demo  ",
		Caption:  "Smooth transition after fix",
		Filename: "/tmp/demo.mp4",
		Artifact: true,
	})
	if err != nil {
		t.Fatalf("PublishMedia video: %v", err)
	}
	if res.Kind != mediadetect.KindVideo || res.MIMEType != "video/mp4" || res.Bytes != int64(len(videoBytes)) {
		t.Fatalf("result = %+v", res)
	}
	wantPath := "/api/v1/sessions/" + string(testSession) + "/media/" + res.MediaID
	if res.Path != wantPath {
		t.Fatalf("path = %q, want %q", res.Path, wantPath)
	}
	if res.ArtifactPath == "" || filepath.Base(res.ArtifactPath) != "Login demo.mp4" {
		t.Fatalf("ArtifactPath = %q, want Login demo.mp4", res.ArtifactPath)
	}
	artData, err := os.ReadFile(res.ArtifactPath)
	if err != nil || !bytes.Equal(artData, videoBytes) {
		t.Fatalf("artifact bytes mismatch: err=%v len=%d", err, len(artData))
	}

	// Open canonical media file and verify contents.
	f, _, err := h.renders.OpenMedia(ctx, testSession, res.MediaID)
	if err != nil {
		t.Fatalf("OpenMedia: %v", err)
	}
	stored, _ := io.ReadAll(f)
	_ = f.Close()
	if !bytes.Equal(stored, videoBytes) {
		t.Fatalf("stored video bytes mismatch")
	}

	// Also test inline photo bytes directly.
	photoBytes := samplePNG()
	photoRes, err := h.svc.PublishMedia(ctx, testSession, chatsvc.MediaInput{
		Data:     photoBytes,
		Filename: "screenshot.png",
	})
	if err != nil {
		t.Fatalf("PublishMedia photo: %v", err)
	}
	if photoRes.Kind != mediadetect.KindImage || photoRes.MIMEType != "image/png" {
		t.Fatalf("photo result = %+v", photoRes)
	}

	snapshot := h.awaitSnapshot(t, func(s store.ConversationSnapshot) bool { return len(mediaRows(s)) == 2 })
	rows := mediaRows(snapshot)
	var first, second mediaDetail
	_ = json.Unmarshal(rows[0].Detail, &first)
	_ = json.Unmarshal(rows[1].Detail, &second)
	if first.Media.ID != res.MediaID || first.Media.Caption != "Smooth transition after fix" || first.Media.Filename != "demo.mp4" {
		t.Errorf("first media detail = %+v", first)
	}
	if second.Media.ID != photoRes.MediaID || second.Media.Title != "screenshot.png" {
		t.Errorf("second media detail = %+v", second)
	}
	// A photo records its pixel size so the thread can hold its box while it
	// loads; this video has no track header (no moov box), so it records none.
	if second.Media.Width != 1 || second.Media.Height != 1 {
		t.Errorf("photo size = %dx%d, want 1x1", second.Media.Width, second.Media.Height)
	}
	if first.Media.Width != 0 || first.Media.Height != 0 {
		t.Errorf("video size = %dx%d, want none", first.Media.Width, first.Media.Height)
	}
}

func TestPublishMediaRejectsNonMediaAndCleansUpOnNoActiveTurn(t *testing.T) {
	h, _ := steerHarness(t)
	ctx := context.Background()

	// Disguised text file must be rejected by magic bytes.
	if _, err := h.svc.PublishMedia(ctx, testSession, chatsvc.MediaInput{
		Data:     []byte("not a real png file"),
		Filename: "secret.png",
	}); !errors.Is(err, chatsvc.ErrMediaInvalid) {
		t.Fatalf("non-media err = %v, want ErrMediaInvalid", err)
	}

	// Idle session must return ErrNoActiveTurn and leave no orphan files.
	idle := newHarnessForHarness(t, domain.HarnessCodex)
	if _, err := idle.svc.PublishMedia(ctx, testSession, chatsvc.MediaInput{
		Data:     samplePNG(),
		Filename: "late.png",
	}); !errors.Is(err, chatsvc.ErrNoActiveTurn) {
		t.Fatalf("idle publish err = %v, want ErrNoActiveTurn", err)
	}
	entries, _ := os.ReadDir(filepath.Join(idle.rendersDir, "attachments", string(testSession)))
	if len(entries) != 0 {
		t.Fatalf("orphan media files: %v", entries)
	}
}
