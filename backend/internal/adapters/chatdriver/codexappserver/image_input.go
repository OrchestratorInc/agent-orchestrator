package codexappserver

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"strings"

	"github.com/aoagents/agent-orchestrator/backend/internal/attachmentstore"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// App-server replays inline image inputs with later turns. Apply a cumulative
// budget to decoded bytes here so every caller (and every retry) has the same cap.
const maxCodexInlineImageBytes = 4 << 20

func codexImageMIME(value string) string {
	switch mime := strings.ToLower(strings.TrimSpace(value)); mime {
	case "image/jpg":
		return "image/jpeg"
	case "image/png", "image/jpeg", "image/gif", "image/webp":
		return mime
	default:
		return ""
	}
}

func decodeCodexImage(value string) ([]byte, error) {
	data, err := base64.StdEncoding.DecodeString(strings.TrimSpace(value))
	if err != nil || len(data) == 0 {
		return nil, fmt.Errorf("%w: image requires nonempty base64 data", ports.ErrChatNativeImageUnsupported)
	}
	return data, nil
}

type stagedImageLookup func(context.Context, string) func([]byte) string

// Current desktop/mobile and older staged attachment markers. Only straight
// filenames in the AO-owned directory are eligible; attachmentstore.Open
// confines lookup to this session's canonical regular files.
var stagedImageRefs = regexp.MustCompile(`(?m)^- \.ao/attachments/((?:image|attachment)-[A-Za-z0-9][A-Za-z0-9_.-]*)$`)

func canonicalStagedImageLookup(dataDir string, sessionID domain.SessionID) stagedImageLookup {
	store := attachmentstore.New(dataDir)
	return func(ctx context.Context, text string) func([]byte) string {
		// Anonymous native blocks have no filename. Index named canonical files
		// once per requested size and cache their digests, never re-read them
		// per image. Bound aggregate reads independently of the named paths.
		const maxCandidateFiles, maxCandidateBytes = 32, 25 << 20
		var texts []string
		if encoded, ok := strings.CutPrefix(text, ports.ChatQueuedBatchHeader); ok {
			var batch []struct{ Text string }
			if json.Unmarshal([]byte(encoded), &batch) == nil {
				for _, item := range batch {
					texts = append(texts, item.Text)
				}
			}
		} else {
			texts = []string{text}
		}
		var candidates [][]string
		for _, part := range texts {
			if len(candidates) >= maxCandidateFiles {
				break
			}
			candidates = append(candidates, stagedImageRefs.FindAllStringSubmatch(part, maxCandidateFiles-len(candidates))...)
		}
		seenSizes := make(map[int]bool)
		digests := make(map[[sha256.Size]byte]string)
		var read int64
		return func(data []byte) string {
			size := len(data)
			received := sha256.Sum256(data)
			if !seenSizes[size] {
				seenSizes[size] = true
				names := make(map[string]bool)
				for _, match := range candidates {
					if names[match[1]] || read+int64(size)+1 > maxCandidateBytes {
						continue
					}
					names[match[1]] = true
					file, info, err := store.Open(ctx, sessionID, match[1])
					if err != nil {
						continue
					}
					if info.Size() == int64(size) {
						hash := sha256.New()
						n, copyErr := io.Copy(hash, io.LimitReader(file, int64(size)+1))
						read += n
						if copyErr == nil && n == int64(size) {
							digests[[sha256.Size]byte(hash.Sum(nil))] = attachmentstore.WorkspaceDir + "/" + match[1]
						}
					}
					_ = file.Close()
				}
			}
			return digests[received]
		}
	}
}

// ValidateNativeImages lets chat reject an image with no provider or staged-file
// representation before recording a new user turn or changing an existing one.
func (c *conversation) ValidateNativeImages(ctx context.Context, msg ports.ChatUserMessage) error {
	_, err := c.inlineNativeImages(ctx, msg)
	return err
}

func (c *conversation) inlineNativeImages(ctx context.Context, msg ports.ChatUserMessage) (map[int]string, error) {
	staged := make(map[int]string)
	inlineBytes := 0
	var matchesStagedFile func([]byte) string
	for index, item := range msg.Content {
		if item.Type != "image" {
			continue
		}
		mimeType := codexImageMIME(item.MIMEType)
		data, err := decodeCodexImage(item.Data)
		if err != nil {
			return nil, err
		}
		if mimeType == "" || inlineBytes+len(data) > maxCodexInlineImageBytes {
			// Desktop and mobile stage the original bytes and name them in the
			// prompt. Keep that existing workspace delivery, but never drop an
			// image just because the prompt names some unrelated attachment.
			if matchesStagedFile == nil && c.stagedImages != nil {
				matchesStagedFile = c.stagedImages(ctx, msg.Text)
			}
			if matchesStagedFile != nil {
				if path := matchesStagedFile(data); path != "" {
					staged[index] = path
					continue
				}
			}
			if mimeType == "" {
				return nil, fmt.Errorf("%w: unsupported Codex image MIME type %q; attach it as a workspace file", ports.ErrChatNativeImageUnsupported, item.MIMEType)
			}
			return nil, fmt.Errorf("%w: Codex accepts up to 4 MiB of inline images per message; attach the remaining images as workspace files", ports.ErrChatNativeImageUnsupported)
		}
		inlineBytes += len(data)
	}
	return staged, nil
}
