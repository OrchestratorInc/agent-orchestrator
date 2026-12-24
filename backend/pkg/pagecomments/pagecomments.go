// Package pagecomments is comment mode for an HTML page framed by the
// Orchestrator artifact viewer: in it the element under the pointer is
// outlined, a click on it is reported to the viewer instead of acting on the
// page, and the viewer's unsent comments are tinted with numbered pins. The
// local render bootstrap runs Core; the control plane serves Script inside a
// cloud session's HTML file, so the desktop app's comments work on it too.
package pagecomments

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
)

// Core declares createCommentMode(notify, zoomOf) and nothing else. It
// contains no closing script tag, so it may be served inline.
//
//go:embed comment_mode.js
var Core string

//go:embed standalone.js
var standaloneJS string

// Script is comment mode for a page without the render bootstrap, as one
// classic script that adds no global name: it does nothing unless framed, and
// then follows the comment state its parent sends. It contains no closing
// script tag, so it may be served inline.
var Script = "(function () {\n" + Core + "\n" + standaloneJS + "\n})();"

// Version names Script, for caches keyed on a page served with it.
var Version = func() string {
	sum := sha256.Sum256([]byte(Script))
	return hex.EncodeToString(sum[:])[:12]
}()
