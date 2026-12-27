// Comment mode on its own, for an HTML page that has no render bootstrap: a
// cloud session's file, which the control plane serves and the desktop app
// frames (CloudArtifactFrame). It runs after comment_mode.js, in one
// function, and only in a frame. The page zooms from outside (the frame is
// scaled), so its own zoom is 1. It hears only its parent's comment state and
// asks nothing else of the page: links, scrolling and size stay the page's.
//
// In a shared session the host also sends params.selections ({ on, own, others:
// [{ id, color, quote, occurrence }] }): the page then reports its reader's
// selection (ao/selection), tints the others' and reports where they are
// (ao/selectionRects), so the host can name them. It is told no names.
if (window.parent !== window) {
  var commentMode = createCommentMode(function (method, params) {
    window.parent.postMessage({ jsonrpc: "2.0", method: method, params: params }, "*");
  }, function () { return 1; });
  window.addEventListener("message", function (e) {
    var d = e.data;
    var p = d && d.params;
    if (e.source !== window.parent || !d || d.jsonrpc !== "2.0" ||
        d.method !== "ui/notifications/host-context-changed" || !p) return;
    if (p.comments) commentMode.apply(p.comments);
    if (p.selections) applySelections(p.selections);
  });

  var sharing = false, others = [], drawn = [], reported = "", reportTimer = null, drawing = false, selectionStyle = null, selectionObserver = null;
  var tintOf = function (color) { return "color-mix(in srgb, " + color + " 38%, transparent)"; };
  var reportSelection = function () {
    reportTimer = null;
    var selected = sharing ? commentMode.selectedText() : null, key = JSON.stringify(selected);
    if (key === reported) return;
    reported = key;
    window.parent.postMessage({ jsonrpc: "2.0", method: "ao/selection", params: selected || {} }, "*");
  };
  var drawSelections = function () {
    drawing = false;
    var highlights = window.CSS && window.CSS.highlights;
    if (highlights) drawn.forEach(function (name) { highlights.delete(name); });
    drawn = [];
    var rects = [];
    others.forEach(function (person, n) {
      var range = commentMode.quotedRange(person.quote, person.occurrence);
      if (!range) return;
      if (highlights && window.Highlight) {
        highlights.set("ao-person-" + n, new window.Highlight(range));
        drawn.push("ao-person-" + n);
      }
      var lines = range.getClientRects ? range.getClientRects() : [];
      rects.push({ id: person.id, rect: commentMode.boxOf(lines.length ? lines[0] : range.getBoundingClientRect()) });
    });
    window.parent.postMessage({ jsonrpc: "2.0", method: "ao/selectionRects", params: { rects: rects } }, "*");
  };
  var scheduleSelections = function () {
    if (drawing || (!others.length && !drawn.length)) return;
    drawing = true;
    window.requestAnimationFrame(drawSelections);
  };
  var applySelections = function (state) {
    sharing = state.on === true;
    var had = others.length > 0;
    others = sharing && Array.isArray(state.others) ? state.others.filter(function (person) {
      return person && typeof person.id === "string" && typeof person.color === "string" && typeof person.quote === "string" && typeof person.occurrence === "number";
    }) : [];
    if (!selectionStyle && sharing) {
      selectionStyle = document.createElement("style");
      (document.head || document.documentElement).appendChild(selectionStyle);
    }
    if (selectionStyle) selectionStyle.textContent = (sharing && typeof state.own === "string" ? "::selection{background-color:" + tintOf(state.own) + "}" : "") +
      others.map(function (person, n) { return "::highlight(ao-person-" + n + "){background-color:" + tintOf(person.color) + "}"; }).join("");
    if (sharing) reportSelection();
    else reported = "";
    if (others.length && !selectionObserver && window.MutationObserver && document.body) {
      selectionObserver = new window.MutationObserver(scheduleSelections);
      selectionObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
    }
    if (others.length || had) {
      drawing = true;
      drawSelections();
    }
  };
  document.addEventListener("selectionchange", function () {
    if (sharing && reportTimer === null) reportTimer = window.setTimeout(reportSelection, 150);
  });
  document.addEventListener("scroll", scheduleSelections, { passive: true, capture: true });
  window.addEventListener("resize", scheduleSelections);
}
