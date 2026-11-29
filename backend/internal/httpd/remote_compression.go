package httpd

import (
	"bufio"
	"compress/zlib"
	"io"
	"net"
	"net/http"
	"strings"

	"github.com/go-chi/chi/v5/middleware"
)

// remoteJSONCompressionLevel is the gzip/deflate level for remote JSON. A remote
// client usually reads over a host's upload or a tunnel, where bytes cost more
// than the daemon's CPU. Measured on conversation responses on one M1 core,
// level 6 sends history pages 15% smaller than BestSpeed (level 1) and the
// refreshes while a reply streams 8% smaller, for about 0.3 ms more per 60 KB
// page and 35 µs more per refresh. Level 9 costs 2.7 times level 6's CPU for 1-3 more points.
const remoteJSONCompressionLevel = 6

// remoteEventStreamCompressionHeader is how a remote client asks for its event
// stream compressed, with "1"; Accept-Encoding still picks the encoding. Without
// it an event stream stays identity even when Accept-Encoding allows gzip: a
// phone's HTTP stack advertises gzip on the app's behalf, and an intermediary
// can hold back or re-encode a compressed stream, so only a client that knows
// each flushed frame reaches its reader at once may ask. On a stream of change
// notices, one gzip stream flushed per event sends each in about a tenth of
// its bytes (about 330 B down to 32 B).
const remoteEventStreamCompressionHeader = "X-AO-Event-Stream-Compression"

// remoteJSONCompression compresses remote JSON, and a remote event stream whose
// client asks for it (remoteEventStreamCompressionHeader). Chi retains
// responsibility for content types, existing encodings and streaming/upgrade
// writer interfaces; its Flush ends a deflate block with a sync flush, so every
// flushed event decodes on arrival. Its pinned version does not negotiate
// Accept-Encoding quality values.
func remoteJSONCompression(next http.Handler) http.Handler {
	compressor := middleware.NewCompressor(remoteJSONCompressionLevel, "application/json", "text/event-stream")
	// HTTP deflate requires zlib framing; chi's default encoder emits raw DEFLATE.
	compressor.SetEncoder("deflate", func(w io.Writer, level int) io.Writer {
		writer, err := zlib.NewWriterLevel(w, level)
		if err != nil {
			return nil
		}
		return writer
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Apply Vary at the final header boundary, including identity responses
		// and 304s that bypass chi's encoder.
		w = &remoteJSONResponseWriter{ResponseWriter: w}
		encoding := preferredRemoteEncoding(r.Header.Values("Accept-Encoding"))
		if encoding == "" || r.Header.Get("Range") != "" {
			next.ServeHTTP(w, r)
			return
		}

		// Give chi only the negotiated encoding, while the actual handler (which
		// may proxy the request) still sees the original, unmodified headers.
		negotiated := r.Clone(r.Context())
		negotiated.Header.Set("Accept-Encoding", encoding)
		eventStream := r.Header.Get(remoteEventStreamCompressionHeader) == "1"
		compressor.Handler(http.HandlerFunc(func(encoded http.ResponseWriter, _ *http.Request) {
			next.ServeHTTP(&remoteJSONResponseWriter{ResponseWriter: encoded, uncompressed: w, eventStream: eventStream}, r)
		})).ServeHTTP(w, negotiated)
	})
}

// Decide before chi commits headers: a partial response must bypass its encoder,
// and a strong validator cannot describe both the original and encoded bytes.
// The outer instance has no uncompressed writer and preserves Vary after any
// handler or encoder header changes; the inner instance enforces encoding rules.
type remoteJSONResponseWriter struct {
	http.ResponseWriter
	uncompressed http.ResponseWriter
	eventStream  bool // the client asked for a compressed event stream
	wroteHeader  bool
}

func (w *remoteJSONResponseWriter) WriteHeader(status int) {
	if !w.wroteHeader {
		w.wroteHeader = true
		// Chi matches the media type exactly as written, without parameters.
		contentType, _, _ := strings.Cut(w.Header().Get("Content-Type"), ";")
		if w.uncompressed == nil {
			addVary(w.Header(), "Accept-Encoding")
			if contentType == "text/event-stream" {
				addVary(w.Header(), remoteEventStreamCompressionHeader)
			}
		} else if status == http.StatusPartialContent || (contentType == "text/event-stream" && !w.eventStream) {
			w.ResponseWriter = w.uncompressed
		} else {
			// ServeContent removes Content-Type on 304. Without that type, use a
			// weak validator conservatively: compression was negotiated, and a
			// cached encoded representation must not acquire a strong raw tag.
			if (contentType == "application/json" || contentType == "text/event-stream" || (status == http.StatusNotModified && contentType == "")) && w.Header().Get("Content-Encoding") == "" {
				if etag := w.Header().Get("ETag"); strings.HasPrefix(etag, `"`) {
					w.Header().Set("ETag", "W/"+etag)
				}
			}
			if status == http.StatusNotModified {
				w.ResponseWriter = w.uncompressed // A 304 never has an encoded body.
			}
		}
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *remoteJSONResponseWriter) Write(body []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(body)
}

func (w *remoteJSONResponseWriter) FlushError() error {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return http.NewResponseController(w.ResponseWriter).Flush()
}

func (w *remoteJSONResponseWriter) Flush() { _ = w.FlushError() }

func (w *remoteJSONResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return http.NewResponseController(w.ResponseWriter).Hijack()
}

func (w *remoteJSONResponseWriter) Push(target string, opts *http.PushOptions) error {
	if pusher, ok := w.ResponseWriter.(http.Pusher); ok {
		return pusher.Push(target, opts)
	}
	return http.ErrNotSupported
}

func (w *remoteJSONResponseWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// addVary names a request header the response varies by, unless Vary already
// names it or is "*".
func addVary(h http.Header, name string) {
	for _, field := range h.Values("Vary") {
		for _, token := range strings.Split(field, ",") {
			token = strings.TrimSpace(token)
			if token == "*" || strings.EqualFold(token, name) {
				return
			}
		}
	}
	h.Add("Vary", name)
}

func preferredRemoteEncoding(fields []string) string {
	qualities := make(map[string]int, 4)
	for _, field := range fields {
		for _, entry := range strings.Split(field, ",") {
			coding, weight, weighted := strings.Cut(entry, ";")
			coding = strings.ToLower(strings.TrimSpace(coding))
			switch coding {
			case "gzip", "deflate", "identity", "*":
			default:
				continue
			}
			quality := 1000
			if weighted {
				key, value, ok := strings.Cut(strings.TrimSpace(weight), "=")
				quality = 0
				if ok && strings.EqualFold(strings.TrimSpace(key), "q") {
					quality = remoteEncodingQuality(strings.TrimSpace(value))
				}
			}
			// Conflicting duplicates are ambiguous; never override a rejection.
			if previous, ok := qualities[coding]; !ok || quality < previous {
				qualities[coding] = quality
			}
		}
	}

	var selected string
	best := 0
	for _, coding := range []string{"gzip", "deflate"} {
		quality, explicit := qualities[coding]
		if !explicit {
			quality = qualities["*"]
		}
		if quality > best {
			selected, best = coding, quality
		}
	}
	if qualities["identity"] > best {
		return ""
	}
	return selected
}

// RFC 9110 section 12.4.2: 0..1, at most three fractional digits. Invalid
// weights are treated as rejections rather than permission to compress.
func remoteEncodingQuality(value string) int {
	if value == "0" {
		return 0
	}
	if value == "1" {
		return 1000
	}
	whole, fraction, ok := strings.Cut(value, ".")
	if !ok || (whole != "0" && whole != "1") || len(fraction) > 3 {
		return 0
	}
	quality, scale := 0, 100
	for _, digit := range fraction {
		if digit < '0' || digit > '9' {
			return 0
		}
		quality += int(digit-'0') * scale
		scale /= 10
	}
	if whole == "1" {
		if quality != 0 {
			return 0
		}
		return 1000
	}
	return quality
}
