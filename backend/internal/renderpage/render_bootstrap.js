// Runs before the page's own styles and scripts. It hands the page the host
// theme and display mode, reports the page's content height, and asks the host
// to open links and, when the host asks for them, clicked images. A host that
// zooms the page (the artifact viewer) gets its pinch and Cmd+=/-/0 forwarded,
// hears when the pointer nears the bottom edge where its zoom controls float,
// and sets the page zoom. A host that keeps the page's scroll (the artifact
// viewer, to show the page again as it was left) hears where it is scrolled
// and can scroll it back.
// The messages are the MCP Apps postMessage methods, so this host could later
// show upstream MCP apps.
(function () {
  // Enabled only by the local artifact viewer, never by a page itself.
  var findEngine, findBindings = [], findRequest, findAnchor, findAnchorQuery, findOpen = false;
  var findStop, findUnobserve, findMatches, findMatchesGeneration, findStale = false;
  function findPost(method, params) {
    window.parent.postMessage({ jsonrpc: "2.0", method: method, params: params }, "*");
  }
  function cancelFind() {
    if (findStop) findStop.abort();
    findStop = undefined; findMatches = undefined; findStale = false;
    if (findEngine) findEngine.clear();
  }
  function watchFind() {
    if (findUnobserve || !findOpen || !document.body) return;
    // Content that keeps changing must not abort every search: let a running
    // search finish and paint, then ask for one fresh search. Highlights stay
    // up until the next result replaces them.
    findUnobserve = findEngine.observe(document.body, function () {
      if (!findRequest || !findRequest.query.trim() || !findOpen) return;
      if (findStop) { findStale = true; return; }
      findPost("ao/find-changed", { generation: findRequest.generation });
    });
  }
  async function runFind(params) {
    if (!findEngine || typeof params.query !== "string" || !Number.isSafeInteger(params.generation)) return;
    if (findRequest && params.generation < findRequest.generation) return;
    if (!params.query.trim()) { findRequest = params; cancelFind(); return; }
    var cached = findMatchesGeneration === params.generation && findRequest?.query === params.query ? findMatches : undefined;
    // Replace the previous search without clearing its highlights: paint swaps them.
    if (findStop) findStop.abort();
    findMatches = undefined; findStale = false;
    if (findRequest?.query !== params.query && findEngine) findEngine.clear();
    var stop = new AbortController(); findStop = stop;
    var retain = findAnchorQuery === params.query && !params.reveal && findAnchor;
    findRequest = params;
    findPost("ao/find-started", { generation: params.generation });
    try {
    var ranges = cached || await findEngine.search(document.body, params.query, stop.signal);
    if (stop.signal.aborted || findStop !== stop || findRequest !== params) return;
    findMatches = ranges; findMatchesGeneration = params.generation;
    var active = Math.max(0, Math.min(ranges.length - 1, Number.isSafeInteger(params.active) ? params.active : 0));
    var retained = retain ? findEngine.retained(ranges, findAnchor) : -1;
    if (retained >= 0) active = retained;
    var range = ranges[active];
    findAnchorQuery = params.query;
    findAnchor = findEngine.anchor(range);
    findEngine.paint(ranges, active, document);
    if (params.reveal) findEngine.reveal(ranges[active]);
    findPost("ao/find-result", { generation: params.generation, total: ranges.length, active: active });
    findStop = undefined;
    if (findStale) { findStale = false; findPost("ao/find-changed", { generation: params.generation }); }
    } catch (error) {
      if (!stop.signal.aborted && findStop === stop) { findStop = undefined; findStale = false; findPost("ao/find-error", { generation: params.generation }); }
    }
  }
  window.addEventListener("message", function (event) {
    var data = event.data, params = data && data.params;
    if (event.source !== window.parent || !data || data.jsonrpc !== "2.0" || !params || window.parent === window) return;
    if (data.method === "ao/find-configure" && params.exceptions && Array.isArray(params.bindings)) {
      if (!findEngine) {
        findEngine = createArtifactSearchEngine(params.exceptions);
        findEditableSelector = createArtifactSearchEngine.fieldSelector + "," + createArtifactSearchEngine.nativeFindSelector;
        if (!document.body) document.addEventListener("DOMContentLoaded", watchFind, { once: true });
      }
      findBindings = params.bindings;
      findOpen = params.open === true;
      reportFindFocus();
      if (findOpen) watchFind();
      else { cancelFind(); if (findUnobserve) findUnobserve(); findUnobserve = undefined; }
    } else if (data.method === "ao/find") void runFind(params);
    else if (data.method === "ao/find-cancel" && Number.isSafeInteger(params.generation) && (!findRequest || params.generation >= findRequest.generation)) {
      findRequest = { generation: params.generation, query: "" }; cancelFind();
    }
  });
  // Set with the engine, on the host's first configure: before that nothing here
  // reads it, and the bootstrap must also run where no engine is bundled.
  var findEditableSelector;
  var findEditable = false;
  function editableNode(node) {
    // Walks out of shadow roots too: an editor may sit inside a component.
    for (; node; node = node.parentElement || (node.getRootNode && node.getRootNode().host)) {
      if (node.nodeType === 1 && node.matches(findEditableSelector)) return true;
    }
    return false;
  }
  // Tells the host whether focus is in the page's own text field or editor,
  // so an Escape typed there stays the page's and does not close Find.
  function reportFindFocus() {
    if (!findEngine) return;
    var active = document.activeElement;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) active = active.shadowRoot.activeElement;
    var editable = editableNode(active);
    if (editable === findEditable) return;
    findEditable = editable;
    findPost("ao/find-focus", { editable: editable });
  }
  document.addEventListener("focusin", reportFindFocus, true);
  document.addEventListener("focusout", function () { setTimeout(reportFindFocus, 0); }, true);
  document.addEventListener("keydown", function (event) {
    if (!findEngine || event.isComposing || event.repeat) return;
    var inEditor = event.composedPath().some(function (node) { return node.nodeType === 1 && node.matches(findEditableSelector); });
    if (event.key === "Escape") {
      // While Find is open, a plain Escape outside the page's own fields is
      // Find's: the page does not also act on it. Main reports the key to the
      // host, which closes Find, so nothing is posted from here.
      if (findOpen && !inEditor && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) { event.preventDefault(); event.stopImmediatePropagation(); }
      return;
    }
    if (inEditor) return;
    var matches = findBindings.some(function (binding) {
      return (String(binding.key).toLowerCase() === String(event.key || "").toLowerCase() || binding.code && binding.code === event.code) &&
        binding.ctrl === event.ctrlKey && binding.meta === event.metaKey && binding.shift === event.shiftKey && binding.alt === event.altKey;
    });
    if (matches) { event.preventDefault(); event.stopImmediatePropagation(); findPost("ao/find-open", {}); }
  }, true);
  var theme = document.getElementById("ao-theme");
  // Created now, so it precedes the page's own styles and they win over it.
  var display = document.createElement("style");
  display.id = "ao-display";
  (document.head || document.documentElement).appendChild(display);
  var wrap = document.createElement("style");
  wrap.id = "ao-wrap";
  (document.head || document.documentElement).appendChild(wrap);
  // While zoomed the page pans by document scrolling, so a page that hides
  // its root overflow (slide decks, app shells) still scrolls.
  var zoomStyle = document.createElement("style");
  zoomStyle.id = "ao-zoom";
  (document.head || document.documentElement).appendChild(zoomStyle);
  var framed = window.parent !== window;
  var seq = 0;
  var images = document.createElement("style");
  images.id = "ao-images";
  (document.head || document.documentElement).appendChild(images);
  var openImages = false;
  function setOpenImages(next) {
    openImages = framed && next === true;
    images.textContent = openImages ? "img:not(a[href] img,button img){cursor:zoom-in}" : "";
  }
  // Fullscreen gives the page the whole dialog width: center a top-level block
  // that has a max width, and show the scrollbar. A scrollable page (AO's own
  // field) scrolls inside a capped inline frame, so it shows the scrollbar
  // too. Inline otherwise stays as it is.
  var mode, scrollable = false, wrapContent = false;
  var showScrollbar = "html{scrollbar-width:auto}html::-webkit-scrollbar{display:block}";
  // Reflow is a reader choice, so it overrides the page's fixed widths and nowrap.
  var wrapCSS = "html,body,body *{min-width:0!important;max-width:100%!important;box-sizing:border-box!important;overflow-wrap:anywhere!important;text-wrap-mode:wrap!important}" +
    "table{width:100%!important;table-layout:fixed!important}colgroup,col,th,td{width:auto!important}img,video{height:auto!important}";
  function setDisplay(nextMode, nextScrollable, nextWrapContent) {
    if (nextMode !== undefined) mode = nextMode;
    if (nextScrollable !== undefined) scrollable = nextScrollable === true;
    if (nextWrapContent !== undefined) wrapContent = nextWrapContent === true;
    display.textContent = mode === "fullscreen"
      ? "body>*{margin-inline:auto}" + showScrollbar
      : scrollable ? showScrollbar : "";
    wrap.textContent = wrapContent ? wrapCSS : "";
  }
  function applyTheme(context) {
    if (!theme || !context || typeof context.variables !== "object" || !context.variables) return;
    theme.textContent = ":root{}";
    if (!theme.sheet) return;
    var declarations = theme.sheet.cssRules[0].style;
    declarations.setProperty("color-scheme", context.appearance === "light" ? "light" : "dark");
    Object.keys(context.variables).forEach(function (name) {
      if (/^--[a-z0-9-]+$/.test(name)) declarations.setProperty(name, String(context.variables[name]));
    });
  }
  try {
    var fragment = new URLSearchParams(location.hash.slice(1));
    if (fragment.has("ao-theme")) {
      var initial = JSON.parse(fragment.get("ao-theme"));
      applyTheme(initial);
      if (initial) {
        setDisplay(initial.displayMode, initial.scrollable, initial.wrapContent);
        setOpenImages(initial.openImages);
      }
      history.replaceState(history.state, "", location.pathname + location.search);
    }
  } catch (e) {}
  // The host owns the zoom level. The page scales with a transform, without
  // relayout, keeping the point under the pinch (or the viewport's center) in
  // place; below fit it stays centered. Zoomed, it pans by native scroll.
  var zoomable = false, zoom = 1, revealPx = 0;
  function setZoom(next, anchor) {
    next = Number(next);
    if (!(next >= 0.1 && next <= 10) || next === zoom) return;
    var ax = anchor && typeof anchor.x === "number" ? anchor.x : window.innerWidth / 2;
    var ay = anchor && typeof anchor.y === "number" ? anchor.y : window.innerHeight / 2;
    var ratio = next / zoom;
    var left = (window.scrollX + ax) * ratio - ax, top = (window.scrollY + ay) * ratio - ay;
    zoom = next;
    var root = document.documentElement;
    root.style.transformOrigin = next === 1 ? "" : "0 0";
    // Below fit the page stays centered: a percentage of its own width keeps
    // that true when the pane is resized.
    root.style.transform = next === 1 ? "" :
      "translateX(" + (next < 1 ? (1 - next) * 50 : 0) + "%) scale(" + next + ")";
    zoomStyle.textContent = next === 1 ? "" : "html,body{overflow:visible!important}";
    window.scrollTo(left, top);
  }
  // A page shown again goes back to where it was scrolled. It may still be
  // laying out, so this is tried again as its size changes, until it is
  // reached, the reader takes over, or a few seconds pass. The deadline has
  // its own timer, since a page that never resizes would never check it.
  var scrollReport = false, restoreTarget = null, restoreUntil = 0, restoreTimer = 0;
  function restoreScroll() {
    if (!restoreTarget) return;
    if (Date.now() > restoreUntil) return stopRestore();
    // Instant, so a page with smooth scrolling neither animates back nor misses the check below.
    window.scrollTo({ left: restoreTarget.x, top: restoreTarget.y, behavior: "instant" });
    if (Math.abs(window.scrollX - restoreTarget.x) <= 1 && Math.abs(window.scrollY - restoreTarget.y) <= 1) stopRestore();
  }
  function stopRestore() {
    if (!restoreTarget) return;
    restoreTarget = null;
    window.clearTimeout(restoreTimer);
    scheduleScrollReport();
  }
  window.addEventListener("message", function (e) {
    var d = e.data;
    var p = d && d.params;
    if (e.source !== window.parent || !d || d.jsonrpc !== "2.0" ||
        d.method !== "ui/notifications/host-context-changed" || !p) return;
    // MCP Apps context updates may be partial; an absent field is unchanged.
    setDisplay(p.displayMode, p.scrollable, p.wrapContent);
    if (p.openImages !== undefined) setOpenImages(p.openImages);
    if (p.styles) applyTheme({ appearance: p.theme, variables: p.styles.variables });
    if (p.zoomable !== undefined) zoomable = p.zoomable === true;
    if (typeof p.zoomRevealPx === "number" && p.zoomRevealPx >= 0) revealPx = p.zoomRevealPx;
    if (p.zoom !== undefined) setZoom(p.zoom, p.zoomAnchor);
    if (p.scrollReport !== undefined) scrollReport = p.scrollReport === true;
    // The artifact viewer's comments (see applyComments below); only a framed page has them.
    if (p.comments && framed) applyComments(p.comments);
    var to = p.scrollTo;
    if (to && typeof to.x === "number" && typeof to.y === "number" && isFinite(to.x) && isFinite(to.y)) {
      window.clearTimeout(restoreTimer);
      restoreTarget = { x: to.x, y: to.y };
      restoreUntil = Date.now() + 3000;
      restoreTimer = window.setTimeout(stopRestore, 3000);
      restoreScroll();
    }
    // A host that starts listening hears where the page is now, even at its top
    // with no scroll to come; not while a restore is on its way.
    if (p.scrollReport === true) scheduleScrollReport();
  });
  if (!framed) return;
  function notify(method, params, id) {
    var message = { jsonrpc: "2.0", method: method, params: params };
    if (id !== undefined) message.id = id;
    window.parent.postMessage(message, "*");
  }
  function zoomRequest(params) {
    notify("ao/zoom", params);
  }
  // Where the page is scrolled, once a frame at most, for a host that asked.
  // Nothing is reported while a restore is on its way there.
  var scrollScheduled = false;
  function scheduleScrollReport() {
    if (!scrollReport || restoreTarget || scrollScheduled) return;
    scrollScheduled = true;
    window.requestAnimationFrame(function () {
      scrollScheduled = false;
      if (scrollReport && !restoreTarget) notify("ao/scroll", { x: window.scrollX, y: window.scrollY });
    });
  }
  window.addEventListener("scroll", scheduleScrollReport, { passive: true });
  // The reader scrolling or pressing first ends a restore.
  window.addEventListener("pointerdown", stopRestore, { capture: true, passive: true });
  window.addEventListener("touchstart", stopRestore, { capture: true, passive: true });
  // A trackpad pinch arrives as a wheel event with ctrlKey.
  window.addEventListener("wheel", function (e) {
    stopRestore();
    if (!zoomable || !e.ctrlKey) return;
    e.preventDefault();
    zoomRequest({ deltaY: e.deltaY, deltaMode: e.deltaMode, x: e.clientX, y: e.clientY });
  }, { passive: false });
  // The host's zoom controls float over the page's bottom edge, and pointer
  // moves inside the frame never reach the host; report entering that zone.
  var lastReveal = 0;
  window.addEventListener("pointermove", function (e) {
    if (!zoomable || !revealPx || window.innerHeight - e.clientY > revealPx) return;
    var now = Date.now();
    if (now - lastReveal < 250) return;
    lastReveal = now;
    zoomRequest({ reveal: true });
  }, { passive: true });
  document.addEventListener("keydown", function (e) {
    stopRestore();
    if (!zoomable || e.altKey || !(e.metaKey || e.ctrlKey)) return;
    var action = e.key === "=" || e.key === "+" ? "in" : e.key === "-" || e.key === "_" ? "out" : e.key === "0" ? "reset" : "";
    if (!action) return;
    e.preventDefault();
    zoomRequest({ action: action });
  }, true);
  document.addEventListener("click", function (event) {
    // In comment mode a click picks an element (below), and no link opens.
    if (!event.isTrusted || picking) return;
    for (var node of event.composedPath()) {
      if (!node || node.nodeType !== 1 || node.localName !== "a" || !node.hasAttribute("href")) continue;
      try {
        var destination = new URL(node.getAttribute("href"), document.baseURI);
        if (destination.protocol !== "http:" && destination.protocol !== "https:") return;
        var href = destination.href;
        var currentPage = new URL(location.href);
        destination.hash = "";
        currentPage.hash = "";
        if (destination.href === currentPage.href) return;
        event.preventDefault();
        notify("ui/open-link", { url: href }, "ao-link-" + (++seq));
      } catch (error) {}
      return;
    }
  }, true);
  window.addEventListener("click", function (e) {
    var img = e.target;
    if (!openImages || !e.isTrusted || e.defaultPrevented || !img || img.tagName !== "IMG" || img.closest("a[href],button")) return;
    var src = img.currentSrc || img.src;
    if (!/^data:image\//i.test(src)) return;
    notify("ao/open-image", { src: src, alt: img.alt });
  });
  var selectionShown = false, selectionPending = false, selectionWithText = false;
  function selectionRect(r) {
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  function reportSelection(withText) {
    selectionWithText = selectionWithText || withText === true;
    if (selectionPending) return;
    selectionPending = true;
    window.requestAnimationFrame(function () {
      var full = selectionWithText;
      selectionPending = selectionWithText = false;
      var selection = document.getSelection();
      var range = selection && selection.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
      var text = range && full ? selection.toString() : "";
      if (!range || (full && !text.trim())) {
        if (selectionShown) notify("ao/selection", { text: "" });
        selectionShown = false;
        return;
      }
      if (!full && !selectionShown) return;
      var extent = range.getBoundingClientRect(), first = extent, lines = range.getClientRects();
      for (var i = 0; i < lines.length; i++) {
        if (lines[i].width > 0 && lines[i].height > 0) { first = lines[i]; break; }
      }
      var params = { first: selectionRect(first), extent: selectionRect(extent) };
      if (full) params.text = text;
      selectionShown = true;
      notify("ao/selection", params);
    });
  }
  document.addEventListener("pointerup", function () { reportSelection(true); }, true);
  document.addEventListener("keyup", function (e) {
    if (/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown|Shift|Meta|Control|a|A)$/.test(e.key)) reportSelection(true);
  }, true);
  document.addEventListener("selectionchange", function () {
    var selection = document.getSelection();
    if (selectionShown && (!selection || selection.isCollapsed)) reportSelection(false);
  });
  document.addEventListener("scroll", function () {
    if (selectionShown) reportSelection(false);
  }, { capture: true, passive: true });
  var reportedHeight, scheduled = false;
  // Comments on a local artifact page, for the artifact viewer only (it asks
  // through host-context-changed). In comment mode the element under the
  // pointer is outlined and a click on it is reported (ao/commentPick)
  // instead of acting on the page. Unsent comments' text is tinted with a
  // numbered pin beside it; a pin click is reported (ao/commentMark). The
  // host can ask to bring one comment's text into view; its place is then
  // reported (ao/commentRect) until the host lets it go. Escape is reported
  // (ao/commentEscape) while the host has comments on, as the page has focus.
  var commentOn = false, picking = false, accent = "#3b82f6", tint = "rgba(59,130,246,0.14)";
  var marks = [], revealId = null, markLayer = null, pickBox = null, hovered = null, picked = null, commentStyle = null;
  function commentUi(node) {
    return node && node.closest && node.closest("[data-ao-comment-ui]");
  }
  function ensureCommentUi() {
    if (commentStyle) return;
    commentStyle = document.createElement("style");
    (document.head || document.documentElement).appendChild(commentStyle);
    markLayer = document.createElement("div");
    markLayer.setAttribute("data-ao-comment-ui", "");
    markLayer.style.cssText = "position:absolute;left:0;top:0;width:0;height:0;z-index:2147483646";
    pickBox = document.createElement("div");
    pickBox.setAttribute("data-ao-comment-ui", "");
    pickBox.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;border-radius:3px;display:none";
    // On the root, not the body: the pins are placed in the root's space, which a positioned body would offset.
    document.documentElement.appendChild(markLayer);
    document.documentElement.appendChild(pickBox);
  }
  function paintCommentStyle() {
    if (!commentStyle) return;
    commentStyle.textContent = "::highlight(ao-comment){background-color:" + tint + "}" +
      (picking ? "html,html *{cursor:crosshair!important}" : "");
    pickBox.style.outline = "2px solid " + accent;
    pickBox.style.outlineOffset = "2px";
    pickBox.style.background = tint;
  }
  // The smallest visible element under the pointer, at least 8x8, not the page itself.
  function pickable(node) {
    for (var el = node && node.nodeType === 1 ? node : node && node.parentElement; el; el = el.parentElement) {
      if (el === document.documentElement || el === document.body) return null;
      if (commentUi(el)) return null;
      var r = el.getBoundingClientRect();
      if (r.width >= 8 && r.height >= 8) return el;
    }
    return null;
  }
  function boxOf(r) {
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  }
  // The outline and pins sit inside the root, which a zoom transforms: a
  // viewport rectangle (already scaled and scrolled) in the root's own,
  // unscaled space, where they are placed.
  function inRoot(r) {
    var root = document.documentElement.getBoundingClientRect();
    return { left: (r.left - root.left) / zoom, top: (r.top - root.top) / zoom, width: r.width / zoom, height: r.height / zoom };
  }
  function inRootless(r) {
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  }
  function showPickBox(el) {
    hovered = el;
    if (!el) { pickBox.style.display = "none"; return; }
    // Fixed, the box is placed in the viewport, or in the transformed root while zoomed.
    var r = zoom === 1 ? inRootless(el.getBoundingClientRect()) : inRoot(el.getBoundingClientRect());
    pickBox.style.display = "block";
    pickBox.style.left = r.left + "px";
    pickBox.style.top = r.top + "px";
    pickBox.style.width = r.width + "px";
    pickBox.style.height = r.height + "px";
  }
  // The page's text without whitespace, each character with its place: built
  // once per redraw and shared by every mark's search.
  function textIndex() {
    var text = "", at = [];
    if (!document.body) return { text: text, at: at };
    var walker = document.createTreeWalker(document.body, 4); // NodeFilter.SHOW_TEXT
    for (var node = walker.nextNode(); node; node = walker.nextNode()) {
      if (commentUi(node.parentElement)) continue;
      var tag = node.parentElement && node.parentElement.localName;
      if (tag === "script" || tag === "style") continue;
      for (var i = 0; i < node.data.length; i++) {
        if (/\s/.test(node.data[i])) continue;
        text += node.data[i];
        at.push([node, i]);
      }
    }
    return { text: text, at: at };
  }
  // The first range whose text reads as quote, ignoring whitespace.
  function findQuote(quote, index) {
    var wanted = String(quote || "").replace(/\s+/g, "");
    if (!wanted || !document.body) return null;
    index = index || textIndex();
    var text = index.text, at = index.at;
    var start = text.indexOf(wanted);
    if (start < 0) return null;
    var range = document.createRange();
    range.setStart(at[start][0], at[start][1]);
    range.setEnd(at[start + wanted.length - 1][0], at[start + wanted.length - 1][1] + 1);
    return range;
  }
  var marksScheduled = false;
  function scheduleMarks() {
    if (marksScheduled || !commentOn) return;
    marksScheduled = true;
    window.requestAnimationFrame(function () {
      marksScheduled = false;
      drawMarks();
    });
  }
  function drawMarks() {
    if (!markLayer) return;
    markLayer.textContent = "";
    var ranges = [], revealed = null;
    var index = marks.length ? textIndex() : null;
    marks.forEach(function (mark) {
      var range = findQuote(mark.quote, index);
      if (!range) return;
      ranges.push(range);
      if (mark.id === revealId) revealed = range;
      var r = inRoot(range.getBoundingClientRect());
      var right = inRoot({ left: document.documentElement.clientWidth - 28, top: 0, width: 0, height: 0 }).left;
      var pin = document.createElement("button");
      pin.type = "button";
      pin.setAttribute("data-ao-comment-ui", "");
      pin.textContent = String(mark.n);
      pin.style.cssText = "position:absolute;width:20px;height:20px;border-radius:10px 10px 10px 3px;border:0;padding:0;" +
        "font:600 10px/20px system-ui,sans-serif;text-align:center;cursor:pointer;color:#fff;background:" + accent +
        ";left:" + right + "px;top:" + r.top + "px";
      pin.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        notify("ao/commentMark", { id: mark.id });
      });
      markLayer.appendChild(pin);
    });
    var highlights = window.CSS && window.CSS.highlights;
    if (highlights && window.Highlight) {
      if (ranges.length) highlights.set("ao-comment", new window.Highlight(...ranges));
      else highlights.delete("ao-comment");
    }
    if (revealId) notify("ao/commentRect", { id: revealId, rect: revealed ? boxOf(revealed.getBoundingClientRect()) : null });
  }
  function applyComments(c) {
    commentOn = c.on === true;
    if (!commentOn && !commentStyle) return;
    ensureCommentUi();
    picking = commentOn && c.picking === true;
    if (!commentOn) picked = null;
    if (typeof c.accent === "string") accent = c.accent;
    if (typeof c.tint === "string") tint = c.tint;
    marks = commentOn && Array.isArray(c.marks) ? c.marks.filter(function (m) {
      return m && typeof m.id === "string" && typeof m.quote === "string" && typeof m.n === "number";
    }) : [];
    var nextReveal = commentOn && typeof c.reveal === "string" ? c.reveal : null;
    var newlyRevealed = nextReveal && nextReveal !== revealId;
    revealId = nextReveal;
    if (!picking) showPickBox(null);
    paintCommentStyle();
    drawMarks();
    if (newlyRevealed) {
      var range = findQuote((marks.filter(function (m) { return m.id === revealId; })[0] || {}).quote);
      var target = range && range.startContainer.parentElement;
      if (target) target.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }
  document.addEventListener("mousemove", function (e) {
    if (picking) showPickBox(pickable(e.target));
  }, true);
  document.addEventListener("mouseleave", function () {
    if (picking) showPickBox(null);
  });
  // Ahead of the page's own handlers (the bootstrap runs first), so nothing on
  // the page acts in comment mode: no press opens a menu, no form submits, and
  // a click on nothing pickable does nothing either.
  function block(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
  }
  ["pointerdown", "mousedown", "pointerup", "mouseup", "dblclick", "submit"].forEach(function (type) {
    document.addEventListener(type, function (e) {
      if (picking && e.isTrusted && !commentUi(e.target)) block(e);
    }, true);
  });
  document.addEventListener("click", function (e) {
    if (!picking || !e.isTrusted || commentUi(e.target)) return;
    block(e);
    var el = pickable(e.target);
    if (!el) return;
    picked = el;
    // Its text as the page holds it, so findQuote finds it again for the pin; an element
    // with no text (an image, a chart) sends its name instead, and is told by that.
    var text = (el.textContent || "").replace(/\s+/g, " ").trim();
    var name = text ? "" : (el.getAttribute("alt") || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim();
    notify("ao/commentPick", { text: text.slice(0, 600), name: name.slice(0, 200), tag: el.localName, rect: boxOf(el.getBoundingClientRect()) });
  }, true);
  document.addEventListener("keydown", function (e) {
    if (commentOn && e.key === "Escape") notify("ao/commentEscape", {});
  }, true);
  // The design canvas, whose frames keep the pointer for itself, asks what is
  // under a point (ao/commentProbe) by the rules a click uses in comment mode
  // above, and previews a style or text edit on one element by its path
  // (ao/designApply) while it saves the same edit to the page's source. A path
  // is the comments' `body>main:1>h1:1`: each tag with its 1-based place among
  // same-tag siblings. Both answer with the element as it is now, under the
  // request's id.
  var DESIGN_PROPS = ["color", "background-color", "font-family", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align"];
  function pathOf(el) {
    var parts = [];
    for (; el && el !== document.body; el = el.parentElement) {
      if (!el.parentElement) return null;
      var n = 1;
      for (var s = el.previousElementSibling; s; s = s.previousElementSibling) if (s.localName === el.localName) n++;
      parts.unshift(el.localName + ":" + n);
    }
    return el ? ["body"].concat(parts).join(">") : null;
  }
  function atPath(path) {
    var steps = typeof path === "string" && path.length <= 2048 ? path.split(">") : [];
    if (steps.shift() !== "body" || !document.body) return null;
    var el = document.body;
    for (var i = 0; i < steps.length && el; i++) {
      var step = /^([a-z][a-z0-9-]*):([1-9][0-9]*)$/i.exec(steps[i]);
      if (!step) return null;
      var n = Number(step[2]), found = null;
      for (var c = el.firstElementChild; c; c = c.nextElementSibling) {
        if (c.localName === step[1].toLowerCase() && --n === 0) { found = c; break; }
      }
      el = found;
    }
    return el;
  }
  function designOf(el) {
    var text = (el.textContent || "").replace(/\s+/g, " ").trim();
    var name = text ? "" : (el.getAttribute("alt") || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\s+/g, " ").trim();
    var computed = window.getComputedStyle(el), style = {};
    DESIGN_PROPS.forEach(function (prop) { style[prop] = computed.getPropertyValue(prop); });
    // Only an element holding text alone has text the canvas may replace: one
    // with inner markup (an <em>, a <br>) would lose it.
    var plain = el.childElementCount === 0 && !/^(img|svg|video|canvas|iframe|input|textarea|select)$/.test(el.localName);
    return { path: pathOf(el), tag: el.localName, text: text.slice(0, 600), name: name.slice(0, 200), rect: boxOf(el.getBoundingClientRect()), style: style, plainText: plain };
  }
  window.addEventListener("message", function (e) {
    var d = e.data, p = d && d.params;
    if (e.source !== window.parent || !d || d.jsonrpc !== "2.0" || !p || typeof d.id !== "number") return;
    if (d.method === "ao/commentProbe") {
      if (typeof p.x !== "number" || typeof p.y !== "number" || !isFinite(p.x) || !isFinite(p.y)) return;
      var hit = pickable(document.elementFromPoint(p.x, p.y));
      notify("ao/commentProbe", hit ? designOf(hit) : {}, d.id);
    } else if (d.method === "ao/designApply") {
      var el = atPath(p.path);
      if (!el) { notify("ao/designApply", {}, d.id); return; }
      if (p.style && typeof p.style === "object") {
        DESIGN_PROPS.forEach(function (prop) {
          var value = p.style[prop];
          if (typeof value !== "string" || value.length > 200) return;
          if (value) el.style.setProperty(prop, value); else el.style.removeProperty(prop);
        });
      }
      if (typeof p.text === "string" && p.text.length <= 5000 && el.childElementCount === 0) el.textContent = p.text;
      notify("ao/designApply", designOf(el), d.id);
    }
  });
  document.addEventListener("scroll", function () {
    if (picking && hovered) showPickBox(hovered);
    // Any scroller may move the commented text, the page's or one inside it.
    if (revealId || marks.length) scheduleMarks();
    // The new comment's box follows the element it was opened on.
    if (picked && picked.isConnected) notify("ao/commentPickRect", { rect: boxOf(picked.getBoundingClientRect()) });
  }, { passive: true, capture: true });
  window.addEventListener("resize", scheduleMarks);
  // A page that changes all the time (a counter, an animation) redraws the
  // pins at most a few times a second, and not at all with none to draw.
  var mutationTimer = null;
  if (window.MutationObserver) {
    new window.MutationObserver(function (list) {
      if (mutationTimer !== null || !commentOn || (!marks.length && !revealId)) return;
      for (var i = 0; i < list.length; i++) {
        if (commentUi(list[i].target)) continue;
        mutationTimer = window.setTimeout(function () {
          mutationTimer = null;
          scheduleMarks();
        }, 200);
        return;
      }
    }).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }
  function scheduleHeight() {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(function () {
      scheduled = false;
      restoreScroll();
      var root = document.documentElement;
      var overflowing = root.scrollHeight > root.clientHeight;
      var height = Math.ceil(overflowing ? root.scrollHeight : root.getBoundingClientRect().height);
      if (height !== reportedHeight) {
        reportedHeight = height;
        notify("ui/notifications/size-changed", { height: height });
      }
    });
  }
  var sizeObserver = window.ResizeObserver ? new window.ResizeObserver(scheduleHeight) : null;
  if (sizeObserver) sizeObserver.observe(document.documentElement);
  function pageReady() {
    if (sizeObserver && document.body) sizeObserver.observe(document.body);
    scheduleHeight();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", pageReady, { once: true });
  else pageReady();
  window.addEventListener("load", scheduleHeight, { once: true });
})();
