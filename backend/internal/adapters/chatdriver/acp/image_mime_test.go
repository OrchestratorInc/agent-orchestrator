package acp

import (
	"bytes"
	"encoding/base64"
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/ports"
)

var (
	pngBytes  = []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
	jpegBytes = []byte("\xff\xd8\xff\xe0\x00\x10JFIF\x00")
	gifBytes  = []byte("GIF89a\x01\x00\x01\x00")
	webpBytes = []byte("RIFF\x24\x00\x00\x00WEBPVP8 ")
)

func b64(data []byte) string { return base64.StdEncoding.EncodeToString(data) }

func TestImageMIMETypeUsesTheBytesSignature(t *testing.T) {
	large := append(append([]byte{}, jpegBytes...), bytes.Repeat([]byte{0x42}, 64<<10)...)
	cases := []struct {
		name, data, declared, want string
	}{
		{"png declared as jpeg", b64(pngBytes), "image/jpeg", "image/png"},
		{"jpeg declared as png", b64(jpegBytes), "image/png", "image/jpeg"},
		{"gif declared as png", b64(gifBytes), "image/png", "image/gif"},
		{"webp declared as jpeg", b64(webpBytes), "image/jpeg", "image/webp"},
		{"large jpeg declared as png", b64(large), "image/png", "image/jpeg"},
		{"matching type is unchanged", b64(pngBytes), "image/png", "image/png"},
		{"unknown bytes keep the declared type", b64([]byte("not an image")), "image/png", "image/png"},
		{"invalid base64 keeps the declared type", "!!!not-base64!!!", "image/jpeg", "image/jpeg"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := imageMIMEType(tc.data, tc.declared); got != tc.want {
				t.Fatalf("imageMIMEType() = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestPromptContentLabelsImagesByTheirBytes(t *testing.T) {
	c := &conversation{capabilities: ports.ChatCapabilities{ports.ChatCapabilityImages: true}}
	data := b64(pngBytes)
	prompt, err := c.promptContent(ports.ChatUserMessage{Content: []ports.ChatContent{
		{Type: "image", Data: data, MIMEType: "image/jpeg"},
	}})
	if err != nil {
		t.Fatalf("promptContent: %v", err)
	}
	if len(prompt) != 1 || prompt[0].Image == nil {
		t.Fatalf("prompt = %#v, want one image block", prompt)
	}
	if got := prompt[0].Image.MimeType; got != "image/png" {
		t.Fatalf("image block MIME type = %q, want image/png", got)
	}
	if prompt[0].Image.Data != data {
		t.Fatal("image data changed")
	}
}
